import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createStore } from '../src/credentials/store.mjs'
import { createCredentialManager } from '../src/credentials/manager.mjs'
import { readOfficialAuth, isJwt, expiresAtOf, writeOfficialAuth } from '../src/credentials/clerk.mjs'
import { normalizeResources, pickGatewayResource } from '../src/credentials/gateway.mjs'

async function tempDir() {
  return mkdtemp(join(tmpdir(), 'croli-next-'))
}

const sampleJwt = (payload) => {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `eyJhbGciOiJub25lIn0.${body}.sig`
}

test('store: 原子写入并读回（含 session 与 ops）', async () => {
  const dir = await tempDir()
  const file = join(dir, 'state.json')
  const store = createStore({ file })
  store.save({ version: 1, session: { accessToken: 'a', refreshToken: 'r', uid: 'u1' }, ops: { lastCheckinPeriod: '2026-12-09' } })
  const again = createStore({ file }).load()
  assert.equal(again.session.accessToken, 'a')
  assert.equal(again.ops.lastCheckinPeriod, '2026-12-09')

  store.clearSession()
  const cleared = createStore({ file }).load()
  assert.equal(cleared.session, undefined)
  assert.equal(cleared.ops.lastCheckinPeriod, '2026-12-09', '清 session 不应清掉 ops')

  const raw = await readFile(file, 'utf8')
  assert.ok(!raw.includes('"accessToken"'), '落盘后不应残留旧 token')
})

test('store: 坏 JSON 当空状态而不是抛错', async () => {
  const dir = await tempDir()
  const file = join(dir, 'state.json')
  await writeFile(file, '{not json', { mode: 0o600 })
  const state = createStore({ file }).load()
  assert.equal(state.version, 1)
  assert.equal(state.session, undefined)
})

test('clerk: 官方 auth.json 的 expires_at 兼容 ISO 与秒', async () => {
  const dir = await tempDir()
  const file = join(dir, 'auth.json')
  await writeFile(
    file,
    JSON.stringify({ access_token: sampleJwt({ sub: 'u1' }), refresh_token: 'r', expires_at: '2026-12-09T03:09:57Z' }),
    'utf8',
  )
  const iso = readOfficialAuth(file)
  assert.equal(iso.refreshToken, 'r')
  assert.equal(iso.expiresAt, Date.parse('2026-12-09T03:09:57Z'))

  await writeFile(file, JSON.stringify({ access_token: 'x', refresh_token: 'r', expires_at: 1796795397 }), 'utf8')
  const epoch = readOfficialAuth(file)
  assert.equal(epoch.expiresAt, 1796795397 * 1000)

  assert.equal(readOfficialAuth(join(dir, 'missing.json')), null, '文件不存在返回 null，不抛')
  assert.equal(readOfficialAuth(file).accessToken, 'x')
})

test('clerk: 写回保留其它键且沿用原 expires_at 写法', async () => {
  const dir = await tempDir()
  const file = join(dir, 'auth.json')
  await writeFile(
    file,
    JSON.stringify({ access_token: sampleJwt({ sub: 'u1' }), refresh_token: 'old', expires_at: '2026-12-09T03:09:57Z', extra: 1 }),
    'utf8',
  )
  const ok = writeOfficialAuth(
    { accessToken: sampleJwt({ sub: 'u1' }), refreshToken: 'new', expiresAt: Date.parse('2026-12-09T09:09:57Z') },
    { file },
  )
  assert.equal(ok, true)
  const written = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(written.refresh_token, 'new')
  assert.equal(written.extra, 1)
  assert.equal(written.expires_at, '2026-12-09T09:09:57.000Z')
})

test('clerk: 多账号不串写', async () => {
  const dir = await tempDir()
  const file = join(dir, 'auth.json')
  await writeFile(file, JSON.stringify({ access_token: sampleJwt({ sub: 'u1' }), refresh_token: 'r1', expires_at: 0 }), 'utf8')
  const ok = writeOfficialAuth(
    { accessToken: sampleJwt({ sub: 'u2' }), refreshToken: 'r2', expiresAt: 0 },
    { file, uid: 'u2' },
  )
  assert.equal(ok, false)
  assert.equal(JSON.parse(await readFile(file, 'utf8')).refresh_token, 'r1')
})

