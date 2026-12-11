/**
 * 原始流探针：不做任何过滤，逐条打印 DeepSeek 的 delta（正文 / 工具调用 / finish）。
 * 目的：看清 `<｜DSML｜…` 特殊 token 到底以什么形态出现、真正的参数有没有到。
 *
 * 用法：node scripts/probe-dsml-raw.mjs [模型] [提示词]
 */

import { loadDeviceKey } from '../src/credentials/device-key.mjs'
import { readOfficialAuth } from '../src/credentials/clerk.mjs'
import { exchangeGatewayKey } from '../src/credentials/gateway.mjs'
import { readSseData } from '../src/upstream/sse.mjs'
import { signRequest } from '../src/protocol/sign.mjs'
import { httpStream } from '../src/protocol/http.mjs'
import { BASE_URL, OFFICIAL_UA } from '../src/core/constants.mjs'

const model = process.argv[2] ?? 'DeepSeek-V4.1-Flash'
const prompt = process.argv[3] ?? '用 pwsh 工具查看当前目录下前 3 个文件，只调用一次工具。'

const auth = readOfficialAuth()
const device = await loadDeviceKey()
const relay = await exchangeGatewayKey({ accessToken: auth.accessToken })
const base = relay.baseUrl ?? BASE_URL

const body = JSON.stringify({
  model,
  messages: [{ role: 'user', content: prompt }],
  stream: true,
  stream_options: { include_usage: true },
  max_tokens: 800,
  tools: [
    {
      type: 'function',
      function: {
        name: 'pwsh',
        description: '执行 PowerShell 命令',
        parameters: {
          type: 'object',
          properties: { command: { type: 'string' } },
          required: ['command'],
        },
      },
    },
  ],
  tool_choice: 'auto',
})
const url = `${base}/chat/completions`
const signature = signRequest({
  method: 'POST',
  url,
  body,
  key: relay.key,
  deviceId: device.deviceId,
  privateKey: device.privateKey,
})
const response = await httpStream({
  url,
  body,
  idleMs: 120_000,
  totalMs: 300_000,
  headers: {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    authorization: `Bearer ${relay.key}`,
    'user-agent': OFFICIAL_UA,
    ...signature,
  },
})
console.log('status', response.status)
let n = 0
for await (const data of readSseData(response.stream)) {
  if (data === '[DONE]') {
    console.log('[[DONE]]')
    break
  }
  n += 1
  let payload
  try {
    payload = JSON.parse(data)
  } catch {
    console.log(`#${n} RAW`, JSON.stringify(data))
    continue
  }
  const choice = payload.choices?.[0]
  if (payload.usage) console.log(`#${n} USAGE`, JSON.stringify(payload.usage))
  if (!choice) continue
  const d = choice.delta ?? {}
  console.log(
    `#${n}`,
    'content=' + JSON.stringify(d.content ?? null),
    'reasoning=' + JSON.stringify((d.reasoning_content ?? d.reasoning ?? null) && String(d.reasoning_content ?? d.reasoning).slice(0, 40)),
    'tool_calls=' + JSON.stringify(d.tool_calls ?? null),
    'finish=' + JSON.stringify(choice.finish_reason ?? null),
  )
}
response.abort()
