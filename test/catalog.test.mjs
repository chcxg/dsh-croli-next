/**
 * 目录归一化：非聊天模型必须被挡掉，缺字段要有合理兜底。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeEntry, fallbackEntry } from '../src/dsh/catalog.mjs'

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
