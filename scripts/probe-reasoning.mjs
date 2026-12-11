/**
 * 思考能力探测：用需要推理的问题，对比「不带 reasoning_effort / high」的
 * 事件流差异（有没有 reasoning 事件、usage 有没有涨）。
 *
 * 用法：node scripts/probe-reasoning.mjs [model]
 */

import { loadDeviceKey } from '../src/credentials/device-key.mjs'
import { readOfficialAuth } from '../src/credentials/clerk.mjs'
import { exchangeGatewayKey } from '../src/credentials/gateway.mjs'
import { openChatStream } from '../src/upstream/chat.mjs'

const auth = readOfficialAuth()
const key = await loadDeviceKey()
const gateway = await exchangeGatewayKey({ accessToken: auth.accessToken })
const creds = { key: gateway.key, baseUrl: gateway.endpoint, deviceId: key.deviceId, privateKey: key.privateKey }

const PROMPT = '一个农夫有 17 只羊，除了 9 只以外全跑了，又生了 4 只，现在有多少只？只回答数字。'

async function run(model, effort) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 120_000)
  const t0 = Date.now()
  try {
    const events = await openChatStream({
      model,
      messages: [{ role: 'user', content: PROMPT }],
      ...creds,
      maxTokens: 400,
      ...(effort ? { reasoningEffort: effort } : {}),
      signal: controller.signal,
    })
    const kinds = new Map()
    let text = ''
    let reasoning = ''
    let usage = null
    let finish = null
    for await (const event of events) {
      kinds.set(event.type, (kinds.get(event.type) ?? 0) + 1)
      if (event.type === 'text') text += event.text
      if (event.type === 'reasoning') reasoning += event.text
      if (event.type === 'usage') usage = event.usage
      if (event.type === 'finish') finish = event.reason
    }
    return {
      ok: true,
      ms: Date.now() - t0,
      effort: effort ?? '(none)',
      text: text.trim().slice(0, 30),
      reasoningLen: reasoning.length,
      usage: usage && `${usage.promptTokens}+${usage.completionTokens}`,
      finish,
      kinds: [...kinds.entries()].map(([k, n]) => `${k}:${n}`).join(' '),
    }
  } catch (error) {
    return { ok: false, effort: effort ?? '(none)', error: `${error?.code ?? error?.name}: ${String(error?.message ?? error).slice(0, 120)}` }
  } finally {
    clearTimeout(timer)
  }
}

const models = process.argv.slice(2)
if (!models.length) models.push('DeepSeek-V4.1-Flash', 'claude-opus-5.5')

for (const model of models) {
  for (const effort of [undefined, 'low', 'high']) {
    console.log(JSON.stringify({ model, ...(await run(model, effort)) }))
  }
}
