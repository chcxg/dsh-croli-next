import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import { httpStream } from '../src/protocol/http.mjs'

/**
 * 起一个「一直有数据、但总时长超过 idleMs」的端点：
 * 空闲计时器必须按最后一片重新计时，而不是按总时长一刀切。
 */
async function startTrickleServer({ chunks = 8, gapMs = 60 } = {}) {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    let sent = 0
    const timer = setInterval(() => {
      res.write(`data: ${sent}\n\n`)
      sent += 1
      if (sent >= chunks) {
        clearInterval(timer)
        res.end()
      }
    }, gapMs)
    res.on('close', () => clearInterval(timer))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = /** @type {any} */ (server.address())
  return { server, url: `http://127.0.0.1:${port}/stream` }
}

test('空闲超时按最后一片重置，慢速长流不会被误杀', async () => {
  const { server, url } = await startTrickleServer({ chunks: 10, gapMs: 60 })
  try {
    // idleMs 150 < 总时长 600，老实现会在 totalMs 或首个 idleMs 之后直接断流
    const response = await httpStream({ url, idleMs: 150, totalMs: 5_000 })
    assert.equal(response.status, 200)
    let text = ''
    for await (const chunk of response.stream) text += chunk.toString('utf8')
    assert.ok(text.includes('data: 9'), '应完整收到所有分片')
  } finally {
    server.close()
  }
})

test('真的没有数据时按空闲上限断开并给出可重试错误', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: first\n\n')
    // 之后不再写，保持连接
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = /** @type {any} */ (server.address())
  try {
    const response = await httpStream({ url: `http://127.0.0.1:${port}/x`, idleMs: 120, totalMs: 5_000 })
    const started = Date.now()
    await assert.rejects(
      async () => {
        for await (const _ of response.stream) {
          // 消费到断开
        }
      },
      (error) => {
        assert.equal(error.code, 'stream_idle_timeout')
        assert.equal(error.retryable, true)
        return true
      },
    )
    assert.ok(Date.now() - started < 2_000, '不应等到 totalMs 才断开')
  } finally {
    server.close()
  }
})
