/**
 * 能力矩阵实测：对「活目录里的每个模型」各发一次纯文本请求 + 一次工具调用请求，
 * 再对「参考仓库有、上游目录没有」的模型各发一次，记录它到底怎么失败。
 *
 * 这回答的是「这些模型到底测过没有」。走真实签名链路，不经过 DSH 宿主。
 * 用法：node scripts/probe-matrix.mjs
 */
import { loadDeviceKey } from '../src/credentials/device-key.mjs'
import { readOfficialAuth } from '../src/credentials/clerk.mjs'
import { exchangeGatewayKey } from '../src/credentials/gateway.mjs'
import { openChatStream } from '../src/upstream/chat.mjs'

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'get_time',
      description: '查询某个时区当前时间',
      parameters: {
        type: 'object',
        properties: { tz: { type: 'string', description: 'IANA 时区，如 Asia/Shanghai' } },
        required: ['tz'],
      },
    },
  },
]

const auth = readOfficialAuth()
if (!auth) throw new Error('没有 auth.json，先登录官方客户端')
const device = await loadDeviceKey()
const gateway = await exchangeGatewayKey({ accessToken: auth.accessToken })
const base = { key: gateway.key, baseUrl: gateway.endpoint, deviceId: device.deviceId, privateKey: device.privateKey }

/** @param {string} model @param {{messages: any[], tools?: any[], maxTokens: number}} request */
async function run(model, request) {
  const started = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 120_000)
  let text = ''
  let finish
  let error = null
  /** @type {{index: number, name: string, args: string}[]} */
  const calls = []
  try {
    const events = await openChatStream({ ...base, model, signal: controller.signal, ...request })
    for await (const event of events) {
      if (event.type === 'text') text += event.text
      else if (event.type === 'tool_call_start') calls.push({ index: event.index, name: event.name, args: '' })
      else if (event.type === 'tool_call_delta') {
        const call = calls.findLast((item) => item.index === event.index)
        if (call) call.args += event.arguments
      } else if (event.type === 'finish') finish = event.reason
    }
  } catch (caught) {
    error = `${caught?.status ?? ''} ${caught?.code ?? caught?.name ?? ''} ${caught?.message ?? caught}`.trim()
  } finally {
    clearTimeout(timer)
  }
  return { text: text.trim(), calls, finish, error, ms: Date.now() - started }
}

/** @param {{args: string}[]} calls */
function argsValid(calls) {
  return (
    calls.length > 0 &&
    calls.every((call) => {
      try {
        JSON.parse(call.args || 'null')
        return (call.args || '').length > 2
      } catch {
        return false
      }
    })
  )
}

const LIVE = ['gpt-5.6-luna', 'gpt-6.1-sol', 'claude-opus-5.5', 'DeepSeek-V4.1-Flash']
const SPEC_ONLY = ['gpt-6-luna', 'gpt-5.6-sol', 'claude-sonnet-5', 'grok-4.6', 'gemini-4-argon']

console.log('== 活目录模型：文本 + 工具 ==')
for (const model of LIVE) {
  const text = await run(model, {
    messages: [{ role: 'user', content: [{ type: 'text', text: '只回复两个字：收到' }] }],
    maxTokens: 32,
  })
  const tool = await run(model, {
    messages: [
      { role: 'user', content: [{ type: 'text', text: '用 get_time 查 Asia/Shanghai 现在几点，只调用工具，不要解释。' }] },
    ],
    tools: TOOLS,
    maxTokens: 400,
  })
  console.log(
    JSON.stringify({
      model,
      text: text.error
        ? `ERR ${text.error}`
        : `${JSON.stringify(text.text).slice(0, 40)} finish=${JSON.stringify(text.finish)} ${text.ms}ms`,
      tool: tool.error
        ? `ERR ${tool.error}`
        : `${tool.calls.map((call) => `${call.name}(${call.args})`).join(' | ') || '无工具调用'} argsValid=${argsValid(tool.calls)} finish=${JSON.stringify(tool.finish)} ${tool.ms}ms`,
    }),
  )
}

console.log('\n== 参考仓库有、上游目录没有的模型 ==')
for (const model of SPEC_ONLY) {
  const result = await run(model, {
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    maxTokens: 16,
  })
  console.log(JSON.stringify({ model, ok: !result.error && result.text.length > 0, error: result.error, ms: result.ms }))
}
