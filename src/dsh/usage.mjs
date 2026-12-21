/**
 * 额度面板与积分任务的服务端逻辑（给工具、HTTP 路由和输入框 chip 共用）。
 *
 * 原则：这里是「副链路」。任何异常只写进快照的 `error` 字段，绝不向上抛给聊天主链路。
 */

import { createHash } from 'node:crypto'
import { fetchBalance, fetchOpsHome, findTask, isTaskDone, rewardOf, checkin, reportEvent, claimTask, fetchInvite } from '../credits/ops.mjs'
import { CredentialError, CroliError } from '../core/errors.mjs'

/** 北京时间自然日（签到按本地日，与上游 periodKey 一致）。 */
export function localPeriodKey(now = Date.now()) {
  const date = new Date(now + 8 * 60 * 60 * 1000)
  return date.toISOString().slice(0, 10)
}

/** 账号指纹：只用于 eventId，不放进 metadata。 */
export function accountFingerprint(parts) {
  const input = parts.filter(Boolean).join('|') || 'account'
  return createHash('sha256').update(input).digest('hex').slice(0, 12)
}

/**
 * @param {object} options
 * @param {ReturnType<import('../credentials/manager.mjs').createCredentialManager>} options.credentials
 * @param {ReturnType<import('../credentials/store.mjs').createStore>} options.store
 * @param {(level: string, message: string) => void} [options.log]
 * @param {() => number} [options.now]
 * @param {number} [options.cacheTtlMs]
 */
