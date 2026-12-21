/**
 * 凭据总闸：把「设备私钥 + Clerk 会话 + 网关 Key」合成一次可用的调用凭据。
 *
 * 三条不变量：
 *   1. 续期成功后**先落盘**再换 Key（refresh_token 一次性轮换，顺序反了会永久失效）；
 *   2. relay 失败时**保留旧 Key**，不把网络故障当成登录失效；
 *   3. 所有刷新都 single-flight，避免并发刷新互相作废。
 */

import { BASE_URL, REFRESH_LEAD_MS } from '../core/constants.mjs'
import { CredentialError, UpstreamError } from '../core/errors.mjs'
import {
  expiresAtOf,
  jwtSubject,
  readOfficialAuth,
  refreshClerkSession,
  writeOfficialAuth,
} from './clerk.mjs'
import { loadDeviceKey } from './device-key.mjs'
import { exchangeGatewayKey } from './gateway.mjs'
import { createStore } from './store.mjs'

/**
 * @typedef {object} CallCredentials
 * @property {string} key        csk_ 网关 Key
 * @property {string} baseUrl
 * @property {string} deviceId
 * @property {import('node:crypto').KeyObject} privateKey
 */

/**
 * @param {object} [options]
 * @param {ReturnType<typeof createStore>} [options.store]
 * @param {() => number} [options.now]
 * @param {(level: string, message: string) => void} [options.log]
 * @param {{get: () => Promise<{privateKey: import('node:crypto').KeyObject, deviceId: string}>}} [options.deviceKeys]
 * @param {number} [options.refreshLeadMs]
 * @param {typeof refreshClerkSession} [options.refresh]
 * @param {number} [options.refreshFailTtlMs] 续期被上游「确定性拒绝」后，多久内不再重试（快速失败）
 */
