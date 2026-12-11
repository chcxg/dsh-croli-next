/**
 * 思考档位探针：对指定模型分别「不传 / 传 high」发一条极短请求，
 * 打印 body 里是否带 reasoning_effort、正文长度、思考事件数、finish、token 用量。
 *
 * 目的：验证「非 claude 系透传 reasoning_effort 无害」，以及 claude 系传了反而关思考
 * （adapter 里的 forwardsReasoningEffort 就是按这个结论写的）。
 *
 * 用法：node scripts/probe-effort.mjs [模型...]   默认 gpt-5.6-luna DeepSeek-V4.1-Flash claude-opus-5.5
 * 会消耗少量积分（max_tokens=32）。
 */
import { loadDeviceKey } from '../src/credentials/device-key.mjs'
import { readOfficialAuth } from '../src/credentials/clerk.mjs'
import { exchangeGatewayKey } from '../src/credentials/gateway.mjs'
import { openChatStream } from '../src/upstream/chat.mjs'

const DEFAULT_MODELS = ['gpt-5.6-luna', 'DeepSeek-V4.1-Flash', 'claude-opus-5.5']
const EFFORTS = [undefined, 'high']

async function run(model, effort, env) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 90_000)
  let text = ''
  let reasoning = 0
  let finish = ''
  let usage = null
  let sawTruncated = false
  try {
    const events = await openChatStream({
      model,
      messages: [{ role: 'user', content: '一句话说：你好' }],
      key: env.gateway.key,
      baseUrl: env.gateway.endpoint,
      deviceId: env.key.deviceId,
      privateKey: env.key.privateKey,
      maxTokens: 32,
      reasoningEffort: effort,
      signal: controller.signal,
    })
    for await (const event of events) {
      if (event.type === 'text') text += event.text
      else if (event.type === 'reasoning') reasoning += 1
      else if (event.type === 'usage') usage = event.usage
      else if (event.type === 'finish') finish = event.reason
      else if (event.type === 'truncated') sawTruncated = true
    }
  } finally {
    clearTimeout(timer)
  }
  return { text, reasoning, finish, usage, sawTruncated }
}

const auth = readOfficialAuth()
if (!auth) throw new Error('没有 auth.json')
const key = await loadDeviceKey()
const gateway = await exchangeGatewayKey({ accessToken: auth.accessToken })
const env = { key, gateway }

const models = process.argv.slice(2)
const targets = models.length ? models : DEFAULT_MODELS
console.log('模型'.padEnd(22), '档位'.padEnd(6), '正文长度', '思考事件', 'finish', 'tokens')
for (const model of targets) {
  for (const effort of EFFORTS) {
    try {
      const result = await run(model, effort, env)
      console.log(
        model.padEnd(22),
        (effort ?? '默认').padEnd(6),
        String(result.text.length).padEnd(8),
        String(result.reasoning).padEnd(8),
        (result.finish || '?').padEnd(6),
        result.usage ? `${result.usage.inputTokens}/${result.usage.outputTokens}` : '—',
      )
    } catch (error) {
      console.log(model.padEnd(22), (effort ?? '默认').padEnd(6), '失败:', error?.code ?? '', error?.message ?? error)
    }
  }
}
