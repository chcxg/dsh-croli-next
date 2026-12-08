import http from 'node:http'
import { generateKeyPairSync } from 'node:crypto'
import { createCroliAdapter } from '../src/dsh/adapter.mjs'

const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })

const server = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    console.log('ARROW', req.method, req.url)
    console.log('HEADERS', req.headers)
    console.log('BODY', Buffer.concat(chunks).toString('utf8').slice(0, 400))
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n')
    res.write('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n')
    res.write('data: [DONE]\n\n')
    res.end()
  })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const url = `http://127.0.0.1:${server.address().port}/v1`

const adapter = createCroliAdapter({
  credentials: { get: async () => ({ key: 'sk-test', baseUrl: url, deviceId: 'dev', privateKey }) },
  catalog: { list: async () => [{ id: 'grok-4.5', name: 'Grok', contextWindow: 128000, maxTokens: 8192 }] },
  log: (level, message) => console.log('LOG', level, message),
})

try {
  for await (const chunk of adapter.stream({
    provider: 'croli',
    model: 'grok-4.5',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  })) {
    console.log('CHUNK', JSON.stringify(chunk))
  }
} catch (error) {
  console.log('THROWN', error?.stack ?? error)
}
server.close()
