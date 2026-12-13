import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateKeyPairSync } from 'node:crypto'

import { createStore } from '../src/credentials/store.mjs'
import { createCredentialManager } from '../src/credentials/manager.mjs'
import { CredentialError } from '../src/core/errors.mjs'

async function tempDir() {
  return mkdtemp(join(tmpdir(), 'croli-next-mgr-'))
}

const sampleJwt = (payload) =>
  `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`

const { privateKey } = generateKeyPairSync('ed25519')

/**
 * 造一个「登录态已过期、续期必被拒」的环境，统计真正打网络的续期次数。
 */
async function setup(options = {}) {
  const dir = await tempDir()
  const file = join(dir, 'state.json')
  const store = createStore({ file })
  let clock = 1_800_000_000_000
  const base = clock
  const state = {
    version: 1,
    session: {
      accessToken: sampleJwt({ sub: 'u1', exp: Math.floor((base - 60_000) / 1000) }),
      refreshToken: 'dead-refresh',
      expiresAt: base - 60_000,
      uid: 'u1',
      importedAt: base - 3_600_000,
    },
  }
  if (options.withKey !== false) {
    // 模拟「另一套登录」：之前凭 Clerk 换到、仍然缓存的网关 Key
    state.gateway = { key: 'csk_cached', baseUrl: 'https://ds.croli.net/v1', models: ['m1'], obtainedAt: base - 3_600_000 }
  }
  store.save(state)
  const calls = { refresh: 0 }
  const manager = createCredentialManager({
    store,
    now: () => clock,
    deviceKeys: { get: async () => ({ deviceId: 'dev', privateKey }) },
    refresh: async () => {
      calls.refresh += 1
      throw new CredentialError('session_expired', '登录态已失效（refresh_token 被上游拒绝）。', {
        needsUserAction: true,
      })
    },
    refreshFailTtlMs: 5 * 60 * 1000,
  })
  return {
    manager,
    store,
    calls,
    advance: (ms) => {
      clock += ms
    },
  }
}

test('续期被上游拒绝但手里还有网关 Key：继续用它聊，且不删 Key', async () => {
  const { manager, store, calls, advance } = await setup()

  const first = await manager.get()
  assert.equal(first.key, 'csk_cached', '续期被拒不代表 Key 不能用，继续用它')
  assert.equal(calls.refresh, 1, '第一次确实尝试过续期')
  assert.equal(store.load().gateway?.key, 'csk_cached', '不能因为 Clerk 续不动就把能用的 Key 抹掉')

  advance(1000)
  const again = await manager.get()
  assert.equal(again.key, 'csk_cached')
  assert.equal(calls.refresh, 1, '已有可用 Key 时不必再撞 Clerk')
})

test('旧 Key 也被上游判失效后：清 Key 再续期，续不动才报「需要重新登录」', async () => {
  const { manager, calls } = await setup()
  await manager.get()
  manager.invalidateGatewayKey() // 模拟上游 401
  const error = await manager.get().then(
    () => null,
    (caught) => caught,
  )
  assert.ok(error instanceof CredentialError)
  assert.equal(error.code, 'session_expired')
  assert.equal(error.needsUserAction, true)
  assert.equal(calls.refresh, 1, '冷却期内直接抛，不再撞 Clerk')
})

test('连网关 Key 都没有时，第一次续期失败就抛「需要重新登录」', async () => {
  const { manager, calls } = await setup({ withKey: false })
  const error = await manager.get().then(
    () => null,
    (caught) => caught,
  )
  assert.ok(error instanceof CredentialError)
  assert.equal(error.code, 'session_expired')
  assert.equal(error.needsUserAction, true)
  assert.equal(calls.refresh, 1)
})
