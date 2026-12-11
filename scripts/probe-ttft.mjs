/**
 * 首字延迟（TTFT）探针：喂一段长上下文，量「请求发出 → 第一个正文/思考事件」的耗时。
 * 用途：验证 DSH 侧空闲超时（http.mjs 默认 90s）在真实长上下文下会不会误杀。
 *
 * 用法：node scripts/probe-ttft.mjs [模型] [填充行数]
 *   node scripts/probe-ttft.mjs DeepSeek-V4.1-Flash 2200
 */

import { loadDeviceKey } from '../src/credentials/device-key.mjs'
import { readOfficialAuth } from '../src/credentials/clerk.mjs'
import { exchangeGatewayKey } from '../src/credentials/gateway.mjs'
import { openChatStream } from '../src/upstream/chat.mjs'

const model = process.argv[2] ?? 'DeepSeek-V4.1-Flash'
const lines = Number(process.argv[3] ?? 2200)

const auth = readOfficialAuth()
const device = await loadDeviceKey()
if (!auth || !device) {
  console.error('缺登录态或缺设备密钥，先跑 scripts/probe-live.mjs')
  process.exit(1)
}
const relay = await exchangeGatewayKey({ accessToken: auth.accessToken })
console.log('key', relay.key.slice(0, 8), relay.baseUrl)

const filler = Array.from(
  { length: lines },
  (_, i) => `第 ${i} 行：这是一个用于测试首字延迟的长上下文填充行，内容无意义。`,
).join('\n')
const messages = [
  { role: 'system', content: '你是助手。' },
  { role: 'user', content: `这是一份日志：\n${filler}` },
  { role: 'assistant', content: '收到，我看完了。' },
  { role: 'user', content: '日志里“第 1234 行”讲了什么？只回一句话。' },
]
console.log('model', model, 'chars', JSON.stringify(messages).length)

const t0 = Date.now()
let firstAt = 0
const events = await openChatStream({
  model,
  messages,
  key: relay.key,
  baseUrl: relay.baseUrl,
  deviceId: device.deviceId,
  privateKey: device.privateKey,
  maxTokens: 200,
})
for await (const e of events) {
  if (!firstAt && (e.type === 'text' || e.type === 'reasoning' || e.type === 'tool_call_start')) {
    firstAt = Date.now()
  }
  if (e.type === 'text' || e.type === 'finish' || e.type === 'usage') {
    const detail = e.type === 'finish' ? e.reason : e.type === 'usage' ? e.usage : e.text.slice(0, 40)
    console.log(`+${((Date.now() - t0) / 1000).toFixed(1)}s`, e.type, JSON.stringify(detail))
  }
}
console.log(
  `首事件 +${((firstAt - t0) / 1000).toFixed(1)}s，总耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`,
)
