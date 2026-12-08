/**
 * 额度与积分任务接口（全部用 Clerk JWT，不是 csk_）。
 *
 * 这些调用都是「锦上添花」：失败只影响展示，绝不能影响聊天。
 * 因此本文件只做协议与形状归一，重试/降级策略留给调用方。
 */

import { CREDITS_URL, OFFICIAL_UA, TIMEOUTS } from '../core/constants.mjs'
import { httpJson } from '../protocol/http.mjs'
import { CredentialError, UpstreamError } from '../core/errors.mjs'

/**
 * @param {string} jwt
 * @param {string} path
 * @param {{method?: string, body?: any, signal?: AbortSignal, timeoutMs?: number}} [options]
 */
async function creditsRequest(jwt, path, options = {}) {
  const token = typeof jwt === 'string' ? jwt.trim() : ''
  if (!token) {
    throw new CredentialError('session_expired', '没有 Croli 登录态，读取不到额度', { needsUserAction: true })
  }
  const url = `${CREDITS_URL}${path}`
  const hasBody = options.body !== undefined
  const response = await httpJson({
    method: options.method ?? (hasBody ? 'POST' : 'GET'),
    url,
    body: hasBody ? JSON.stringify(options.body) : undefined,
    timeoutMs: options.timeoutMs ?? TIMEOUTS.credits,
    signal: options.signal,
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/json',
      'user-agent': OFFICIAL_UA,
      ...(hasBody ? { 'content-type': 'application/json' } : {}),
    },
  })

  if (response.status === 200) return response.json ?? {}

  const code = response.json?.code ?? response.json?.error?.code ?? ''
  const message = response.json?.message ?? response.json?.error?.message ?? ''
  if (response.status === 401) {
    throw new CredentialError('session_expired', 'Croli 登录态被拒（401），请重新登录后再看额度', {
      needsUserAction: true,
    })
  }
  if (response.status === 429) {
    throw new UpstreamError('credits_rate_limited', '额度接口被限流，稍后再试', { status: 429, retryable: true })
  }
  throw new UpstreamError(
    'credits_failed',
    `额度接口失败（HTTP ${response.status}${code ? ` / ${code}` : ''}）${message ? `：${message}` : ''}`,
    { status: response.status, retryable: response.status >= 500 },
  )
}

/**
 * `GET /credits/v1/account/balance`。
 * @param {string} jwt
 * @param {{signal?: AbortSignal}} [options]
 * @returns {Promise<{balance: number, trial: any | null}>}
 */
export async function fetchBalance(jwt, options = {}) {
  const data = await creditsRequest(jwt, '/account/balance', { signal: options.signal })
  const balance = Number(data?.balance)
  if (!Number.isFinite(balance)) {
    throw new UpstreamError('credits_shape', '额度响应里没有数字类型的 balance（上游形状可能变了）', { status: 502 })
  }
  const trial = data?.trial && typeof data.trial === 'object' ? normalizeTrial(data.trial) : null
  return { balance, trial }
}

/** @param {any} trial */
export function normalizeTrial(trial) {
  const used = Number(trial?.usedCredits)
  const limit = Number(trial?.dailyLimitCredits)
  return {
    active: trial?.active === true,
    dailyLimitCredits: Number.isFinite(limit) ? limit : 0,
    usedCredits: Number.isFinite(used) ? used : 0,
    remainingCredits: Number.isFinite(Number(trial?.remainingCredits)) ? Number(trial.remainingCredits) : 0,
    nextResetAt: typeof trial?.nextResetAt === 'string' ? trial.nextResetAt : '',
    endsAt: typeof trial?.endsAt === 'string' ? trial.endsAt : '',
  }
}

/**
 * `GET /credits/v1/ops/home`。
 * @param {string} jwt
 * @param {{signal?: AbortSignal}} [options]
 */
export async function fetchOpsHome(jwt, options = {}) {
  return creditsRequest(jwt, '/ops/home', { signal: options.signal })
}

/**
 * 按 key 找任务（任务 id 会变，key 稳定）。
 * @param {any} home
 * @param {string} key
 */
