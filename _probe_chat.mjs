import { loadDeviceKey } from './src/credentials/device-key.mjs'
import { chatOnce } from './src/upstream/chat.mjs'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
const state = JSON.parse(readFileSync(join(homedir(), '.dsh', 'croli-next', 'state.json'), 'utf8'))
const dk = await loadDeviceKey()
const t0 = Date.now()
try {
  const r = await chatOnce({
    model: 'gpt-5.6-luna',
    messages: [{ role: 'user', content: '只回两个字：收到' }],
    maxTokens: 8,
    key: state.gateway.key,
    baseUrl: state.gateway.baseUrl,
    deviceId: dk.deviceId,
    privateKey: dk.privateKey,
  })
  console.log(`缓存 Key 直连对话: OK ${Date.now()-t0}ms -> "${r.content}" finish=${r.finishReason}`)
} catch (e) { console.log(`缓存 Key 直连失败 ${Date.now()-t0}ms: code=${e?.code} status=${e?.status} ${e?.message}`) }
process.exit(0)
