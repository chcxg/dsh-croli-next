/**
 * 工具调用探测：给上游 tools，看它是回标准 tool_calls，还是把 DSML 标记当正文吐出来。
 *
 * 用法：node scripts/probe-tools.mjs [model...]
 */

import { loadDeviceKey } from '../src/credentials/device-key.mjs'
import { readOfficialAuth } from '../src/credentials/clerk.mjs'
import { exchangeGatewayKey } from '../src/credentials/gateway.mjs'
import { openChatStream } from '../src/upstream/chat.mjs'

const auth = readOfficialAuth()
const key = await loadDeviceKey()
const gateway = await exchangeGatewayKey({ accessToken: auth.accessToken })
const creds = { key: gateway.key, baseUrl: gateway.endpoint, deviceId: key.deviceId, privateKey: key.privateKey }

const TOOLS = [{
  type: 'function',
  function: {
    name: 'get_weather',
    description: '查询指定城市当前天气',
    parameters: {
      type: 'object',
      properties: { city: { type: 'string', description: '城市名' } },
      required: ['city'],
    },
  },
}]

const modelsArg = process.argv.slice(2)
const models = modelsArg.length ? modelsArg : ['DeepSeek-V4.1-Flash', 'gpt-5.6-luna', 'claude-opus-5.5']

for (const model of models) {
  console.log(`\n===== ${model} =====`)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 120_000)
  try {
    const events = await openChatStream({
      model,
      messages: [{ role: 'user', content: '查一下北京现在天气，只调工具不要解释。' }],
      tools: TOOLS,
      ...creds,
      maxTokens: 300,
      signal: controller.signal,
    })
    const kinds = new Map()
    let text = ''
    for await (const event of events) {
      kinds.set(event.type, (kinds.get(event.type) ?? 0) + 1)
      if (event.type === 'text') text += event.text
      if (event.type === 'tool_call_start') console.log('TOOL_START', JSON.stringify(event))
      if (event.type === 'tool_call_delta') console.log('TOOL_DELTA', JSON.stringify(event).slice(0, 200))
      if (event.type === 'finish') console.log('FINISH', JSON.stringify(event.reason))
    }
    console.log('EVENTS', [...kinds.entries()].map(([k, n]) => `${k}:${n}`).join(' '))
    console.log('TEXT >>>')
    console.log(text.slice(0, 1200))
    console.log('<<< TEXT END')
  } catch (error) {
    console.log('ERROR', `${error?.code ?? error?.name}: ${String(error?.message ?? error).slice(0, 200)}`)
  } finally {
    clearTimeout(timer)
  }
}
