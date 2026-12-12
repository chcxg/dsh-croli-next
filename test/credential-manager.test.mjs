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
async function setup() {
  const dir = await tempDir()
  const file = join(dir, 'state.json')
  const store = createStore({ file })
  let clock = 1_800_000_000_000
  const base = clock
  store.save({
    version: 1,
    session: {
      accessToken: sampleJwt({ sub: 'u1', exp: Math.floor((base - 60_000) / 1000) }),
      refreshToken: 'dead-refresh',
      expiresAt: base - 60_000,
      uid: 'u1',
      importedAt: base - 3_600_000,
    },
    // 模拟「另一套登录」：之前凭 Clerk 换到、仍然缓存的网关 Key
    gateway: { key: 'csk_cached', baseUrl: 'https://ds.croli.net/v1', models: ['m1'], obtainedAt: base - 3_600_000 },
  })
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

test('续期被上游拒绝：第一轮立即报错，第二轮直接快速失败不再撞网络', async () => {
  const { manager, store, calls, advance } = await setup()

  await assert.rejects(() => manager.get(), /登录态已失效/)
  assert.equal(calls.refresh, 1, '第一次应该真的尝试续期')
  assert.equal(store.load().gateway, undefined, '登录已失效时缓存的网关 Key 也要作废，不能继续静默连通')

  advance(1000)
  await assert.rejects(() => manager.get(), /登录态已失效/)
  assert.equal(calls.refresh, 1, '冷却期内不能再次续期（这就是「失效要立刻提示」的关键）')

  advance(5 * 60 * 1000 + 1)
  await assert.rejects(() => manager.get(), /登录态已失效/)
  assert.equal(calls.refresh, 2, '冷却期过后允许再试一次')
})

test('失败信息带 needsUserAction：宿主据此提示「重新登录」而不是静默重试', async () => {
  const { manager, calls } = await setup()
  const error = await manager.get().then(
    () => null,
    (caught) => caught,
  )
  assert.ok(error instanceof CredentialError)
  assert.equal(error.code, 'session_expired')
  assert.equal(error.needsUserAction, true)
  assert.equal(calls.refresh, 1)
})
