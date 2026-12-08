import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { generateKeyPairSync } from 'node:crypto'

import { createCroliAdapter, toLlmError, finishOf } from '../src/dsh/adapter.mjs'
import * as errors from '../src/core/errors.mjs'

const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })

const catalog = {
  async list() {
    return [{ id: 'grok-4.5', name: 'Grok 4.5', description: '', contextWindow: 128000, maxTokens: 8192 }]
  },
}

function credentialsFor(baseUrl) {
  return {
    async get() {
      return { key: 'sk-test', baseUrl, deviceId: 'dev-1', privateKey }
    },
  }
}

/** 起一个假的 /chat/completions，按 given 帧逐条慢速写出。 */
async function startSseServer({ status = 200, frames = [], delayMs = 5 }) {
  /** @type {{url: string, body: any, headers: any}} */
  const capture = { url: '', body: null, headers: null }
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      capture.headers = req.headers
      try {
        capture.body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        capture.body = null
      }
      if (status !== 200) {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'nope', code: 'invalid' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      ;(async () => {
        for (const frame of frames) {
          res.write(`data: ${typeof frame === 'string' ? frame : JSON.stringify(frame)}\n\n`)
          await new Promise((r) => setTimeout(r, delayMs))
        }
        res.write('data: [DONE]\n\n')
        res.end()
      })()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  capture.url = `http://127.0.0.1:${port}/v1`
  return {
    capture,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}

async function collect(adapter, options = {}) {
  const chunks = []
  for await (const chunk of adapter.stream({
    provider: 'croli-next',
    model: 'grok-4.5',
    messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
    signal: new AbortController().signal,
    ...options,
  })) {
    chunks.push(chunk)
  }
  return chunks
}

test('adapter: 正文流 → 文本块 + usage + stop', async () => {
  const server = await startSseServer({
    frames: [
      { choices: [{ index: 0, delta: { reasoning_content: '想一想' } }] },
      { choices: [{ index: 0, delta: { content: '你' } }] },
      { choices: [{ index: 0, delta: { content: '好' } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, prompt_tokens_details: { cached_tokens: 4 } } },
    ],
  })
  try {
    const adapter = createCroliAdapter({ credentials: credentialsFor(server.capture.url), catalog, log: () => {} })
    const chunks = await collect(adapter)

    const starts = chunks.filter((c) => c.type === 'block-start')
    assert.deepEqual(
      starts.map((c) => [c.index, c.blockType]),
      [
        [0, 'reasoning'],
        [1, 'text'],
      ],
    )
    assert.deepEqual(
      chunks.filter((c) => c.type === 'text-delta').map((c) => c.text),
      ['你', '好'],
    )
    const ends = chunks.filter((c) => c.type === 'block-end')
    assert.deepEqual(ends[0].block, { type: 'reasoning', text: '想一想' })
    assert.deepEqual(ends[1].block, { type: 'text', text: '你好' })

    const usageAt = chunks.findIndex((c) => c.type === 'usage')
    const finishAt = chunks.findIndex((c) => c.type === 'finish')
    assert.ok(usageAt > -1 && finishAt > usageAt, 'usage 必须在 finish 之前')
    assert.deepEqual(chunks[usageAt].usage, {
      inputTokens: 6,
      outputTokens: 2,
      totalTokens: 12,
      cacheReadTokens: 4,
    })
    assert.deepEqual(chunks[finishAt].reason, { kind: 'stop' })

    assert.equal(server.capture.body.model, 'grok-4.5')
    assert.equal(server.capture.body.stream, true)
    assert.deepEqual(server.capture.body.stream_options, { include_usage: true })
    assert.equal(server.capture.headers.authorization, 'Bearer sk-test')
  } finally {
    await server.close()
  }
})

test('adapter: 工具调用分片 → 一个 tool-call 块 + tool-calls 收尾', async () => {
  const server = await startSseServer({
    frames: [
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: 0, id: 'call_1', function: { name: 'get_weather', arguments: '{"city":' } }],
            },
          },
        ],
      },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"北京"}' } }] } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    ],
  })
  try {
    const adapter = createCroliAdapter({ credentials: credentialsFor(server.capture.url), catalog, log: () => {} })
    const chunks = await collect(adapter, {
      tools: [{ name: 'get_weather', description: '查天气', parameters: { type: 'object', properties: { city: { type: 'string' } } } }],
    })

    const deltas = chunks.filter((c) => c.type === 'tool-call-delta')
    assert.equal(deltas[0].id, 'call_1')
    assert.equal(deltas[0].name, 'get_weather')
    assert.equal(deltas.map((c) => c.argumentsDelta ?? '').join(''), '{"city":"北京"}')

    const end = chunks.find((c) => c.type === 'block-end')
    assert.equal(end.block.type, 'tool-call')
    assert.equal(end.block.id, 'call_1')
    assert.equal(end.block.name, 'get_weather')
    assert.deepEqual(JSON.parse(end.block.arguments), { city: '北京' })

    assert.deepEqual(chunks.at(-1).reason, { kind: 'tool-calls' })
    assert.equal(server.capture.body.tools.length, 1)
    assert.deepEqual(server.capture.body.tool_choice, 'auto')
  } finally {
    await server.close()
  }
})

test('adapter: 401 → error finish（AUTH），不向上抛', async () => {
  const server = await startSseServer({ status: 401 })
  try {
    const adapter = createCroliAdapter({ credentials: credentialsFor(server.capture.url), catalog, log: () => {} })
    const chunks = await collect(adapter)
    assert.equal(chunks.length, 1)
    assert.equal(chunks[0].type, 'finish')
    assert.equal(chunks[0].reason.kind, 'error')
    assert.equal(chunks[0].reason.failure.code, 'AUTH')
  } finally {
    await server.close()
  }
})

test('adapter: providerInfo 的 id 必须等于 provider', () => {
  const adapter = createCroliAdapter({ credentials: credentialsFor('http://127.0.0.1:1'), catalog, log: () => {} })
  const info = adapter.providerInfo('croli-next')
  assert.equal(info.id, 'croli-next')
  assert.ok(info.name.length > 0)
})

test('adapter: 错误码映射与 finish 语义', () => {
  const { UpstreamError, CredentialError } = errors
  const auth = toLlmError(new CredentialError('session_expired', '登录态失效'))
  assert.equal(auth.failure.code, 'AUTH')

  const auth2 = toLlmError(new UpstreamError('unauthorized', '登录态失效', { status: 401 }))
  assert.equal(auth2.failure.code, 'AUTH')
  assert.equal(auth2.failure.status, 401)

  const quota = toLlmError(new UpstreamError('quota', '余额不足', { status: 402 }))
  assert.equal(quota.failure.code, 'QUOTA')

  const rate = toLlmError(new UpstreamError('rate', '太频繁', { status: 429, retryAfterMs: 1500 }))
  assert.equal(rate.failure.code, 'RATE_LIMIT')
  assert.equal(rate.failure.providerRetryAfterMs, 1500)

  const server = toLlmError(new UpstreamError('server', '上游炸了', { status: 503 }))
  assert.equal(server.failure.code, 'SERVER')

  assert.deepEqual(finishOf('length', false), { kind: 'max-tokens' })
  assert.deepEqual(finishOf(null, true), { kind: 'tool-calls' })
  assert.deepEqual(finishOf(undefined, false), { kind: 'stop' })
})
