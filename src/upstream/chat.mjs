/**
 * Croli 对话接口（OpenAI Chat-Completions 兼容）。
 *
 * 这里只负责「一个请求 → 一串归一化事件」：
 *   text / reasoning / tool_call_start / tool_call_delta / usage / finish
 * 不掺 DSH、不掺重试策略，重试由调用方决定（正文已出就不能重试）。
 */

import { httpJson, httpStream } from '../protocol/http.mjs'
import { signRequest } from '../protocol/sign.mjs'
import { classifyFailure, messageOf } from './status.mjs'
import { readSseData, isDone } from './sse.mjs'
import { createDsmlFilter } from './dsml.mjs'
import { CroliError, UpstreamError } from '../core/errors.mjs'
import { BASE_URL, OFFICIAL_UA, TIMEOUTS } from '../core/constants.mjs'

/**
 * @typedef {object} ChatRequest
 * @property {string} model
 * @property {Array<{role: string, content?: any, tool_calls?: any[], tool_call_id?: string}>} messages
 * @property {string} key  csk_ 网关 Key
 * @property {string} deviceId
 * @property {import('node:crypto').KeyObject} privateKey
 * @property {any[]} [tools]
 * @property {number} [maxTokens]
 * @property {number} [temperature]
 * @property {string} [reasoningEffort]
 * @property {AbortSignal} [signal]
 * @property {string} [baseUrl]
 * @property {(body: string) => string} [filterBody]
 */

/**
 * 组装请求体。字段顺序不影响签名（签名的是最终字节），但这里保持稳定便于比对。
 *
 * @param {ChatRequest & {stream?: boolean}} request
 */
export function buildChatBody(request) {
  /** @type {Record<string, any>} */
  const body = {
    model: request.model,
    messages: request.messages,
    stream: request.stream !== false,
  }
  if (request.stream !== false) body.stream_options = { include_usage: true }
  if (request.tools?.length) {
    body.tools = request.tools
    body.tool_choice = 'auto'
  }
  if (Number.isFinite(request.maxTokens) && request.maxTokens > 0) body.max_tokens = Math.floor(request.maxTokens)
  if (Number.isFinite(request.temperature)) body.temperature = request.temperature
  if (request.reasoningEffort) body.reasoning_effort = request.reasoningEffort
  return body
}

/**
 * 发起流式对话并逐事件产出。失败时抛 CredentialError / UpstreamError。
 *
 * @param {ChatRequest} request
 * @returns {Promise<AsyncGenerator<ChatEvent, void, void>>}
 */
export async function openChatStream(request) {
  const base = (request.baseUrl ?? BASE_URL).replace(/\/+$/, '')
  const url = `${base}/chat/completions`
  const body = buildChatBody({ ...request, stream: true })
  const bodyText = JSON.stringify(body)

  const signature = signRequest({
    method: 'POST',
    url,
    body: bodyText,
    key: request.key,
    deviceId: request.deviceId,
    privateKey: request.privateKey,
  })

  const response = await httpStream({
    url,
    body: bodyText,
    signal: request.signal,
    idleMs: TIMEOUTS.chatIdle,
    totalMs: TIMEOUTS.chatTotal,
    headers: {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      authorization: `Bearer ${request.key}`,
      'user-agent': OFFICIAL_UA,
      ...signature,
    },
  })

  if (response.status >= 400) {
    const text = await drain(response.stream)
    response.abort()
    throw classifyFailure({ status: response.status, text, headers: response.headers })
  }
  if (response.status !== 200) {
    response.abort()
    throw new UpstreamError('unexpected_status', `对话接口返回 ${response.status}`, { status: response.status })
  }

  return foldStream(response.stream, request.signal)
}

/**
 * 非流式对话（给探针 / 小工具用，主链路走流式）。
 *
 * @param {ChatRequest} request
 */
