/**
 * relay：Clerk JWT → 网关 Key（`csk_`）。
 *
 * 选择算法（协议规格 §2.3）：归一化 resources → 只留「有 key 且 endpoint 命中网关」的
 * → 用模型数量做优先级（上游随时增删模型，绑定具体模型名会把正常账号判成登录失败）。
 */

import { BASE_URL, OFFICIAL_UA, RELAY_URL, TIMEOUTS } from '../core/constants.mjs'
import { httpJson } from '../protocol/http.mjs'
import { CredentialError, UpstreamError } from '../core/errors.mjs'
import { isJwt } from './clerk.mjs'

/**
 * @typedef {{key: string, endpoint: string, models: string[]}} GatewayResource
 */

/**
 * @param {any} payload
 * @returns {GatewayResource[]}
 */
export function normalizeResources(payload) {
  const list = Array.isArray(payload?.resources)
    ? payload.resources
    : Array.isArray(payload?.data?.resources)
      ? payload.data.resources
      : []
  /** @type {GatewayResource[]} */
  const out = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const key = typeof item.sk === 'string' ? item.sk : typeof item.apiKey === 'string' ? item.apiKey : ''
    const rawEndpoint = typeof item.url === 'string' ? item.url : typeof item.endpoint === 'string' ? item.endpoint : ''
    if (!key || !rawEndpoint) continue
    const models = Array.isArray(item.models)
      ? item.models.filter((model) => typeof model === 'string' && model)
      : []
    out.push({ key, endpoint: rawEndpoint.replace(/\/+$/, ''), models })
  }
  return out
}

/**
 * @param {GatewayResource[]} resources
 * @returns {GatewayResource | null}
 */
export function pickGatewayResource(resources) {
  const candidates = resources.filter((resource) => resource.models.length > 0)
  if (candidates.length === 0) return null
  const ranked = [...candidates].sort((a, b) => {
    const aBase = a.endpoint === BASE_URL ? 1 : 0
    const bBase = b.endpoint === BASE_URL ? 1 : 0
    if (aBase !== bBase) return bBase - aBase
    return b.models.length - a.models.length
  })
  return ranked[0] ?? null
}

/**
 * 用 Clerk JWT 换网关 Key。
 *
 * @param {{accessToken: string, signal?: AbortSignal}} options
 * @returns {Promise<GatewayResource>}
 */
export async function exchangeGatewayKey({ accessToken, signal }) {
  const token = typeof accessToken === 'string' ? accessToken.trim() : ''
  if (!isJwt(token)) {
    throw new CredentialError('session_expired', '本地登录态不是有效的 JWT，请重新导入 Croli 登录态', {
      needsUserAction: true,
    })
  }

  const response = await httpJson({
    method: 'GET',
    url: RELAY_URL,
    timeoutMs: TIMEOUTS.relay,
    signal,
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/json',
      'user-agent': OFFICIAL_UA,
    },
  })

  if (response.status === 401) {
    throw new CredentialError('session_expired', '登录态被上游拒绝（401），请重新打开 Croli 客户端登录后再导入', {
      needsUserAction: true,
    })
  }
  if (response.status !== 200) {
    const code = response.json?.error?.code ?? response.json?.code ?? ''
    throw new UpstreamError('relay_failed', `换取网关 Key 失败（HTTP ${response.status}${code ? ` / ${code}` : ''}）`, {
      status: response.status,
      retryable: response.status >= 500 || response.status === 429,
      body: typeof response.text === 'string' ? response.text.slice(0, 400) : '',
    })
  }

  const resources = normalizeResources(response.json)
  const picked = pickGatewayResource(resources)
  if (!picked) {
    const stats = `资源 ${resources.length} 个 / 带 Key ${resources.filter((r) => r.key).length} 个 / 带模型 ${resources.filter((r) => r.models.length > 0).length} 个`
    throw new UpstreamError('model_not_found', `上游没有返回可用的网关 Key（${stats}），可稍后重试或换账号`, {
      status: 404,
    })
  }
  return picked
}
