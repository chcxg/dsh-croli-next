/**
 * 两步工具回合的端到端探针：先让模型发起一次工具调用，再把工具结果按 DSH 的形状回填，
 * 观察第二次流式响应是否正常走到 finish。用于复现「一到工具调用就卡住然后结束」。
 *
 * 走的是真实请求路径（签名 + 流式），与 adapter 同源：toChatMessages → openChatStream。
 * 用法：node scripts/probe-tool-loop.mjs [model]
 */
import { loadDeviceKey } from '../src/credentials/device-key.mjs'
import { readOfficialAuth } from '../src/credentials/clerk.mjs'
import { exchangeGatewayKey } from '../src/credentials/gateway.mjs'
import { openChatStream } from '../src/upstream/chat.mjs'
import { toChatMessages } from '../src/dsh/messages.mjs'

const model = process.argv[2] ?? 'gpt-5.6-luna'

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'get_weather',
      description: '查询某城市当前天气',
      parameters: {
        type: 'object',
        properties: { city: { type: 'string', description: '城市名' } },
        required: ['city'],
      },
    },
  },
]

const auth = readOfficialAuth()
if (!auth) throw new Error('没有 auth.json')
const key = await loadDeviceKey()
const gateway = await exchangeGatewayKey({ accessToken: auth.accessToken })
const base = { key: gateway.key, baseUrl: gateway.endpoint, deviceId: key.deviceId, privateKey: key.privateKey }

async function collect(messages, label) {
  const started = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 90_000)
  const events = await openChatStream({ ...base, model, messages, tools: TOOLS, maxTokens: 400, signal: controller.signal })

  const list = []
  let text = ''
  let finish
  let usage
  const calls = []
  let aborted = false
  try {
    for await (const event of events) {
      list.push({ at: Date.now() - started, ...event })
      if (event.type === 'text') text += event.text
      else if (event.type === 'tool_call_start') calls.push({ id: event.id, name: event.name, args: '' })
      else if (event.type === 'tool_call_delta') {
        const call = calls.find((item) => item.id === event.id)
        if (call) call.args += event.arguments
      } else if (event.type === 'finish') finish = event.reason
      else if (event.type === 'usage') usage = event.usage
    }
  } catch (error) {
    aborted = true
    console.log(`[${label}] 抛错:`, error?.name, error?.message)
  } finally {
    clearTimeout(timer)
  }

  console.log(`\n===== ${label} (${model}) =====`)
  for (const event of list) {
    const { at, ...rest } = event
    console.log(`+${String(at).padStart(6)}ms`, JSON.stringify(rest).slice(0, 300))
  }
  console.log(`SUMMARY label=${label} finish=${JSON.stringify(finish)} usage=${JSON.stringify(usage)} total=${Date.now() - started}ms`)
  return { text, calls, finish, list, aborted }
}

const PROMPT = '用 get_weather 工具查一下北京天气；如果结果里已经有天气，就用一句话告诉我，不要别的解释。'

const first = await collect([{ role: 'user', content: [{ type: 'text', text: PROMPT }] }], 'step1')
if (first.calls.length === 0) {
  console.log('!! 第一步没有工具调用，无法继续回填测试')
  process.exit(0)
}

const call = first.calls[0]
const assistantContent = []
if (first.text) assistantContent.push({ type: 'text', text: first.text })
assistantContent.push({ type: 'tool-call', id: call.id, name: call.name, arguments: call.args || '{}' })

const second = await collect(
  [
    { role: 'user', content: [{ type: 'text', text: PROMPT }] },
    { role: 'assistant', content: assistantContent },
    { role: 'tool', toolCallId: call.id, content: [{ type: 'text', text: '{"city":"北京","tempC":3,"text":"晴"}' }] },
  ],
  'step2',
)
console.log('\nstep2 TEXT >>>', second.text, '<<<')
