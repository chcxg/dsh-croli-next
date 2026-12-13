/**
 * 目录归一化：非聊天模型必须被挡掉，缺字段要有合理兜底。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeEntry, fallbackEntry, createCatalog } from '../src/dsh/catalog.mjs'

test('catalog: 画图/语音模型不进对话目录', () => {
  assert.equal(normalizeEntry({ id: 'bytedance-seed/seedream-5-5' }), null)
  assert.equal(normalizeEntry({ id: 'dall-e-3' }), null)
  assert.equal(normalizeEntry({ id: 'whisper-large-v3' }), null)
  assert.equal(normalizeEntry({ id: 'bge-m3-embedding' }), null)
})

test('catalog: 聊天模型保留并补齐默认值', () => {
  const entry = normalizeEntry({ id: 'gpt-5.6-luna' })
  assert.equal(entry.id, 'gpt-5.6-luna')
  assert.equal(entry.contextWindow, 1_000_000) // 能力表兜底
  assert.equal(entry.maxTokens, 32768) // 能力表 128k 输出，按 32k 截断
  assert.equal(entry.reasoning, true) // gpt-5 命中 REASONING_HINT
})

test('catalog: 能力表按模型给上下文，未知模型仍是 128k', () => {
  assert.equal(normalizeEntry({ id: 'DeepSeek-V4.1-Flash' }).contextWindow, 1_048_576)
  assert.equal(normalizeEntry({ id: 'claude-opus-5.5' }).contextWindow, 1_000_000)
  assert.equal(normalizeEntry({ id: 'some-unknown-model' }).contextWindow, 128_000)
  assert.equal(normalizeEntry({ id: 'some-unknown-model' }).maxTokens, 8192)
})

test('catalog: 上游字段优先于默认值', () => {
  const entry = normalizeEntry({ id: 'claude-opus-5.5', name: 'Opus', context_window: 200000, max_tokens: 64000 })
  assert.equal(entry.name, 'Opus')
  assert.equal(entry.contextWindow, 200000) // 上游压过能力表
  assert.equal(entry.maxTokens, 32768) // 上限截断
})

test('catalog: 兜底条目用默认模型的能力数据', () => {
  const entry = fallbackEntry()
  assert.equal(entry.id, 'gpt-5.6-luna')
  assert.equal(entry.contextWindow, 1_000_000)
})

test('catalog: 空 id 直接丢弃', () => {
  assert.equal(normalizeEntry({}), null)
  assert.equal(normalizeEntry(null), null)
})

test('catalog: 兜底条目总能拿到', () => {
  const entry = fallbackEntry()
  assert.ok(entry.id)
  assert.ok(entry.contextWindow > 0)
  assert.ok(entry.maxTokens > 0)
})

/** 极简内存状态文件，够 catalog 的 load/update 用。 */
function fakeStore(initial = {}) {
  let state = { ...initial }
  return {
    load: () => state,
    update: (mutator) => {
      mutator(state)
      return state
    },
    peek: () => state,
  }
}

const device = { key: 'csk_test', deviceId: 'dev', privateKey: null }

test('catalog: 成功拉到的目录会落盘，凭据失效时模型列表不塌成一个', async () => {
  const store = fakeStore()
  const upstream = new Map([
    ['gpt-5.6-luna', { id: 'gpt-5.6-luna' }],
    ['claude-opus-5.5', { id: 'claude-opus-5.5' }],
    ['bytedance-seed/seedream-5-5', { id: 'bytedance-seed/seedream-5-5' }],
  ])

  const first = createCatalog({
    credentials: { get: async () => device },
    store,
    fetch: async () => upstream,
  })
  const listed = await first.list()
  assert.deepEqual(listed.map((entry) => entry.id), ['gpt-5.6-luna', 'claude-opus-5.5'])
  assert.equal(store.peek().catalogModels.length, 2, '目录快照应写进状态文件')

  // 换一个实例模拟 DSH 重启后凭据已失效：list() 抛错，但 bestEffort 用落盘快照
  const second = createCatalog({
    credentials: { get: async () => { throw new Error('登录态已失效') } },
    store,
    fetch: async () => { throw new Error('不该被调用') },
  })
  const best = await second.bestEffort()
  assert.deepEqual(best.map((entry) => entry.id), ['gpt-5.6-luna', 'claude-opus-5.5'])
})

test('catalog: 没有落盘快照时才用唯一兜底条目', async () => {
  const catalog = createCatalog({
    credentials: { get: async () => { throw new Error('登录态已失效') } },
    store: fakeStore(),
    fetch: async () => { throw new Error('不该被调用') },
  })
  const best = await catalog.bestEffort()
  assert.deepEqual(best.map((entry) => entry.id), [fallbackEntry().id])
})
