/**
 * DSH 的 LlmAdapter 实现（provider = `croli`）。
 *
 * 这里的职责只有三件：
 *   1. 把 DSH 的 GenerateOptions 翻译成 Croli 的 chat 请求（交给 messages.mjs）；
 *   2. 把上游归一化事件（text/reasoning/tool_call/usage/finish）写成 DSH 的 StreamChunk；
 *   3. 把上游异常翻译成带 `failure.code` 的失败，让宿主的重试策略能判可重试性。
 *
 * 刻意不做的事：不自己重试（宿主 `dsh-llm-retry` 已接管）、不缓存对话、不落盘。
 */

import { DEFAULT_MODEL_ID } from '../core/constants.mjs'
import { CredentialError, UpstreamError } from '../core/errors.mjs'
import { openChatStream } from '../upstream/chat.mjs'
import { fallbackEntry } from './catalog.mjs'
import { toChatMessages, toChatTools } from './messages.mjs'

export const PROVIDER_ID = 'croli-next'
export const PROVIDER_NAME = 'Croli 免费模型 · 新版'

/**
 * 构造一个「宿主能读懂」的失败：普通 Error + 自己的 code + 自己的 failure 快照。
 *
 * 宿主的 normalizeLlmFailure 优先读 error.failure 快照（要求 code 与 error.code 一致），
 * 因此不需要 import 宿主的 HarnessError，也不会被跨 realm 的 instanceof 问题坑到。
 *
 * @param {string} message
 * @param {string} code
 * @param {{status?: number, retryAfterMs?: number}} [extra]
 */
function llmError(message, code, extra = {}) {
  const error = new Error(message)
  error.code = code
  /** @type {Record<string, any>} */
  const failure = { message, code }
  if (Number.isInteger(extra.status) && extra.status >= 100 && extra.status < 600) failure.status = extra.status
  if (Number.isFinite(extra.retryAfterMs) && extra.retryAfterMs > 0) failure.providerRetryAfterMs = Math.ceil(extra.retryAfterMs)
  error.failure = failure
  return error
}

/**
 * 上游/凭据异常 → LlmFailure.code。可重试的码与宿主默认策略对齐。
 * @param {any} error
 */
export function toLlmError(error) {
  if (error?.failure?.code && error.code === error.failure.code) return error
  const status = Number.isInteger(error?.status) ? error.status : 0
  const retryAfterMs = Number.isFinite(error?.retryAfterMs) ? error.retryAfterMs : undefined
  if (error instanceof CredentialError) {
    return llmError(error.message, 'AUTH', { status })
  }
  if (error instanceof UpstreamError) {
    if (status === 401 || status === 403) return llmError(error.message, 'AUTH', { status })
    if (status === 402) return llmError(error.message, 'QUOTA', { status })
    if (status === 429) return llmError(error.message, 'RATE_LIMIT', { status, retryAfterMs })
    if (status >= 500) return llmError(error.message, 'SERVER', { status, retryAfterMs })
    if (status > 0) return llmError(error.message, `HTTP_${status}`, { status })
    if (error.retryable) return llmError(error.message, 'TRANSPORT')
    return llmError(error.message, 'UNKNOWN')
  }

  const code = String(error?.code ?? '')
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT' || /timed? ?out/i.test(String(error?.message))) {
    return llmError(String(error?.message ?? '请求超时'), 'TIMEOUT')
  }
  if (code === 'ECONNRESET' || code === 'ECONNREFUSED' || code === 'EPIPE' || code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return llmError(String(error?.message ?? '连接失败'), 'TRANSPORT')
  }
  return llmError(String(error?.message ?? '未知错误'), 'UNKNOWN')
}

/**
 * finish_reason → DSH FinishReason。
 * @param {string | null} reason
 * @param {boolean} hasToolCalls
 */
export function finishOf(reason, hasToolCalls) {
  const raw = typeof reason === 'string' ? reason.toLowerCase() : ''
  if (raw === 'length' || raw === 'max_tokens' || raw === 'max_output_tokens') return { kind: 'max-tokens' }
  if (raw === 'tool_calls' || raw === 'function_call') return { kind: 'tool-calls' }
  if (raw === 'content_filter' || raw === 'safety') return { kind: 'stop' }
  if (raw === 'error') return { kind: 'error', failure: { message: '上游以 error 结束流', code: 'SERVER' } }
  if (!raw && hasToolCalls) return { kind: 'tool-calls' }
  return { kind: 'stop' }
}