export function createUsageService({ credentials, store, log = () => {}, now = Date.now, cacheTtlMs = 60_000 }) {
  /** @type {{at: number, balance: number | null, trial: any, error: string}} */
  let snapshot = { at: 0, balance: null, trial: null, error: '' }
  /** @type {Promise<any> | null} */
  let inflight = null
  let lastCheckinPeriod = store.load().ops?.lastCheckinPeriod ?? ''
  let lastEventPeriod = store.load().ops?.lastEventPeriod ?? ''

  async function withJwt(fn) {
    const jwt = await credentials.sessionToken()
    try {
      return await fn(jwt)
    } catch (error) {
      // 登录态被拒（401）：可能官方客户端刚续过期而我们还拿着旧 token，先采用新的再试一次；
      // 官方文件里也没有更新的，就强制续期一次。其他错误（网络/5xx）照常抛给调用方。
      if (error instanceof CredentialError && typeof credentials.renewSessionAfterUnauthorized === 'function') {
        const fresh = await credentials.renewSessionAfterUnauthorized()
        if (fresh) return fn(fresh)
      }
      throw error
    }
  }

  async function loadBalance(force) {
    if (!force && snapshot.balance !== null && now() - snapshot.at < cacheTtlMs) return snapshot
    if (inflight) return inflight
    inflight = (async () => {
      try {
        const data = await withJwt((jwt) => fetchBalance(jwt))
        snapshot = { at: now(), balance: data.balance, trial: data.trial, error: '' }
      } catch (error) {
        snapshot = {
          at: now(),
          balance: snapshot.balance,
          trial: snapshot.trial,
          error: error instanceof CroliError ? error.message : String(error?.message ?? error),
        }
      } finally {
        inflight = null
      }
      return snapshot
    })()
    return inflight
  }

  /** 给 chip 用的紧凑视图。 */
  async function chip({ force = false } = {}) {
    const data = await loadBalance(force)
    const trial = data.trial
    const parts = []
    if (data.balance !== null) parts.push(`${data.balance} 积分`)
    if (trial?.active) {
      const limit = Number(trial.dailyLimitCredits) || 0
      const used = Number(trial.usedCredits) || 0
      if (limit > 0) parts.push(`今日免额 ${Math.max(0, limit - used)}/${limit}`)
    }
    return {
      text: data.error && data.balance === null ? '积分不可用' : parts.join(' · ') || '积分 —',
      balance: data.balance,
      trial,
      error: data.error,
      at: data.at,
    }
  }

  /** 只看任务，不做有副作用的动作。 */
  async function tasks() {
    const home = await withJwt((jwt) => fetchOpsHome(jwt))
    const list = []
    for (const program of Array.isArray(home?.programs) ? home.programs : []) {
      for (const task of Array.isArray(program?.tasks) ? program.tasks : []) {
        list.push({
          id: task?.id,
          key: task?.key,
          status: task?.status,
          periodKey: task?.periodKey,
          reward: rewardOf(task),
          done: isTaskDone(task),
        })
      }
    }
    return { enabled: home?.enabled === true, tasks: list }
  }

  /**
   * 签到（有副作用：真发积分）。同一天重复调用上游会返回 alreadyCheckedIn。
   * @param {{force?: boolean}} [options]
   */
  async function runCheckin(options = {}) {
    const period = localPeriodKey(now())
    if (!options.force && lastCheckinPeriod === period) {
      return { outcome: 'done', credit: 0, message: '今天已经签到过（本地记录）' }
    }
    try {
      const home = await withJwt((jwt) => fetchOpsHome(jwt))
      if (home?.enabled !== true) return { outcome: 'inactive', credit: 0, message: '积分任务未开启' }
      const task = findTask(home, 'daily-checkin')
      if (!task) return { outcome: 'ineligible', credit: 0, message: '账号没有签到任务' }
      if (isTaskDone(task)) {
        lastCheckinPeriod = period
        remember({ lastCheckinPeriod: period })
        return { outcome: 'done', credit: 0, message: '今天已签到' }
      }
      const result = await withJwt((jwt) => checkin(jwt, { taskId: task.id }))
      lastCheckinPeriod = period
      remember({ lastCheckinPeriod: period })
      if (result.alreadyCheckedIn) {
        return { outcome: 'done', credit: 0, message: '今天已签到', streak: result.streak }
      }
      return {
        outcome: 'claimed',
        credit: result.creditsAwarded,
        message: `签到成功，+${result.creditsAwarded} 积分`,
        streak: result.streak,
      }
    } catch (error) {
      const message = error instanceof CroliError ? error.message : String(error?.message ?? error)
      log('warn', `签到失败：${message}`)
      return { outcome: 'failed', credit: 0, message: message.slice(0, 400) }
    }
  }

  /**
   * 每日首次对话上报（上游按周期幂等，这里再加一层本地去重）。
   * @param {{model?: string}} [options]
   */
  async function runFirstChatEvent(options = {}) {
    const period = localPeriodKey(now())
    if (lastEventPeriod === period) return { outcome: 'done', credit: 0, message: '今天已上报过' }
    try {
      const home = await withJwt((jwt) => fetchOpsHome(jwt))
      if (home?.enabled !== true) return { outcome: 'inactive', credit: 0, message: '积分任务未开启' }
      const task = findTask(home, 'daily-first-chat')
      if (!task) return { outcome: 'ineligible', credit: 0, message: '账号没有首次对话任务' }
      if (isTaskDone(task)) {
        lastEventPeriod = period
        remember({ lastEventPeriod: period })
        return { outcome: 'done', credit: 0, message: '今天已完成' }
      }
      const session = store.load().session ?? {}
      const fingerprint = accountFingerprint([session.uid, session.accessToken ? 'session' : '', 'account'])
      const eventId = `croli-next-${fingerprint}-${task.periodKey || period}`
      const metadata = { source: 'croli-next' }
      if (options.model && options.model.length <= 128) metadata.model = options.model
      await withJwt((jwt) => reportEvent(jwt, { eventKey: task.eventKey || 'agent_turn_completed', eventId, metadata }))
      lastEventPeriod = period
      remember({ lastEventPeriod: period })

      // auto 任务一般上报即发；若仍 claimable 且未 done，再补一次 claim
      const after = await withJwt((jwt) => fetchOpsHome(jwt)).catch(() => null)
      const refreshed = after ? findTask(after, 'daily-first-chat') : null
      if (refreshed && !isTaskDone(refreshed) && refreshed.claimMode !== 'auto' && refreshed.id !== undefined) {
        await withJwt((jwt) => claimTask(jwt, { taskId: refreshed.id, periodKey: refreshed.periodKey || period })).catch(() => {})
      }
      return { outcome: 'reported', credit: rewardOf(task), message: '已上报今日首次对话' }
    } catch (error) {
      const message = error instanceof CroliError ? error.message : String(error?.message ?? error)
      log('warn', `首次对话上报失败：${message}`)
      return { outcome: 'failed', credit: 0, message: message.slice(0, 400) }
    }
  }

  async function invite() {
    return withJwt((jwt) => fetchInvite(jwt))
  }

  /**
   * 对话完整结束后调用：后台补签到 + 首次对话上报，不 await、不阻塞。
   * @param {{model?: string, autoCheckin?: boolean}} [options]
   */
  function afterChatCompleted(options = {}) {
    const period = localPeriodKey(now())
    if (lastCheckinPeriod === period && lastEventPeriod === period) return
    void (async () => {
      if (options.autoCheckin !== false && lastCheckinPeriod !== period) await runCheckin()
      if (lastEventPeriod !== period) await runFirstChatEvent({ model: options.model })
      await loadBalance(true)
    })()
  }

  function remember(patch) {
    try {
      store.update((state) => {
        state.ops = { ...(state.ops ?? {}), ...patch }
      })
    } catch (error) {
      log('warn', `写状态失败：${error?.message ?? error}`)
    }
  }

  return {
    chip,
    tasks,
    runCheckin,
    runFirstChatEvent,
    afterChatCompleted,
    invite,
    invalidate() {
      snapshot = { at: 0, balance: null, trial: null, error: '' }
    },
  }
}
