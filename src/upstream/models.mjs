/**
 * 模型目录：`GET {base}/models`（需要签名）。
 *
 * 目录是「事实来源」，但它随时可能不可用（网关抖、Key 刚换）。
 * 因此策略是：能拿到就用它过滤静态表；拿不到就回退静态表，别让对话入口整个崩掉。
 */

import { httpJson } from '../protocol/http.mjs'
import { signRequest } from '../protocol/sign.mjs'
import { classifyFailure } from './status.mjs'
import { CredentialError, UpstreamError } from '../core/errors.mjs'
import { BASE_URL, OFFICIAL_UA, TIMEOUTS } from '../core/constants.mjs'

/**
 * @param {object} options
 * @param {string} options.key
 * @param {string} options.deviceId
 * @param {import('node:crypto').KeyObject} options.privateKey
 * @param {string} [options.baseUrl]
 */
export async function listModels(options) {
  const base = (options.baseUrl ?? BASE_URL).replace(/\/+$/, '')
  const url = `${base}/models`
  const signature = signRequest({
    method: 'GET',
    url,
    body: null,
    key: options.key,
    deviceId: options.deviceId,
    privateKey: options.privateKey,
  })
  const response = await httpJson({
    method: 'GET',
    url,
    timeoutMs: TIMEOUTS.models,
    headers: {
      accept: 'application/json',
      authorization: `Bearer ${options.key}`,
      'user-agent': OFFICIAL_UA,
      ...signature,
    },
  })
  if (response.status !== 200) throw classifyFailure(response)
  const data = response.json?.data
  if (!Array.isArray(data)) throw new UpstreamError('bad_catalog', '模型目录格式异常（没有 data 数组）')

  /** @type {Map<string, any>} */
  const byId = new Map()
  for (const item of data) {
    const id = typeof item?.id === 'string' ? item.id : typeof item === 'string' ? item : ''
    if (!id) continue
    byId.set(cleanModelId(id), item)
  }
  return byId
}

/**
 * 上游偶尔带 `croli/` 之类的前缀，统一剥掉再去对静态表。
 * @param {string} id
 */
export function cleanModelId(id) {
  return String(id).trim().replace(/^(?:croli|openai|anthropic)\//i, '')
}

/** 是不是「Key 本身不可用」这一类错误：可以据此触发一次换 Key。 */
export function isKeyFailure(error) {
  return error instanceof CredentialError || (error instanceof UpstreamError && error.status === 401)
}
