/**
 * 抓流式原始 delta：把 delta.content 的每个分片按 JSON 打出来，定位 DSML 标记的完整形态。
 * 用法：node scripts/probe-dsml-stream.mjs [model]
 */

import { loadDeviceKey } from '../src/credentials/device-key.mjs'
import { readOfficialAuth } from '../src/credentials/clerk.mjs'
import { exchangeGatewayKey } from '../src/credentials/gateway.mjs'
import { httpStream } from '../src/protocol/http.mjs'
import { readSseData, isDone } from '../src/upstream/sse.mjs'
import { signRequest } from '../src/protocol/sign.mjs'
import { OFFICIAL_UA } from '../src/core/constants.mjs'

const auth = readOfficialAuth()
const key = await loadDeviceKey()
const gateway = await exchangeGatewayKey({ accessToken: auth.accessToken })
const creds = { key: gateway.key, baseUrl: gateway.endpoint, deviceId: key.deviceId, privateKey: key.privateKey }

const model = process.argv[2] ?? 'DeepSeek-V4.1-Flash'
const url = `${creds.baseUrl.replace(/\/+$/, '')}/chat/completions`
const bodyText = JSON.stringify({
  model,
  messages: [{ role: 'user', content: '查一下北京现在天气，只调工具不要解释。' }],
  tools: [{
    type: 'function',
    function: {
      name: 'get_weather',
      description: '查询指定城市当前天气',
      parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
    },
  }],
  tool_choice: 'auto',
  max_tokens: 300,
  stream: true,
  stream_options: { include_usage: true },
})
const signature = signRequest({ method: 'POST', url, body: bodyText, ...creds })
const response = await httpStream({
  url,
  method: 'POST',
  body: bodyText,
  headers: { 'content-type': 'application/json', accept: 'text/event-stream', authorization: `Bearer ${creds.key}`, 'user-agent': OFFICIAL_UA, ...signature },
  idleMs: 120_000,
  totalMs: 180_000,
})
console.log('HTTP', response.status)
if (response.status !== 200) {
  let err = ''
  for await (const chunk of response.stream) err += chunk.toString()
  console.log(err.slice(0, 500))
  process.exit(0)
}

let n = 0
for await (const data of readSseData(response.stream)) {
  if (isDone(data)) break
  let json = null
  try { json = JSON.parse(data) } catch { continue }
  const delta = json?.choices?.[0]?.delta
  if (!delta) { console.log('RAW', String(data).slice(0, 300)); continue }
  n += 1
  const keys = Object.keys(delta)
  console.log(`#${n}`, JSON.stringify(keys))
  console.log('  content:', JSON.stringify(delta.content ?? null))
  if (delta.tool_calls) console.log('  tool_calls:', JSON.stringify(delta.tool_calls))
  if (delta.reasoning_content) console.log('  reasoning:', JSON.stringify('' + delta.reasoning_content).slice(0, 200))
}
