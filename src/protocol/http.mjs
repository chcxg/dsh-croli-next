/**
 * 直连 HTTP 客户端。
 *
 * 为什么不用 `globalThis.fetch`：DSH 里可能有 wire guard 之类的全局 fetch 改写，
 * 而带 `x-croli-signature` 的请求「签名覆盖 body」，任何改写都会让签名失效。
 * 这里用 `node:https`（本地测试服务器走 `node:http`）直发，body 字节发出去是什么，签名就是什么。
 *
 * 约定：
 * - 不自动跟随重定向（避免 Bearer 被带到别的主机）。
 * - 非 2xx 不抛错，交给调用方按状态码分类；网络层错误才抛 UpstreamError。
 * - 超时分两种：JSON 请求用整体超时；流式用空闲超时（多久没有新字节）。
 */

import { request as httpsRequest } from 'node:https'
import { request as httpRequest } from 'node:http'
import { UpstreamError } from '../core/errors.mjs'
import { MAX_STREAM_BYTES } from '../core/constants.mjs'

/**
 * @typedef {object} HttpResult
 * @property {number} status
 * @property {Record<string, string | string[] | undefined>} headers
 * @property {string} text 原始响应文本（可能被截断到上限）
 * @property {any | null} json 能解析成 JSON 时的对象，否则 null
 */

/**
 * 发一个请求并读完整个响应（适合 relay / 额度 / 任务这类小 JSON）。
 *
 * @param {object} options
 * @param {string} [options.method]
 * @param {string} options.url
 * @param {Record<string, string>} [options.headers]
 * @param {string | Buffer} [options.body] 必须与实际签名用的字节一致
 * @param {number} [options.timeoutMs]
 * @param {number} [options.maxBytes]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<HttpResult>}
 */
export async function httpJson(options) {
  const { method = 'GET', url, headers = {}, body, timeoutMs = 30_000, signal } = options
  const maxBytes = options.maxBytes ?? 8 * 1024 * 1024
  const chunks = []
  let received = 0

  const res = await send({ method, url, headers, body, timeoutMs, signal })
  await new Promise((resolve, reject) => {
    res.on('data', (chunk) => {
      received += chunk.length
      if (received > maxBytes) {
        res.destroy()
        reject(new UpstreamError('response_too_large', `响应超过 ${maxBytes} 字节`, { retryable: false }))
        return
      }
      chunks.push(chunk)
    })
    res.on('end', resolve)
    res.on('error', (error) => reject(networkError(error, url)))
  })

  const text = Buffer.concat(chunks).toString('utf8')
  return { status: res.statusCode ?? 0, headers: res.headers, text, json: parseJson(text) }
}

/**
 * 发一个流式请求，返回可读流（适合 SSE）。
 * 空闲超时：连接后 `idleMs` 内没有新字节就断开，避免长回答被一刀切砍掉。
 *
 * @param {object} options
 * @param {string} options.url
 * @param {Record<string, string>} [options.headers]
 * @param {string | Buffer} [options.body]
 * @param {number} [options.idleMs]
 * @param {number} [options.totalMs]
 * @param {number} [options.maxBytes]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{status: number, headers: any, stream: import('node:stream').Readable, abort: () => void}>}
 */
export async function httpStream(options) {
  const {
    url,
    headers = {},
    body,
    idleMs = 90_000,
    totalMs = 300_000,
    signal,
    maxBytes = MAX_STREAM_BYTES,
  } = options

  const res = await send({ method: 'POST', url, headers, body, timeoutMs: idleMs, signal })
  // 连接建立后，读写节奏交给下面的空闲计时器；socket 级的固定超时会误杀长思考
  res.socket?.setTimeout(0)
  let received = 0
  let timer = null

  /** 每收到一片就重新计时：这里量的是「多久没有新数据」，不是总时长。 */
  const guard = () => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      res.destroy(new UpstreamError('stream_idle_timeout', '流式响应长时间没有新数据', { retryable: true }))
    }, idleMs)
    timer.unref?.()
  }
  guard()
  const stop = setTimeout(() => {
    res.destroy(new UpstreamError('stream_total_timeout', `流式响应超过总时限 ${totalMs}ms`, { retryable: true }))
  }, totalMs)
  stop.unref?.()
  res.on('data', (chunk) => {
    received += chunk.length
    if (received > maxBytes) {
      res.destroy(new UpstreamError('response_too_large', `流式响应超过 ${maxBytes} 字节`, { retryable: false }))
      return
    }
    guard()
  })
  res.once('end', () => {
    clearTimeout(timer)
    clearTimeout(stop)
  })
  res.once('close', () => {
    clearTimeout(timer)
    clearTimeout(stop)
  })

  return { status: res.statusCode ?? 0, headers: res.headers, stream: res, abort: () => res.destroy() }
}

/**
 * @param {object} options
 * @param {string} options.method
 * @param {string} options.url
 * @param {Record<string, string>} options.headers
 * @param {string | Buffer | undefined} options.body
 * @param {number} options.timeoutMs
 * @param {AbortSignal} [options.signal]
 */
function send({ method, url, headers, body, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    let target
    try {
      target = new URL(url)
    } catch (cause) {
      reject(new UpstreamError('bad_url', `无法解析地址：${url}`, { cause }))
      return
    }

    const bodyBuffer = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8')
    /** @type {Record<string, string>} */
    const outgoing = { ...headers }
    if (bodyBuffer) outgoing['content-length'] = String(bodyBuffer.length)

    const isHttp = target.protocol === 'http:'
    const req = (isHttp ? httpRequest : httpsRequest)(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (isHttp ? 80 : 443),
        path: `${target.pathname}${target.search}`,
        method,
        headers: outgoing,
      },
      (res) => {
        const status = res.statusCode ?? 0
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume()
          reject(
            new UpstreamError('redirect_not_followed', `上游返回重定向（${status}），拒绝跟随`, {
              status,
              retryable: false,
            }),
          )
          return
        }
        resolve(res)
      },
    )

    req.setTimeout(timeoutMs, () => {
      req.destroy(new UpstreamError('upstream_timeout', `请求超时（${timeoutMs}ms）：${target.pathname}`, { retryable: true }))
    })
    req.on('error', (error) => reject(networkError(error, url)))
    if (signal) {
      if (signal.aborted) {
        req.destroy(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
      } else {
        signal.addEventListener('abort', () => {
          req.destroy(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
        }, { once: true })
      }
    }
    if (bodyBuffer) req.write(bodyBuffer)
    req.end()
  })
}

/**
 * @param {unknown} error
 * @param {string} url
 */
function networkError(error, url) {
  if (error instanceof UpstreamError) return error
  const code = /** @type {any} */ (error)?.code ?? ''
  const message = error instanceof Error ? error.message : String(error)
  if (code === 'ABORT_ERR' || /aborted/i.test(message)) {
    return new UpstreamError('aborted', '请求被取消', { retryable: false, cause: error })
  }
  return new UpstreamError('network_error', `网络错误（${code || 'unknown'}）：${message}`, {
    retryable: true,
    cause: error,
  })
}

/** @param {string} text */
function parseJson(text) {
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}
