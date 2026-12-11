/**
 * 速度探针：逐个模型测「首字延迟」和「输出吞吐（tok/s）」。
 * 会消耗少量积分（每个模型 max_tokens 上限 400）。
 * 用法：node scripts/probe-speed.mjs [模型1 模型2 ...]
 */

import { loadDeviceKey } from '../src/credentials/device-key.mjs'
import { readOfficialAuth } from '../src/credentials/clerk.mjs'
import { exchangeGatewayKey } from '../src/credentials/gateway.mjs'
import { listModels } from '../src/upstream/models.mjs'
import { openChatStream } from '../src/upstream/chat.mjs'

const PROMPT = '用英文列出 1 到 30 的数字，逗号分隔，不要任何解释。'

async function measure(model, gateway, key) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 180_000)
  const started = Date.now()
  let firstDelta = 0
  let text = ''
  let think = 0
  let usage = null
  let finish = ''
  /** @type {number[]} 每个文本/思考增量到达的时间戳 */
  const stamps = []
  try {
    const events = await openChatStream({
      model,
      messages: [{ role: 'user', content: PROMPT }],
      key: gateway.key,
      baseUrl: gateway.endpoint,
      deviceId: key.deviceId,
      privateKey: key.privateKey,
      maxTokens: 400,
      signal: controller.signal,
    })
    for await (const event of events) {
      if (event.type === 'text') {
        if (!firstDelta) firstDelta = Date.now()
        stamps.push(Date.now() - started)
        text += event.text
      } else if (event.type === 'reasoning') {
        if (!firstDelta) firstDelta = Date.now()
        stamps.push(Date.now() - started)
        think += event.text.length
      } else if (event.type === 'usage') {
        usage = event.usage
      } else if (event.type === 'finish') {
        finish = event.reason
      }
    }
  } finally {
    clearTimeout(timer)
  }
  const ended = Date.now()
  const completion = Number(usage?.completionTokens ?? usage?.completion_tokens ?? 0)
  const decodeMs = Math.max(1, ended - (firstDelta || started))
  const gaps = stamps.slice(1).map((t, i) => t - stamps[i]).sort((a, b) => a - b)
  const gap = (q) => (gaps.length ? gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * q))] : null)
  const burst = gaps.filter((g) => g < 5).length
  const chars = text.length + think
  return {
    model,
    ttftMs: firstDelta ? firstDelta - started : null,
    totalMs: ended - started,
    chunks: stamps.length,
    gapMedMs: gap(0.5),
    gapP95Ms: gap(0.95),
    gapMaxMs: gaps.length ? gaps[gaps.length - 1] : null,
    burstPct: gaps.length ? Math.round((burst / gaps.length) * 100) : null,
    chars,
    completion,
    tokPerSec: completion > 0 ? Number((completion / (decodeMs / 1000)).toFixed(1)) : null,
    charPerSec: chars > 0 ? Number((chars / (decodeMs / 1000)).toFixed(1)) : null,
    finish,
  }
}

async function main() {
  const auth = readOfficialAuth()
  if (!auth) throw new Error('没有 auth.json')
  const key = await loadDeviceKey()
  const gateway = await exchangeGatewayKey({ accessToken: auth.accessToken })
  const catalog = await listModels({
    key: gateway.key,
    baseUrl: gateway.endpoint,
    deviceId: key.deviceId,
    privateKey: key.privateKey,
  })
  const all = [...catalog.keys()].filter((id) => !/seedream/i.test(id))
  const wanted = process.argv.slice(2)
  const models = wanted.length ? wanted : all
  console.log('测速模型:', models.join(', '))
  const rows = []
  for (const model of models) {
    process.stdout.write(`- ${model} … `)
    try {
      const row = await measure(model, gateway, key)
      rows.push(row)
      console.log(
        `TTFT ${row.ttftMs}ms | ${row.completion} tok / ${row.chars} 字 | ${row.tokPerSec} tok/s | 块 ${row.chunks} 间隔中位 ${row.gapMedMs}ms p95 ${row.gapP95Ms}ms max ${row.gapMaxMs}ms | 突发 ${row.burstPct}% | finish ${row.finish}`,
      )
    } catch (error) {
      console.log(`失败: ${error?.code ?? ''} ${error?.message ?? error}`)
      rows.push({ model, error: String(error?.message ?? error) })
    }
  }
  console.log('\n汇总:', JSON.stringify(rows, null, 2))
}

main().catch((error) => {
  console.error('探针失败:', error?.code ?? '', error?.message ?? error)
  process.exitCode = 1
})
