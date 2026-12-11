/**
 * 对比探针：绕开插件自己的 http 层，直接用 Node 原生 fetch 数「原始字节块到达时间」，
 * 判断慢是上游节流还是我们读取代码的问题。
 * 用法：node scripts/probe-raw-speed.mjs [model]
 */

import { loadDeviceKey } from '../src/credentials/device-key.mjs'
import { readOfficialAuth } from '../src/credentials/clerk.mjs'
import { exchangeGatewayKey } from '../src/credentials/gateway.mjs'
import { listModels } from '../src/upstream/models.mjs'
import { signRequest } from '../src/protocol/sign.mjs'
import { OFFICIAL_UA } from '../src/core/constants.mjs'

const PROMPT = '用英文列出 1 到 30 的数字，逗号分隔，不要任何解释。'

async function main() {
  const auth = readOfficialAuth()
  const key = await loadDeviceKey()
  const gateway = await exchangeGatewayKey({ accessToken: auth.accessToken })
  const catalog = await listModels({
    key: gateway.key,
    baseUrl: gateway.endpoint,
    deviceId: key.deviceId,
    privateKey: key.privateKey,
  })
  const ids = [...catalog.keys()].filter((id) => !/seedream/i.test(id))
  const model = process.argv[2] || 'DeepSeek-V4.1-Flash'

  const url = `${gateway.endpoint.replace(/\/+$/, '')}/chat/completions`
  const body = JSON.stringify({
    model,
    messages: [{ role: 'user', content: PROMPT }],
    max_tokens: 400,
    stream: true,
  })
  const signature = signRequest({
    method: 'POST',
    url,
    body,
    key: gateway.key,
    deviceId: key.deviceId,
    privateKey: key.privateKey,
  })

  const started = Date.now()
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      authorization: `Bearer ${gateway.key}`,
      'user-agent': OFFICIAL_UA,
      ...signature,
    },
    body,
  })
  console.log('状态:', response.status, '可用模型:', ids.join(', '))
  console.log('响应头:', JSON.stringify(Object.fromEntries(response.headers)))

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  let deltas = 0
  let buffer = ''
  const stamps = []
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    bytes += value.byteLength
    stamps.push(Date.now() - started)
    buffer += decoder.decode(value, { stream: true })
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      if (line.startsWith('data:') && !line.includes('[DONE]')) {
        try {
          const json = JSON.parse(line.slice(5))
          if (json.choices?.[0]?.delta?.content) deltas++
        } catch {}
      }
    }
  }
  const ended = Date.now() - started
  const gaps = stamps.slice(1).map((t, i) => t - stamps[i]).sort((a, b) => a - b)
  const q = (p) => (gaps.length ? gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * p))] : null)
  console.log('\n原始字节块:', stamps.length, ' 总字节:', bytes, ' 含内容的 delta:', deltas)
  console.log('块到达时间(ms):', stamps.join(', '))
  console.log('间隔 中位/ p95 / 最大:', q(0.5), '/', q(0.95), '/', gaps[gaps.length - 1])
  console.log('总耗时:', ended, 'ms')
}

main().catch((error) => {
  console.error('探针失败:', error?.code ?? '', error?.message ?? error)
  process.exitCode = 1
})