export function findTask(home, key) {
  const programs = Array.isArray(home?.programs) ? home.programs : []
  for (const program of programs) {
    const tasks = Array.isArray(program?.tasks) ? program.tasks : []
    for (const task of tasks) {
      if (task && typeof task === 'object' && task.key === key) return task
    }
  }
  return null
}

const DONE_STATUS = new Set(['claimed', 'completed', 'complete', 'done'])

/** @param {any} task */
export function isTaskDone(task) {
  if (!task) return false
  if (DONE_STATUS.has(String(task.status ?? ''))) return true
  const milestones = Array.isArray(task.milestones) ? task.milestones : []
  return milestones.some((milestone) => DONE_STATUS.has(String(milestone?.status ?? '')))
}

/** @param {any} task */
export function rewardOf(task) {
  const milestones = Array.isArray(task?.milestones) ? task.milestones : []
  const first = milestones.find((milestone) => milestone?.index === 0) ?? milestones[0]
  const credits = Number(first?.credits)
  return Number.isFinite(credits) ? credits : 0
}

/**
 * `POST /credits/v1/ops/checkin`。
 * @param {string} jwt
 * @param {{taskId: number, signal?: AbortSignal}} options
 */
export async function checkin(jwt, { taskId, signal }) {
  const data = await creditsRequest(jwt, '/ops/checkin', { body: { taskId }, signal })
  const awarded = Number(data?.creditsAwarded)
  if (!Number.isFinite(awarded) || awarded < 0) {
    throw new UpstreamError('checkin_shape', '签到响应里的 creditsAwarded 不是有效数字', { status: 502 })
  }
  return {
    alreadyCheckedIn: data?.alreadyCheckedIn === true,
    creditsAwarded: awarded,
    streak: data?.streak && typeof data.streak === 'object' ? data.streak : null,
  }
}

/**
 * `POST /credits/v1/ops/events`（每日首次对话上报）。
 * @param {string} jwt
 * @param {{eventKey: string, eventId: string, metadata?: Record<string, string>, signal?: AbortSignal}} options
 */
export async function reportEvent(jwt, { eventKey, eventId, metadata, signal }) {
  const body = { eventKey, eventId }
  if (metadata) body.metadata = metadata
  const data = await creditsRequest(jwt, '/ops/events', { body, signal })
  return { recorded: data?.recorded !== false }
}

/**
 * `POST /credits/v1/ops/tasks/{id}/claim`（auto 任务一般不需要手动领）。
 * @param {string} jwt
 * @param {{taskId: number, milestoneIndex?: number, periodKey: string, signal?: AbortSignal}} options
 */
export async function claimTask(jwt, { taskId, milestoneIndex = 0, periodKey, signal }) {
  return creditsRequest(jwt, `/ops/tasks/${encodeURIComponent(String(taskId))}/claim`, {
    body: { milestoneIndex, periodKey },
    signal,
  })
}

/**
 * 邀请信息：code + 分享链接 + 奖励 + 已完成数。永不 rotate。
 * @param {string} jwt
 * @param {{signal?: AbortSignal}} [options]
 */
export async function fetchInvite(jwt, options = {}) {
  const [codeData, listData] = await Promise.all([
    creditsRequest(jwt, '/invite/code', { body: { rotate: false }, signal: options.signal }),
    creditsRequest(jwt, '/invite/list?limit=1', { signal: options.signal }),
  ])
  const code = typeof codeData?.inviteCode === 'string' ? codeData.inviteCode : ''
  return {
    inviteCode: /^[A-Za-z0-9_-]{4,128}$/.test(code) ? code : '',
    inviteUrl: code ? `https://www.croli.net/invite/?code=${encodeURIComponent(code)}` : '',
    inviterRewardCredits: Number(codeData?.inviterRewardCredits) || 0,
    inviteeRewardCredits: Number(codeData?.inviteeRewardCredits) || 0,
    completedCount: Number(listData?.completedCount) || 0,
    totalRewardCredits: Number(listData?.totalRewardCredits) || 0,
  }
}

/** 账号指纹（eventId 前 12 位），输入里绝不放 token 到 metadata。 */
export function accountFingerprint(parts, createHash) {
  const input = parts.filter(Boolean).join('|') || 'account'
  return createHash('sha256').update(input).digest('hex').slice(0, 12)
}