export async function chatOnce(request) {
  const base = (request.baseUrl ?? BASE_URL).replace(/\/+$/, '')
  const url = `${base}/chat/completions`
  const bodyText = JSON.stringify(buildChatBody({ ...request, stream: false }))
  const signature = signRequest({
    method: 'POST',
    url,
    body: bodyText,
    key: request.key,
    deviceId: request.deviceId,
    privateKey: request.privateKey,
  })
  const response = await httpJson({
    method: 'POST',
    url,
    body: bodyText,
    signal: request.signal,
    timeoutMs: TIMEOUTS.chatTotal,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${request.key}`,
      'user-agent': OFFICIAL_UA,
      ...signature,
    },
  })
  if (response.status !== 200) {
    throw classifyFailure(response)
  }
  const choice = response.json?.choices?.[0]
  if (!choice) throw new UpstreamError('empty_response', '对话接口没有返回 choices')
  return {
    content: textOf(choice.message?.content),
    reasoning: textOf(choice.message?.reasoning_content ?? choice.message?.reasoning),
    toolCalls: Array.isArray(choice.message?.tool_calls) ? choice.message.tool_calls : [],
    finishReason: choice.finish_reason ?? null,
    usage: normalizeUsage(response.json?.usage),
    raw: response.json,
  }
}

/**
 * 把 SSE 折叠成归一化事件。思考与正文各走各的，顺序不做假设。
 *
 * @param {import('node:stream').Readable} stream
 * @param {AbortSignal} [signal]
 * @returns {AsyncGenerator<ChatEvent, void, void>}
 */
export async function* foldStream(stream, signal) {
  /** @type {Map<number, {id?: string, name?: string, started: boolean}>} */
  const toolCalls = new Map()
  // DeepSeek 系会在正文里塞「工具调用」特殊 token 的开头，这里统一剥掉
  const dsml = createDsmlFilter()
  let sawDone = false
  let sawFinish = false
  let sawAny = false

  for await (const data of readSseData(stream)) {
    if (signal?.aborted) return
    if (isDone(data)) {
      sawDone = true
      break
    }
    sawAny = true
    let payload
    try {
      payload = JSON.parse(data)
    } catch {
      // 有些网关会在流里塞心跳/普通文本，跳过而不是把整个对话打死
      continue
    }

    if (payload?.error) {
      throw new UpstreamError('stream_error', messageOf(data) || '上游在流中返回错误', {
        status: 200,
        retryable: false,
        body: data,
      })
    }

    if (payload?.usage) yield { type: 'usage', usage: normalizeUsage(payload.usage) }

    const choice = payload?.choices?.[0]
    if (!choice) continue
    const delta = choice.delta ?? choice.message ?? {}

    const reasoning = textOf(delta.reasoning_content ?? delta.reasoning)
    if (reasoning) {
      sawAny = true
      yield { type: 'reasoning', text: reasoning }
    }

    const text = textOf(delta.content)
    if (text) {
      sawAny = true
      const clean = dsml.push(text)
      if (clean) yield { type: 'text', text: clean }
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const call of delta.tool_calls) {
        const index = Number.isInteger(call?.index) ? call.index : toolCalls.size
        let state = toolCalls.get(index)
        if (!state) {
          state = { started: false }
          toolCalls.set(index, state)
        }
        const id = typeof call?.id === 'string' && call.id ? call.id : state.id
        const name = typeof call?.function?.name === 'string' && call.function.name ? call.function.name : state.name
        state.id = id
        state.name = name
        // 名字一到就可以开工具调用；有的上游把 name 放在后续分片，届时补发 start
        if (!state.started && (state.name || state.id)) {
          state.started = true
          yield { type: 'tool_call_start', index, id: state.id, name: state.name ?? '' }
        }
        const args = call?.function?.arguments
        if (typeof args === 'string' && args.length > 0) {
          yield { type: 'tool_call_delta', index, arguments: args }
        } else if (args && typeof args === 'object') {
          yield { type: 'tool_call_delta', index, arguments: JSON.stringify(args) }
        }
      }
    }

    if (choice.finish_reason) {
      sawFinish = true
      yield { type: 'finish', reason: choice.finish_reason }
    }
  }

  const tail = dsml.flush()
  if (tail) yield { type: 'text', text: tail }

  // 标记出现过但始终没有 tool_calls：上游把工具调用截断了（实测会先静默一两分钟再 close）
  if (dsml.sawMarker()) yield { type: 'dsml_marker' }

  if (!sawDone && !sawFinish) {
    // 连接被上游掐断：如果已经有正文，调用方会把它当截断处理，这里只标记
    yield { type: 'truncated', sawAny }
  }
}

/**
 * @typedef {{type:'text',text:string}
 *   | {type:'reasoning',text:string}
 *   | {type:'tool_call_start',index:number,id?:string,name:string}
 *   | {type:'tool_call_delta',index:number,arguments:string}
 *   | {type:'usage',usage:NormalizedUsage}
 *   | {type:'finish',reason:string}
 *   | {type:'truncated',sawAny:boolean}} ChatEvent
 */

/**
 * @typedef {{promptTokens:number, completionTokens:number, totalTokens:number, cachedTokens?:number}} NormalizedUsage
 */

/** @param {any} usage @returns {NormalizedUsage} */
export function normalizeUsage(usage) {
  return {
    promptTokens: Number(usage?.prompt_tokens ?? 0) || 0,
    completionTokens: Number(usage?.completion_tokens ?? 0) || 0,
    totalTokens: Number(usage?.total_tokens ?? 0) || 0,
    cachedTokens: Number(usage?.prompt_tokens_details?.cached_tokens ?? usage?.cached_tokens ?? 0) || 0,
  }
}

/**
 * content 可能是字符串、字符串数组或 null。
 * @param {any} content
 * @returns {string}
 */
export function textOf(content) {
  if (content == null) return ''
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : part?.text ?? ''))
      .filter(Boolean)
      .join('')
  }
  if (typeof content === 'object' && typeof content.text === 'string') return content.text
  return ''
}

/**
 * 读空一个流，返回文本（限长），用于错误响应。
 * @param {import('node:stream').Readable} stream
 * @param {number} [limit]
 */
export async function drain(stream, limit = 64 * 1024) {
  const chunks = []
  let size = 0
  try {
    for await (const chunk of stream) {
      size += chunk.length
      chunks.push(chunk)
      if (size >= limit) break
    }
  } catch {
    // 读错误时返回已读部分即可
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** 便于调用方判断：这个错误要不要退避重试 */
export function isRetryableError(error) {
  return error instanceof CroliError ? error.retryable === true : false
}
