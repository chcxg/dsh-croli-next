/**
 * Clerk 会话层：读官方客户端 auth.json、判过期、刷新、原子写回。
 *
 * 三个坑（协议规格 §1.2–1.5）：
 *   1. `expires_at` 可能是 ISO 字符串，也可能被写过成 Unix 秒，两种都要能读；
 *   2. refresh_token 是一次性轮换的，**先落盘再换 Key**，否则会永久失效；
 *   3. 只有文件已存在才写回，不给没装客户端的机器凭空造登录态。
 */

import { existsSync, readFileSync, renameSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { CLERK_CLIENT_ID, CLERK_TOKEN_URL, OFFICIAL_UA, TIMEOUTS } from '../core/constants.mjs'
import { httpJson } from '../protocol/http.mjs'
import { CredentialError, UpstreamError } from '../core/errors.mjs'

export const JWT_RE = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/

/** @param {unknown} value */
export function isJwt(value) {
  return typeof value === 'string' && JWT_RE.test(value)
}

/**
 * 解 JWT 第二段（不验签，只读声明）。
 * @param {string} token
 * @returns {Record<string, any> | null}
 */
export function jwtPayload(token) {
  if (!isJwt(token)) return null
  try {
    const part = token.split('.')[1]
    const json = Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
    const parsed = JSON.parse(json)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/** @param {string} token */
export function jwtSubject(token) {
  const sub = jwtPayload(token)?.sub
  return typeof sub === 'string' ? sub : ''
}

/**
 * JWT `exp` → 毫秒；读不到返回 0。
 * @param {string} token
 */
export function jwtExpiresAt(token) {
  const exp = jwtPayload(token)?.exp
  return typeof exp === 'number' && exp > 0 ? exp * 1000 : 0
}

/**
 * 过期时间：优先文档字段（ISO 或秒），否则退回 JWT exp。
 * @param {{access_token?: string, accessToken?: string, expires_at?: any, expiresAt?: any}} document
 */
export function expiresAtOf(document) {
  const raw = document?.expires_at ?? document?.expiresAt
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw * 1000
  if (typeof raw === 'string' && raw) {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  const token = document?.access_token ?? document?.accessToken
  return typeof token === 'string' ? jwtExpiresAt(token) : 0
}

/** 官方客户端 auth.json 路径（环境变量优先）。 */
export function officialAuthFile() {
  if (typeof process.env.CROLI_AUTH_FILE === 'string' && process.env.CROLI_AUTH_FILE) {
    return process.env.CROLI_AUTH_FILE
  }
  const home = homedir()
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || join(home, 'AppData', 'Roaming')
    return join(appData, 'croli', 'auth.json')
  }
  if (process.platform === 'darwin') return join(home, 'Library', 'Application Support', 'Croli', 'auth.json')
  return join(home, '.config', 'croli', 'auth.json')
}

/**
 * 读官方 auth.json。
 * @param {string} [file]
 * @returns {{file: string, accessToken: string, refreshToken: string, expiresAt: number} | null}
 */
export function readOfficialAuth(file = officialAuthFile()) {
  try {
    if (!existsSync(file)) return null
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const accessToken = typeof parsed?.access_token === 'string' ? parsed.access_token : ''
    const refreshToken = typeof parsed?.refresh_token === 'string' ? parsed.refresh_token : ''
    if (!accessToken && !refreshToken) return null
    return { file, accessToken, refreshToken, expiresAt: expiresAtOf(parsed) }
  } catch {
    return null
  }
}

/**
 * 原子写回 auth.json：只更新三个字段，其余键原样保留。
 * @param {{accessToken: string, refreshToken: string, expiresAt: number}} session
 * @param {{file?: string, uid?: string}} [options]
 * @returns {boolean} 是否真的写了
 */
export function writeOfficialAuth(session, options = {}) {
  const file = options.file ?? officialAuthFile()
  try {
    if (!existsSync(file)) return false
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (!parsed || typeof parsed !== 'object') return false
    const existingUid = jwtSubject(parsed.access_token ?? '')
    const nextUid = options.uid || jwtSubject(session.accessToken)
    // 多账号防串写：文件里的会话不属于本账号就只读不写
    if (existingUid && nextUid && existingUid !== nextUid) return false

    const wasIso = typeof parsed.expires_at === 'string'
    const document = {
      ...parsed,
      access_token: session.accessToken,
      refresh_token: session.refreshToken,
      expires_at: wasIso ? new Date(session.expiresAt).toISOString() : Math.floor(session.expiresAt / 1000),
    }
    mkdirSync(dirname(file), { recursive: true })
    const temp = `${file}.croli-next-${process.pid}-${randomUUID()}.tmp`
    writeFileSync(temp, JSON.stringify(document, null, 2), { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, file)
    return true
  } catch {
    return false
  }
}

/**
 * 用 refresh_token 换新会话。refresh_token 一次性轮换，返回里可能带新的。
 *
 * @param {{refreshToken: string, signal?: AbortSignal}} options
 * @returns {Promise<{accessToken: string, refreshToken: string, expiresAt: number}>}
 */
export async function refreshClerkSession({ refreshToken, signal }) {
  const token = typeof refreshToken === 'string' ? refreshToken.trim() : ''
  if (!token) {
    throw new CredentialError('session_expired', '没有 refresh_token，无法续期；请在插件里重新导入登录态', {
      needsUserAction: true,
    })
  }

  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: CLERK_CLIENT_ID,
    refresh_token: token,
  }).toString()

  const response = await httpJson({
    method: 'POST',
    url: CLERK_TOKEN_URL,
    body,
    timeoutMs: TIMEOUTS.credits,
    signal,
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
      'user-agent': OFFICIAL_UA,
    },
  })

  if (response.status === 400 || response.status === 401 || response.status === 403) {
    throw new CredentialError(
      'session_expired',
      '登录态已失效（refresh_token 被上游拒绝）。请重新打开 Croli 官方客户端登录一次，再让插件导入。',
      { needsUserAction: true },
    )
  }
  if (response.status !== 200) {
    throw new UpstreamError('clerk_token_failed', `续期失败（HTTP ${response.status}）`, {
      status: response.status,
      retryable: response.status >= 500,
    })
  }

  const accessToken = typeof response.json?.access_token === 'string' ? response.json.access_token : ''
  if (!isJwt(accessToken)) {
    throw new UpstreamError('clerk_token_shape', '续期响应里没有可用的 access_token')
  }
  const rotated = typeof response.json?.refresh_token === 'string' && response.json.refresh_token
    ? response.json.refresh_token
    : token
  const ttlSeconds = Number(response.json?.expires_in)
  const expiresAt = Number.isFinite(ttlSeconds) && ttlSeconds > 0
    ? Date.now() + ttlSeconds * 1000
    : jwtExpiresAt(accessToken)

  return { accessToken, refreshToken: rotated, expiresAt }
}