/**
 * @param {object} options
 * @param {{get: (opts?: any) => Promise<{key: string, deviceId: string, privateKey: import('node:crypto').KeyObject}>}} options.credentials
 * @param {ReturnType<typeof import('./catalog.mjs').createCatalog>} options.catalog
 * @param {(level: string, message: string) => void} [options.log]
 * @param {(info: {model: string, finish: string, usage: any}) => void} [options.onChatDone]
 */
export function createCroliAdapter({ credentials, catalog, log, onChatDone }) {
  const logger = typeof log === 'function' ? log : () => {}
  const notify = typeof onChatDone === 'function' ? onChatDone : null

  /**
   * 选模型：目录里找得到就用它，找不到按兜底条目发（让上游给出明确报错）。
   * @param {string} model
   */
  async function resolveEntry(model) {
    let entries = []
    try {
      entries = await catalog.list()
    } catch (error) {
      logger('warn', `模型目录不可用，使用兜底条目：${error?.message ?? error}`)
      entries = [fallbackEntry()]
    }
    const wanted = typeof model === 'string' ? model.trim() : ''
    if (wanted) {
      const hit = entries.find((entry) => entry.id === wanted)
      if (hit) return hit
      return { ...fallbackEntry(), id: wanted, name: wanted }
    }
    return entries[0] ?? fallbackEntry()
  }

  return {
    /** @param {string} provider */
    providerInfo(provider) {
      return { id: provider, name: PROVIDER_NAME }
    },

    /** @param {string} provider */
    async listModels(provider) {
      let entries
      try {
        entries = await catalog.list()
      } catch (error) {
        logger('warn', `列模型失败，退回兜底条目：${error?.message ?? error}`)
        entries = [fallbackEntry()]
      }
      return entries.map((entry) => ({
        provider,
        id: entry.id,
        name: entry.name,
        description: entry.description,
        inputModalities: ['text'],
      }))
    },

    /**
     * @param {string} provider
     * @param {string} model
     */
    async resolveModel(provider, model) {
      const entry = await resolveEntry(model)
      /** @type {Record<string, any>} */
      const info = {
        provider,
        id: entry.id,
        name: entry.name,
        description: entry.description,
        inputModalities: ['text'],
        context: { contextWindow: entry.contextWindow },
        defaultMaxTokens: entry.maxTokens,
      }
      if (entry.reasoning) {
        info.reasoning = {
          efforts: [
            { id: 'low', name: '低' },
            { id: 'medium', name: '中' },
            { id: 'high', name: '高' },
          ],
          defaultEffort: 'medium',
        }
        info.systemPromptUpdate = true
      }
      return info
    },

    /**
     * 主链路：DSH 一次对话 → 一串 StreamChunk。
     * @param {any} options
     */
    async *stream(options) {
      const entry = await resolveEntry(options.model)
      const controller = new AbortController()
      const outer = options.signal
      const onAbort = () => controller.abort()
      if (outer) {
        if (outer.aborted) controller.abort()
        else outer.addEventListener('abort', onAbort, { once: true })
      }

      /** @type {AsyncGenerator<any, void, void> | null} */
      let events = null
      let completed = false
      let nextIndex = 0
      /** @type {Map<number, any>} 已开块：index → {type, text, id, name, args} */
      const blocks = new Map()
      let textIndex = null
      let reasoningIndex = null
      /** @type {Map<number, {blockIndex: number | null, id: string, name: string, args: string, emitted: number}>} */
      const toolCalls = new Map()
      let sawToolCall = false
      let finishReason = null
      let truncated = false
      /** @type {any} */
      let usage = null

      const openBlock = (type) => {
        const index = nextIndex++
        blocks.set(index, { type, text: '', id: '', name: '', args: '' })
        return index
      }
      const closeBlock = (index) => {
        const block = blocks.get(index)
        if (!block) return null
        blocks.delete(index)
        if (block.type === 'text') return { type: 'text', text: block.text }
        if (block.type === 'reasoning') return { type: 'reasoning', text: block.text }
        if (block.type === 'tool-call') {
          return { type: 'tool-call', id: block.id, name: block.name, arguments: block.args }
        }
        return null
      }

      try {
        const creds = await credentials.get()
        const messages = toChatMessages(options)
        const tools = toChatTools(options.tools)
        const reasoningEffort = entry.reasoning && typeof options.reasoningEffort === 'string'
          ? options.reasoningEffort
          : undefined

        events = await openChatStream({
          model: entry.id,
          messages,
          tools,
          key: creds.key,
          baseUrl: creds.baseUrl,
          deviceId: creds.deviceId,
          privateKey: creds.privateKey,
          maxTokens: options.maxTokens,
          temperature: options.temperature,
          reasoningEffort,
          signal: controller.signal,
        })

        for await (const event of events) {
          if (controller.signal.aborted) break
          switch (event.type) {
            case 'reasoning': {
              if (reasoningIndex === null) {
                reasoningIndex = openBlock('reasoning')
                yield { type: 'block-start', index: reasoningIndex, blockType: 'reasoning' }
              }
              blocks.get(reasoningIndex).text += event.text
              yield { type: 'reasoning-delta', index: reasoningIndex, text: event.text }
              break
            }
            case 'text': {
              if (textIndex === null) {
                textIndex = openBlock('text')
                yield { type: 'block-start', index: textIndex, blockType: 'text' }
              }
              blocks.get(textIndex).text += event.text
              yield { type: 'text-delta', index: textIndex, text: event.text }
              break
            }
            case 'tool_call_start': {
              sawToolCall = true
              const index = event.index
              let state = toolCalls.get(index)
              if (!state) {
                state = { blockIndex: null, id: '', name: '', args: '', emitted: 0 }
                toolCalls.set(index, state)
              }
              if (event.id) state.id = event.id
              if (event.name) state.name = event.name
              if (state.blockIndex === null && state.name) {
                const blockIndex = openBlock('tool-call')
                const block = blocks.get(blockIndex)
                block.id = state.id
                block.name = state.name
                block.args = state.args
                state.blockIndex = blockIndex
                yield { type: 'tool-call-delta', index: blockIndex, id: state.id, name: state.name }
                if (state.args.length > 0) {
                  yield { type: 'tool-call-delta', index: blockIndex, id: state.id, name: state.name, argumentsDelta: state.args }
                  state.emitted = state.args.length
                }
              }
              break
            }
            case 'tool_call_delta': {
              sawToolCall = true
              const index = event.index
              let state = toolCalls.get(index)
              if (!state) {
                state = { blockIndex: null, id: '', name: '', args: '', emitted: 0 }
                toolCalls.set(index, state)
              }
              state.args += event.arguments
              if (state.blockIndex !== null) {
                const block = blocks.get(state.blockIndex)
                if (block) block.args = state.args
                const delta = state.args.slice(state.emitted)
                if (delta.length > 0) {
                  state.emitted = state.args.length
                  yield { type: 'tool-call-delta', index: state.blockIndex, id: state.id, name: state.name, argumentsDelta: delta }
                }
              }
              break
            }
            case 'usage':
              usage = event.usage
              break
            case 'finish':
              finishReason = event.reason
              break
            case 'truncated':
              truncated = true
              break
            default:
              break
          }
        }

        // 收尾：先关所有还开着的块（按 index 升序），再 usage，最后 finish
        const openIndices = [...blocks.keys()].sort((a, b) => a - b)
        for (const index of openIndices) {
          const block = closeBlock(index)
          if (block) yield { type: 'block-end', index, block }
        }

        if (usage) {
          const cached = Math.max(0, Number(usage.cachedTokens ?? 0) || 0)
          const input = Math.max(0, (Number(usage.promptTokens ?? 0) || 0) - cached)
          const output = Math.max(0, Number(usage.completionTokens ?? 0) || 0)
          yield {
            type: 'usage',
            usage: {
              inputTokens: input,
              outputTokens: output,
              totalTokens: Number(usage.totalTokens ?? 0) > 0 ? Number(usage.totalTokens) : input + output,
              ...(cached > 0 ? { cacheReadTokens: cached } : {}),
            },
          }
        }

        if (controller.signal.aborted) {
          yield { type: 'finish', reason: { kind: 'aborted', failure: { message: '对话已取消', code: 'ABORTED' } } }
        } else if (truncated && finishReason === null) {
          yield {
            type: 'finish',
            reason: { kind: 'error', failure: { message: '上游在流结束前断开连接', code: 'STREAM_CLOSED' } },
          }
        } else {
          yield { type: 'finish', reason: finishOf(finishReason, sawToolCall) }
        }
        completed = true
        if (notify && !controller.signal.aborted) {
          // 副链路（签到/任务上报）出错不能影响对话本身
          try {
            notify({ model: entry.id, finish: finishReason ?? '', usage })
          } catch (error) {
            logger('warn', `对话完成回调失败：${error?.message ?? error}`)
          }
        }
      } catch (error) {
        logger('error', `对话失败：${error?.message ?? error}`)
        // 已经发过正文的流不再抛（宿主要么重试、要么把错误写进对话）；统一用 error finish 收尾
        const failure = toLlmError(error).failure
        yield { type: 'finish', reason: { kind: 'error', failure } }
      } finally {
        if (outer) outer.removeEventListener('abort', onAbort)
        if (!completed) controller.abort()
      }
    },
  }
}

export { DEFAULT_MODEL_ID }
