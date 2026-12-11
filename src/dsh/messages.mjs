/**
 * DSH 请求模型 → OpenAI Chat-Completions 请求体的翻译层。
 *
 * 只做「形状转换」，不碰网络、不碰凭据。上游是通用 OpenAI 兼容中转，
 * 因此这里刻意保守：不认识的块一律降级成文本占位，宁可丢信息也不发脏字段。
 */

import { textOf } from '../upstream/chat.mjs'
import { stripDsml } from '../upstream/dsml.mjs'

/** 图片/文件块：本通道只声明文本能力，降级成占位说明而不是把 base64 发出去。 */
const ATTACHMENT_PLACEHOLDER = '[附件已省略：croli 免费池通道只声明文本能力]'

/**
 * 历史里可能残留 `<｜DSML｜…` 垃圾（有客户端把它当正文存进过会话）。回传给模型会让它
 * 有样学样继续吐 token、却不出真正的 tool_calls —— 宿主的反应就是「参数缺失」重试。
 * 所以发送前统一清一遍。
 * @param {string} text
 */
function clean(text) {
  return text.includes('<｜') ? stripDsml(text) : text
}

/**
 * 单块 → 文本。text 之外的内容不进入文本通道。
 * @param {any} block
 * @returns {string}
 */
function blockText(block) {
  if (!block || typeof block !== 'object') return ''
  switch (block.type) {
    case 'text':
      return typeof block.text === 'string' ? block.text : ''
    case 'image':
    case 'file':
      return ATTACHMENT_PLACEHOLDER
    default:
      return ''
  }
}

/**
 * content 可能是字符串、块数组或上游形状的对象。
 * @param {any} content
 * @returns {string}
 */
export function partsText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map(blockText).filter(Boolean).join('')
  return textOf(content)
}

/** 思考块拼回 reasoning_content（DeepSeek 系在工具回路里要求回传）。 */
function reasoningText(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block?.type === 'reasoning')
    .map((block) => (typeof block.text === 'string' ? block.text : ''))
    .join('')
}

/** 工具调用块 → OpenAI tool_calls。arguments 必须是 JSON 字符串。 */
function toolCallsOf(content) {
  if (!Array.isArray(content)) return []
  return content
    .filter((block) => block?.type === 'tool-call' && block.name)
    .map((block) => ({
      id: block.id,
      type: 'function',
      function: {
        name: block.name,
        arguments:
          typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {}),
      },
    }))
}

/**
 * @param {any} message
 * @returns {Record<string, any> | null}
 */
function toOne(message) {
  if (!message || typeof message !== 'object') return null
  switch (message.role) {
    case 'system': {
      const text = clean(partsText(message.content))
      return text ? { role: 'system', content: text } : null
    }
    case 'user': {
      const text = clean(partsText(message.content))
      // 空内容会被部分上游拒掉，给一个空格占位
      return { role: 'user', content: text || ' ' }
    }
    case 'assistant': {
      const content = clean(partsText(message.content))
      const reasoning = reasoningText(message.content)
      const toolCalls = toolCallsOf(message.content)
      const out = { role: 'assistant', content: content || null }
      if (reasoning) out.reasoning_content = reasoning
      if (toolCalls.length > 0) out.tool_calls = toolCalls
      return out
    }
    case 'tool':
    case 'tool-result': {
      const text = clean(partsText(message.content))
      const id = message.toolCallId ?? message.tool_call_id ?? ''
      return {
        role: 'tool',
        tool_call_id: id,
        content: text || (message.isError ? 'tool failed' : ''),
      }
    }
    default:
      return null
  }
}

/**
 * @param {{messages?: any[], system?: string}} options
 * @returns {any[]}
 */
export function toChatMessages(options) {
  /** @type {any[]} */
  const out = []
  const system = typeof options?.system === 'string' ? options.system.trim() : ''
  if (system) out.push({ role: 'system', content: system })
  for (const message of options?.messages ?? []) {
    const converted = toOne(message)
    if (converted) out.push(converted)
  }
  return out
}

/**
 * DSH ToolSchema 数组 → OpenAI tools 数组。没有工具时返回 undefined（不发空数组）。
 * @param {any[]} [tools]
 */
export function toChatTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined
  const out = []
  for (const tool of tools) {
    if (!tool || typeof tool.name !== 'string' || !tool.name) continue
    out.push({
      type: 'function',
      function: {
        name: tool.name,
        description: typeof tool.description === 'string' ? tool.description : '',
        parameters: tool.parameters ?? { type: 'object', properties: {}, additionalProperties: true },
      },
    })
  }
  return out.length > 0 ? out : undefined
}