test('clerk: 只把 eyJ 开头的串当 JWT；exp 兜底', () => {
  assert.equal(isJwt(sampleJwt({ exp: 1 })), true)
  assert.equal(isJwt('a.b.c'), false)
  assert.equal(isJwt('opaque'), false)
  assert.equal(expiresAtOf({ access_token: sampleJwt({ exp: 1800000000 }) }), 1800000000 * 1000)
})

test('gateway: 只认 ds.croli.net 且有 key + models 的资源，models 多的优先', () => {
  const resources = normalizeResources({
    resources: [
      { apiKey: 'sk-a', url: 'https://ds.croli.net/v1/', models: ['m1', 'm2'] },
      { sk: 'sk-b', endpoint: 'https://ds.croli.net/v1', models: ['only'] },
      { apiKey: 'sk-c', url: 'https://other.example/v1', models: ['m1', 'm2', 'm3'] },
      { apiKey: 'sk-d', url: 'https://ds.croli.net/v1', models: [] },
    ],
  })
  assert.deepEqual(
    resources.map((r) => r.key),
    ['sk-a', 'sk-b', 'sk-c', 'sk-d'],
  )
  assert.equal(resources[0].endpoint, 'https://ds.croli.net/v1', '尾部斜杠要归一')
  const best = pickGatewayResource(resources)
  // sk-c 的 models 最多但不是网关 endpoint，必须排除
  assert.equal(best.key, 'sk-a')
  assert.equal(pickGatewayResource([]), null)
  assert.equal(pickGatewayResource(resources.filter((r) => !r.models.length)), null)
})

test('manager: 官方客户端续期后自动采用更新的 token（不触网、不刷新）', async () => {
  const dir = await tempDir()
  const stateFile = join(dir, 'state.json')
  const authFile = join(dir, 'auth.json')
  const oldToken = sampleJwt({ sub: 'u1', exp: 1800000000 })
  const newToken = sampleJwt({ sub: 'u1', exp: 1800003600 })
  const store = createStore({ file: stateFile })
  store.save({
    version: 1,
    session: { accessToken: oldToken, refreshToken: 'r-old', expiresAt: 1800000000 * 1000, uid: 'u1' },
  })
  await writeFile(authFile, JSON.stringify({ access_token: newToken, refresh_token: 'r-new', expires_at: 1800003600 }), 'utf8')
  const prev = process.env.CROLI_AUTH_FILE
  process.env.CROLI_AUTH_FILE = authFile
  try {
    let refreshCalls = 0
    const manager = createCredentialManager({
      store,
      refresh: async () => {
        refreshCalls++
        throw new Error('不该走到刷新')
      },
    })
    assert.equal(await manager.sessionToken(), newToken)
    assert.equal(refreshCalls, 0)
    assert.equal(store.load().session.refreshToken, 'r-new')
  } finally {
    if (prev === undefined) delete process.env.CROLI_AUTH_FILE
    else process.env.CROLI_AUTH_FILE = prev
  }
})

test('manager: 401 后官方文件没有更新时强制续期一次拿新 token', async () => {
  const dir = await tempDir()
  const stateFile = join(dir, 'state.json')
  const authFile = join(dir, 'auth.json')
  const oldToken = sampleJwt({ sub: 'u1', exp: 1800003600 })
  const newToken = sampleJwt({ sub: 'u1', exp: 1800007200 })
  const store = createStore({ file: stateFile })
  store.save({
    version: 1,
    session: { accessToken: oldToken, refreshToken: 'r-old', expiresAt: 1800003600 * 1000, uid: 'u1' },
  })
  await writeFile(authFile, JSON.stringify({ access_token: oldToken, refresh_token: 'r-old', expires_at: 1800003600 }), 'utf8')
  const prev = process.env.CROLI_AUTH_FILE
  process.env.CROLI_AUTH_FILE = authFile
  try {
    let refreshCalls = 0
    const manager = createCredentialManager({
      store,
      refresh: async () => {
        refreshCalls++
        return { accessToken: newToken, refreshToken: 'r-2', expiresAt: 1800007200 * 1000 }
      },
    })
    assert.equal(await manager.renewSessionAfterUnauthorized(), newToken)
    assert.equal(refreshCalls, 1)
    assert.equal(store.load().session.refreshToken, 'r-2')
  } finally {
    if (prev === undefined) delete process.env.CROLI_AUTH_FILE
    else process.env.CROLI_AUTH_FILE = prev
  }
})
