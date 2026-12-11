/**
 * 探测：5 个模型的真实可用性 + 上游是否支持思考程度。
 *
 *  - 原始 /models 里到底有什么字段（类型 / 能力 / 上下文字段）
 *  - 每个模型发一条最小 chat：能出正文 / 只出 reasoning / 直接报错
 *  - 对能 chat 的模型试 reasoning_effort：上游认不认、有没有 reasoning 事件
 *
 * 会消耗极少积分（每个模型 max_tokens=16，单条约 1 积分以内）。
 * 用法：node scripts/probe-models.mjs
 */

import { loadDeviceKey } from '../src/credentials/device-key.mjs'
import { readOfficialAuth } from '../src/credentials/clerk.mjs'
import { exchangeGatewayKey } from '../src/credentials/gateway.mjs'
import { listModels } from '../src/upstream/models.mjs'
import { openChatStream } from '../src/upstream/chat.mjs'
import { httpJson } from '../src/protocol/http.mjs'
import { signRequest } from '../src/protocol/sign.mjs'
import { OFFICIAL_UA } from '../src/core/constants.mjs'

const auth = readOfficialAuth()
if (!auth) throw new Error('没有 auth.json，先登录')
const key = await loadDeviceKey()
const gateway = await exchangeGatewayKey({ accessToken: auth.accessToken })
const creds = { key: gateway.key, baseUrl: gateway.endpoint, deviceId: key.deviceId, privateKey: key.privateKey }

// ---- 1. 原始目录 ----
const url = `${creds.baseUrl.replace(/\/+$/, '')}/models`
const signature = signRequest({ method: 'GET', url, body: null, ...creds })
const rawResponse = await httpJson({
  method: 'GET',
  url,
  headers: { accept: 'application/json', authorization: `Bearer ${creds.key}`, 'user-agent': OFFICIAL_UA, ...signature },
  timeoutMs: 30_000,
})
console.log('== /models 原始字段 ==')
console.log(JSON.stringify(rawResponse.json?.data ?? rawResponse.text, null, 2).slice(0, 2600))

const byId = await listModels(creds)
const ids = [...byId.keys()]

// ---- 2. 每个模型最小 chat ----
async function probe(model, reasoningEffort) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 60_000)
  const t0 = Date.now()
  try {
    const events = await openChatStream({
      model,
      messages: [{ role: 'user', content: '只回答两个字：收到' }],
      ...creds,
      maxTokens: 16,
      reasoningEffort,
      signal: controller.signal,
    })
    const collected = []
    for await (const event of events) collected.push(event)
    const text = collected.filter((e) => e.type === 'text').map((e) => e.text).join('')
    const reasoning = collected.filter((e) => e.type === 'reasoning').map((e) => e.text).join('')
    const finish = collected.find((e) => e.type === 'finish')
    const usage = collected.find((e) => e.type === 'usage')
    return {
      ok: true,
      ms: Date.now() - t0,
      text: text.slice(0, 40),
      textLen: text.length,
      reasoningLen: reasoning.length,
      finish: finish?.reason,
      usage: usage ? `${usage.usage.promptTokens}+${usage.usage.completionTokens}` : null,
    }
  } catch (error) {
    return { ok: false, ms: Date.now() - t0, error: `${error?.name ?? 'Error'} ${error?.code ?? ''}: ${String(error?.message ?? error).slice(0, 140)}` }
  } finally {
    clearTimeout(timer)
  }
}

console.log('\n== 每个模型最小 chat ==')
const results = []
for (const id of ids) {
  const r = await probe(id)
  results.push({ id, ...r })
  console.log(JSON.stringify({ id, ...r }))
}

// ---- 3. reasoning_effort ----
const chatable = results.filter((r) => r.ok && r.textLen > 0)
console.log('\n== reasoning_effort 探测 ==')
for (const model of chatable.slice(0, 2)) {
  for (const effort of ['low', 'high']) {
    const r = await probe(model.id, effort)
    console.log(JSON.stringify({ model: model.id, effort, ...r }))
  }
}

console.log('\n== 结论 ==')
for (const r of results) {
  const verdict = !r.ok ? '不可用' : r.textLen > 0 ? '可用（有正文）' : '可用但无正文（疑似非聊天模型）'
  console.log(`${r.id.padEnd(30)} ${verdict}${r.ok ? '' : ` :: ${r.error}`}`)
}
