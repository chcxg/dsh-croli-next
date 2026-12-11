/**
 * DSML 残片过滤。
 *
 * DeepSeek 系模型在「工具调用」时会先吐一个特殊 token 的开头（如
 * `<｜DSML｜function_calls`）当正文，真正的调用随后以标准 `tool_calls` 到达。
 * 网关没有替我们滤掉这段垃圾，直接透传会把 `的吸收` 之类的东西显示在对话里。
 *
 * 策略：从正文里剥掉 `<｜DSML｜…>` 这种标记；没有闭合 `>` 的残片（上游实测
 * 就只发了开头）也一并丢掉。分片可能被切断，所以保留「可能是标记前缀」的尾巴，
 * 等下一片到了再判断。
 */

const MARKER = '<｜DSML｜'
/** 标记后没有 `>` 时，累积到这个长度就认定它是完整垃圾 token，直接丢弃。 */
const UNTERMINATED_LIMIT = 48

/**
 * @returns {{push: (text: string) => string, flush: () => string}}
 *   push 返回这一片里「可以安全输出」的部分；flush 在流结束时清空缓冲。
 */
export function createDsmlFilter() {
  let pending = ''
  let sawMarker = false

  return {
    push(text) {
      if (!text) return ''
      pending += text
      if (pending.includes(MARKER)) sawMarker = true

      let holdOverride = -1
      for (;;) {
        const start = pending.indexOf(MARKER)
        if (start === -1) break
        const end = pending.indexOf('>', start)
        if (end !== -1) {
          pending = pending.slice(0, start) + pending.slice(end + 1)
          continue
        }
        // 没有闭合：短则等下一片（先整段扣住），长则认定是垃圾 token 直接丢
        if (pending.length - start > UNTERMINATED_LIMIT) {
          pending = pending.slice(0, start)
        } else {
          holdOverride = start
        }
        break
      }

      // 尾巴可能是半个标记（例如 `<｜DS`），先扣着别发
      const holdFrom = holdOverride !== -1 ? holdOverride : markerPrefixStart(pending)
      const clean = pending.slice(0, holdFrom)
      pending = pending.slice(holdFrom)
      return clean
    },

    flush() {
      const rest = pending
      pending = ''
      // 完整标记开头或「明显是半个标记」的尾巴都丢，其余正常还回去
      const drop = rest.startsWith(MARKER) || (rest.length >= 4 && isMarkerPrefix(rest))
      if (rest.startsWith(MARKER)) sawMarker = true
      return drop ? '' : rest
    },

    /**
     * 流里是否出现过 DSML 标记。模型只在「准备发起工具调用」时吐这个 token，
     * 因此它出现却没有 tool_calls，几乎一定是上游把工具调用截断了。
     */
    sawMarker() {
      return sawMarker
    },
  }
}

/** pending 末尾能作为标记前缀的最长后缀起点；没有则返回长度。 */
function markerPrefixStart(text) {
  const max = Math.min(MARKER.length - 1, text.length)
  for (let len = max; len > 0; len -= 1) {
    if (text.endsWith(MARKER.slice(0, len))) return text.length - len
  }
  return text.length
}

/** @param {string} text */
function isMarkerPrefix(text) {
  return text.length > 0 && MARKER.startsWith(text)
}

/** 一步到位：把一段完整文本里的 DSML 残片剥掉（用于非流式场景）。 */
export function stripDsml(text) {
  const filter = createDsmlFilter()
  return filter.push(text) + filter.flush()
}
