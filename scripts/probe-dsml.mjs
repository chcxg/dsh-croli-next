/**
 * 抓 DSML 原文：非流式请求，把 message.content 原样打出来，看标记的完整格式。
 * 用法：node scripts/probe-dsml.mjs [model]
 */

import { loadDeviceKey } from '../src/credentials/device-key.mjs'
import { readOfficialAuth } from '../src/credentials/clerk.mjs'
import { exchangeGatewayKey } from '../src/credentials/gateway.mjs'
import { httpJson } from '../src/protocol/http.mjs'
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
  stream: false,
})
const signature = signRequest({ method: 'POST', url, body: bodyText, ...creds })
const response = await httpJson({
  method: 'POST',
  url,
  body: bodyText,
  headers: { accept: 'application/json', authorization: `Bearer ${creds.key}`, 'user-agent': OFFICIAL_UA, ...signature },
  timeoutMs: 120_000,
})
console.log('HTTP', response.status)
console.log(JSON.stringify(response.json, null, 2).slice(0, 4000))
