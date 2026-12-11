/**
 * DSML 残片过滤：既要剥干净，又不能吃掉正常文本。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createDsmlFilter, stripDsml } from '../src/upstream/dsml.mjs'

test('dsml: 正常文本原样通过', () => {
  assert.equal(stripDsml('北京今天晴，25 度。'), '北京今天晴，25 度。')
  assert.equal(stripDsml('a > b 并且 c < d'), 'a > b 并且 c < d')
})

test('dsml: 无闭合的标记残片被丢弃', () => {
  assert.equal(stripDsml('\n\n<｜DSML｜function_calls'), '\n\n')
})

test('dsml: 带闭合的标记只剥标记本身', () => {
  assert.equal(stripDsml('前<｜DSML｜invoke name="get_weather">后'), '前后')
})

test('dsml: 分片切断也能过滤', () => {
  const filter = createDsmlFilter()
  assert.equal(filter.push('你好<｜DS'), '你好')
  assert.equal(filter.push('ML｜function_calls'), '')
  assert.equal(filter.flush(), '')
})

test('dsml: 正常文本后紧跟标记', () => {
  const filter = createDsmlFilter()
  assert.equal(filter.push('查一下'), '查一下')
  assert.equal(filter.push('<｜DSML｜function_calls'), '')
  assert.equal(filter.flush(), '')
})

test('dsml: 悬空的小于号在流结束时还回去', () => {
  const filter = createDsmlFilter()
  assert.equal(filter.push('签名 <'), '签名 ')
  assert.equal(filter.flush(), '<')
})
