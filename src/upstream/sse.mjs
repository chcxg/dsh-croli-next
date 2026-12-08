/**
 * SSE 解析：从字节流里切出 `data:` 帧。
 *
 * OpenAI 风格的上游：每条消息是若干 `field: value` 行，空行分隔，
 * `data: [DONE]` 表示流结束。多行 data 用 `\n` 拼。
 */

/**
 * @param {import('node:stream').Readable} stream
 * @returns {AsyncGenerator<string, void, void>} 每帧的 data 文本（不含 `data: ` 前缀）
 */
export async function* readSseData(stream) {
  let buffer = ''
  for await (const chunk of stream) {
    buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    // 统一换行，避免 \r\n 把行尾的空格带进 JSON
    buffer = buffer.replace(/\r\n/g, '\n')
    let index
    while ((index = buffer.indexOf('\n\n')) >= 0) {
      const rawEvent = buffer.slice(0, index)
      buffer = buffer.slice(index + 2)
      const data = extractData(rawEvent)
      if (data !== null) yield data
    }
  }
  const tail = extractData(buffer.replace(/\r\n/g, '\n').trim())
  if (tail !== null) yield tail
}

/**
 * @param {string} rawEvent 一个事件块（不含结尾空行）
 * @returns {string | null} data 文本；没有 data 字段时返回 null
 */
export function extractData(rawEvent) {
  if (!rawEvent) return null
  const lines = rawEvent.split('\n')
  const dataLines = []
  for (const line of lines) {
    if (!line || line.startsWith(':')) continue
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    if (field !== 'data') continue
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    dataLines.push(value)
  }
  if (dataLines.length === 0) return null
  return dataLines.join('\n')
}

/** @param {string} data */
export function isDone(data) {
  return data.trim() === '[DONE]'
}