export function createCredentialManager({
  store = createStore(),
  now = Date.now,
  log = () => {},
  deviceKeys = { get: loadDeviceKey },
  refreshLeadMs = REFRESH_LEAD_MS,
  refresh = refreshClerkSession,
  refreshFailTtlMs = 5 * 60 * 1000,
} = {}) {
  /** @type {CallCredentials | null} */
  let cached = null
  /** @type {Promise<CallCredentials> | null} */
  let inflight = null
  /** @type {{privateKey: import('node:crypto').KeyObject, deviceId: string} | null} */
  let device = null
  /**
   * 上游明确拒绝过这个 refresh_token：记住失败，冷却期内直接抛，不再花时间重试。
   * 这样「登录失效」是几毫秒内报错，而不是每次调用都撞一遍网络。
   * @type {{token: string, error: CredentialError, at: number} | null}
   */
  let failedRefresh = null

  async function ensureDevice() {
    if (device) return device
    const startedAt = now()
    device = await deviceKeys.get()
    log('info', `设备凭据就绪（${now() - startedAt}ms）`)
    return device
  }

  /** 官方客户端 auth.json → 状态文件（不触网）。 */
  function importFromOfficial() {
    const document = readOfficialAuth()
    if (!document || (!document.accessToken && !document.refreshToken)) return null
    const session = {
      accessToken: document.accessToken,
      refreshToken: document.refreshToken,
      expiresAt: document.expiresAt,
      uid: jwtSubject(document.accessToken),
      importedAt: now(),
    }
    store.update((state) => {
      state.session = session
    })
    log('info', '已从 Croli 官方客户端导入登录态')
    return session
  }

  /**
   * 官方客户端可能在我们两次调用之间自己续过期：它手里的 token 比我们新时直接采用，
   * 不触网、不动 refresh_token（否则我们手里的旧 refresh_token 早已被轮换掉）。
   * 只在官方 token 明确更新（过期时间更晚）时采用，避免把我们刚刷新好的写回被旧文件盖回去。
   */
  function adoptNewerOfficial() {
    const session = store.load().session ?? null
    const document = readOfficialAuth()
    if (!document?.accessToken) return session
    if (session?.accessToken === document.accessToken) return session
    const officialExp = document.expiresAt || expiresAtOf({ access_token: document.accessToken })
    const currentExp = session?.expiresAt > 0 ? session.expiresAt : expiresAtOf({ access_token: session?.accessToken })
    if (session?.accessToken && officialExp <= currentExp) return session
    const next = {
      accessToken: document.accessToken,
      refreshToken: document.refreshToken || session?.refreshToken || '',
      expiresAt: officialExp,
      uid: jwtSubject(document.accessToken) || session?.uid || '',
      importedAt: session?.importedAt ?? now(),
    }
    store.update((state) => {
      state.session = next
    })
    log('info', '检测到官方客户端登录态已更新，采用最新凭据')
    return next
  }

  /**
   * 确保有一个能用的 Clerk 会话（必要时续期，并先写回 auth.json）。
   * @param {boolean} force
   */
  async function ensureSession(force) {
    let session = store.load().session
    if (!session?.accessToken && !session?.refreshToken) {
      session = importFromOfficial() ?? session
    } else {
      session = adoptNewerOfficial() ?? session
    }
    if (!session?.accessToken && !session?.refreshToken) {
      throw new CredentialError(
        'sign_in_required',
        '还没有 Croli 登录态。请先打开 Croli 官方客户端登录一次，然后运行「导入登录态」（或在插件面板粘贴 refresh_token）。',
        { needsUserAction: true },
      )
    }

    /** @param {any} input */
    const isStale = (input) => {
      const at = input.expiresAt > 0 ? input.expiresAt : expiresAtOf({ access_token: input.accessToken })
      return !at || at - now() <= refreshLeadMs
    }

    if (!force && !isStale(session)) return session

    if (!session.refreshToken) {
      const at = session.expiresAt > 0 ? session.expiresAt : expiresAtOf({ access_token: session.accessToken })
      if (at - now() > 60_000) return session
      throw new CredentialError(
        'session_expired',
        'Croli 登录态已过期且没有 refresh_token 可续期，请重新打开官方客户端登录后再导入。',
        { needsUserAction: true },
      )
    }

    // 冷却期内直接快速失败：已经被上游确定性拒绝的 refresh_token 不该每调一次就撞一次网络
    if (!force && failedRefresh && failedRefresh.token === session.refreshToken && now() - failedRefresh.at < refreshFailTtlMs) {
      throw failedRefresh.error
    }

    log('info', force ? '强制续期 Croli 登录态' : 'Croli 登录态临近过期，开始续期')
    const refreshStartedAt = now()
    /** @type {Awaited<ReturnType<typeof refreshClerkSession>>} */
    let refreshed
    try {
      refreshed = await refresh({ refreshToken: session.refreshToken })
    } catch (error) {
      // 只有「确定性拒绝」才进冷却；网络/5xx 下一次还可以再试
      if (error instanceof CredentialError) {
        failedRefresh = { token: session.refreshToken, error, at: now() }
      }
      throw error
    }
    failedRefresh = null
    log('info', `Croli 登录态续期完成（${now() - refreshStartedAt}ms）`)

    const next = {
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken,
      expiresAt: refreshed.expiresAt,
      uid: jwtSubject(refreshed.accessToken) || session.uid || '',
      importedAt: session.importedAt ?? now(),
    }
    // 顺序要求：先落盘（官方 auth.json + 本地状态），再换网关 Key
    writeOfficialAuth(
      { accessToken: next.accessToken, refreshToken: next.refreshToken, expiresAt: next.expiresAt },
      { uid: next.uid },
    )
    store.update((state) => {
      state.session = next
    })
    return next
  }

  /**
   * 取一份可直接发请求的凭据（会按需刷新/换 Key）。
   * @param {{force?: boolean}} [options]
   * @returns {Promise<CallCredentials>}
   */
  async function get(options = {}) {
    const force = options.force === true
    if (!force && cached) return cached
    if (inflight) return inflight

    inflight = (async () => {
      const keys = await ensureDevice()
      const state = store.load()
      let gateway = state.gateway

      // Clerk 会话续不动时，只要手里还有网关 Key 就继续用它聊（等价于 0.2.9 的行为）。
      // 真正的过期信号留给上游：旧 Key 打不动了会回 401，那时才清 Key 并报登录失效。
      let session = null
      try {
        session = await ensureSession(force)
      } catch (error) {
        if (error instanceof CredentialError && gateway?.key && !force) {
          log('warn', `Croli 登录态续期失败，继续使用现有网关 Key：${error.message}`)
        } else {
          throw error
        }
      }

      const needsKey = force || !gateway?.key
      if (needsKey) {
        if (!session) {
          throw new CredentialError(
            'session_expired',
            '登录态已失效，且没有可继续使用的网关 Key。请重新打开 Croli 官方客户端登录一次，再让插件导入。',
            { needsUserAction: true },
          )
        }
        const relayStartedAt = now()
        try {
          const picked = await exchangeGatewayKey({ accessToken: session.accessToken })
          gateway = { key: picked.key, baseUrl: picked.endpoint, models: picked.models, obtainedAt: now() }
          store.update((next) => {
            next.gateway = gateway
            next.device = { deviceId: keys.deviceId, checkedAt: now() }
          })
          log('info', `已换取网关 Key（${picked.models.length} 个模型，${now() - relayStartedAt}ms）`)
        } catch (error) {
          // relay 挂了但本地还有旧 Key：继续用旧 Key，别把网络故障当登录失效
          if (gateway?.key && error instanceof UpstreamError && error.retryable !== false) {
            log('warn', `换取网关 Key 失败，沿用旧 Key：${error.message}`)
          } else if (gateway?.key && error instanceof CredentialError) {
            throw error
          } else {
            throw error
          }
        }
      }

      if (!gateway?.key) {
        throw new UpstreamError('gateway_key_missing', '没有可用的网关 Key，请稍后重试', { retryable: true })
      }

      cached = {
        key: gateway.key,
        baseUrl: gateway.baseUrl || BASE_URL,
        deviceId: keys.deviceId,
        privateKey: keys.privateKey,
      }
      return cached
    })().finally(() => {
      inflight = null
    })

    return inflight
  }

  /** 上游报 Key 失效：丢掉缓存的 Key，下次 get 重新换。 */
  function invalidateGatewayKey() {
    cached = null
    store.update((state) => {
      delete state.gateway
    })
  }

  /** 401/403 之后调用：清 Key 并立刻重换一次。 */
  async function refreshAfterUnauthorized() {
    invalidateGatewayKey()
    return get({ force: false })
  }

  /**
   * 额度接口 401 之后调用：先看官方客户端是否已续期（免费、不动 refresh_token），
   * 没有更新的就强制续期一次；新 token 与刚才的不同则返回，否则抛错。
   */
  async function renewSessionAfterUnauthorized() {
    const before = store.load().session?.accessToken ?? ''
    const adopted = adoptNewerOfficial()
    if (adopted?.accessToken && adopted.accessToken !== before) return adopted.accessToken
    const session = await ensureSession(true)
    if (session.accessToken && session.accessToken !== before) return session.accessToken
    return session.accessToken
  }

  /**
   * 导入登录态：默认读官方 auth.json，也可直接给 refresh_token/access_token。
   * @param {{refreshToken?: string, accessToken?: string}} [options]
   */
  async function login(options = {}) {
    const refreshToken = typeof options.refreshToken === 'string' ? options.refreshToken.trim() : ''
    const accessToken = typeof options.accessToken === 'string' ? options.accessToken.trim() : ''

    if (!refreshToken && !accessToken) {
      const imported = importFromOfficial()
      if (!imported) {
        throw new CredentialError(
          'sign_in_required',
          '找不到 %APPDATA%\\croli\\auth.json。请先打开 Croli 官方客户端登录，或直接提供 refresh_token。',
          { needsUserAction: true },
        )
      }
      cached = null
      invalidateGatewayKey()
      return { source: 'official-client', uid: imported.uid, expiresAt: imported.expiresAt }
    }

    const session = { accessToken, refreshToken, expiresAt: 0, uid: jwtSubject(accessToken), importedAt: now() }
    if (!accessToken) {
      const refreshed = await refreshClerkSession({ refreshToken })
      session.accessToken = refreshed.accessToken
      session.refreshToken = refreshed.refreshToken
      session.expiresAt = refreshed.expiresAt
      session.uid = jwtSubject(refreshed.accessToken)
      writeOfficialAuth(
        { accessToken: session.accessToken, refreshToken: session.refreshToken, expiresAt: session.expiresAt },
        { uid: session.uid },
      )
    } else {
      session.expiresAt = expiresAtOf({ access_token: accessToken })
    }

    store.update((state) => {
      state.session = session
    })
    cached = null
    invalidateGatewayKey()
    return { source: refreshToken ? 'refresh-token' : 'access-token', uid: session.uid, expiresAt: session.expiresAt }
  }

  function logout() {
    cached = null
    device = null
    store.clearSession()
  }

  /** 给界面/工具用的只读快照。 */
  async function status() {
    const state = store.load()
    const session = state.session ?? {}
    const expiresAt = session.expiresAt > 0 ? session.expiresAt : expiresAtOf({ access_token: session.accessToken })
    let deviceId = state.device?.deviceId ?? ''
    let deviceReady = false
    try {
      const keys = await ensureDevice()
      deviceId = keys.deviceId
      deviceReady = true
    } catch (error) {
      log('warn', `设备凭据不可用：${error?.message ?? error}`)
    }
    const gateway = state.gateway ?? {}
    return {
      signedIn: Boolean(session.accessToken || session.refreshToken),
      uid: session.uid ?? '',
      sessionExpiresAt: expiresAt || 0,
      sessionExpired: Boolean(expiresAt) && expiresAt <= now(),
      deviceId,
      deviceReady,
      keyPresent: Boolean(gateway.key),
      keyTail: gateway.key ? String(gateway.key).slice(-6) : '',
      baseUrl: gateway.baseUrl || BASE_URL,
      models: Array.isArray(gateway.models) ? gateway.models : [],
    }
  }

  return {
    get,
    status,
    login,
    logout,
    importFromOfficial,
    invalidateGatewayKey,
    refreshAfterUnauthorized,
    renewSessionAfterUnauthorized,
    /** 额度/任务接口用的 Clerk JWT。 */
    async sessionToken() {
      const session = await ensureSession(false)
      return session.accessToken
    },
  }
}
