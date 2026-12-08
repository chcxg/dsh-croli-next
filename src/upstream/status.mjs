/**
 * 上游响应分类：把「状态码 + 响应体文案」翻译成可处理的错误类型。
 *
 * 上游的文案不稳定，所以按「先状态码、再关键文案」的顺序判，顺序即优先级。
 * 参考规格 §8.2。
 */

import { CredentialError, UpstreamError } from '../core/errors.mjs'

const MONEY = /余额|额度|积分|配额|欠费|充值|insufficient_quota|exceeded.*quota|payment required|credit/i
const TOO_LONG = /too long|context.*length|maximum context|request too large|超过.{0,6}(长度|上限)/i
const UPSTREAM_TIMEOUT = /timed?\s?out|超时|时间过长/i
const UPSTREAM_UNAVAILABLE = /bad gateway|service unavailable|upstream.*(unavailable|error)|网关错误/i
const CHANNEL_DOWN = /bad_response_status_code|no available channel|无可用渠道|上游服务错误/i
const MODEL_UNSERVED = /模型不存在|model.*not.*found|not supported model|isn't included|区域限制|price.*not.*configur|价格尚未配置/i
const RATE_LIMIT = /每分钟|频率限制|rate.?limit|too many requests|per (second|minute)|\b[tr]p[ms]\b|throttl/i
const DEVICE_GATE = /请将\s*Croli\s*(升级|更新)|当前设备无法使用|device (not allowed|unable to use)/i
const BAD_SIGNATURE = /missing_signature|bad_signature/i

/**
 * @param {object} response
 * @param {number} response.status
 * @param {string} [response.text]
 * @param {Record<string, any>} [response.headers]
 * @returns {import('../core/errors.mjs').CroliError}
 */
export function classifyFailure(response) {
  const status = response.status ?? 0
  const text = response.text ?? ''
  const headers = response.headers ?? {}
  const retryAfterMs = parseRetryAfter(headers['retry-after'])
  const deviceAuth = String(headers['x-croli-device-auth'] ?? '')

  // 签名/设备问题优先于其它分类：这两种 403 的处置完全不同。
  if (status === 403 && BAD_SIGNATURE.test(deviceAuth)) {
    const kind = /bad_signature/i.test(deviceAuth) ? 'bad_signature' : 'missing_signature'
    return new UpstreamError('device_signature_rejected', `设备签名被拒（${kind}）`, {
      status,
      retryable: false,
      body: text,
    })
  }
  if (status === 403 && DEVICE_GATE.test(text)) {
    return new UpstreamError('device_gate', '上游要求更新 Croli 客户端（当前设备不可用）', {
      status,
      retryable: false,
      body: text,
    })
  }

  if (status === 401) {
    return new CredentialError('key_rejected', '网关 Key 被上游拒绝（401），需要重新导入或刷新', {
      cause: undefined,
    })
  }
  if (status === 402) {
    return new UpstreamError('quota_exhausted', '积分不足，请充值或换模型', { status, retryable: false, body: text })
  }
  if (status === 429) {
    return new UpstreamError('rate_limited', '上游限流，稍后重试', {
      status,
      retryable: true,
      retryAfterMs: retryAfterMs || 5_000,
      body: text,
    })
  }
  if (status === 409) {
    return new UpstreamError('conflict', '同账号并发撞车，退避后重试', {
      status,
      retryable: true,
      retryAfterMs: retryAfterMs || 1_000,
      body: text,
    })
  }
  if (status === 530 || /cloudflare|1033/i.test(text)) {
    return new UpstreamError('gateway_down', 'Croli 网关隧道不可达（Cloudflare 1033），稍等重试', {
      status,
      retryable: true,
      retryAfterMs: retryAfterMs || 30_000,
      body: text,
    })
  }
  if (status >= 500) {
    return new UpstreamError('upstream_error', `上游故障（${status}）`, {
      status,
      retryable: true,
      retryAfterMs: retryAfterMs || 2_000,
      body: text,
    })
  }

  // 400/422 这类，靠文案细分类。
  if (status === 400 || status === 422) {
    if (MONEY.test(text)) {
      return new UpstreamError('quota_exhausted', '积分不足，请充值或换模型', { status, retryable: false, body: text })
    }
    if (TOO_LONG.test(text)) {
      return new UpstreamError('request_too_long', '请求超出模型上下文上限', { status, retryable: false, body: text })
    }
    if (UPSTREAM_TIMEOUT.test(text)) {
      return new UpstreamError('upstream_timeout', '上游请求超时', { status, retryable: true, body: text })
    }
    if (CHANNEL_DOWN.test(text)) {
      return new UpstreamError('channel_down', '上游暂无可用渠道', { status, retryable: true, body: text })
    }
    if (UPSTREAM_UNAVAILABLE.test(text)) {
      return new UpstreamError('upstream_unavailable', '上游暂不可用', { status, retryable: true, body: text })
    }
    if (MODEL_UNSERVED.test(text)) {
      return new UpstreamError('model_unserved', '该模型当前不可用', { status, retryable: false, body: text })
    }
    if (RATE_LIMIT.test(text)) {
      return new UpstreamError('rate_limited', '上游限流，稍后重试', {
        status,
        retryable: true,
        retryAfterMs: retryAfterMs || 5_000,
        body: text,
      })
    }
  }
  if (status === 404) {
    return new UpstreamError('model_not_found', '模型不存在或不可用', { status, retryable: false, body: text })
  }

  return new UpstreamError('unknown_upstream', `上游返回 ${status}`, { status, retryable: status >= 500, body: text })
}

/**
 * 从错误响应体里抠出给人看的一句话。
 * 上游有三种形状：`{error:{message}}`、`{error_code,error_msg}`、`{code,message}`。
 *
 * @param {string} text
 * @returns {string}
 */
export function messageOf(text) {
  if (!text) return ''
  let data = null
  try {
    data = JSON.parse(text)
  } catch {
    // 可能是 Cloudflare 的 HTML 错误页，只取前 200 个字符
    return text.replace(/\s+/g, ' ').trim().slice(0, 200)
  }
  const error = data?.error
  return (
    (typeof error === 'string' ? error : error?.message) ||
    data?.error_msg ||
    data?.message ||
    data?.msg ||
    ''
  ).toString().slice(0, 400)
}

/** @param {unknown} value @returns {number} */
export function parseRetryAfter(value) {
  if (value == null) return 0
  const raw = Array.isArray(value) ? value[0] : String(value)
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds, 120) * 1000
  const at = Date.parse(raw)
  if (Number.isFinite(at)) return Math.max(0, Math.min(at - Date.now(), 120_000))
  return 0
}
