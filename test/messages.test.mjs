import test from 'node:test'
import assert from 'node:assert/strict'

import { toChatMessages, toChatTools } from '../src/dsh/messages.mjs'

test('历史里的 DSML 残片在发送前被清掉', async () => {
  const out = await toChatMessages({
    system: '你是助手',
    messages: [
      {
        role: 'assistant',
        content: [
          { type: 'text', text: '让我构建：\n\n<｜DSML｜function_calls<｜DSML｜function_calls' },
          { type: 'tool-call', id: 'c1', name: 'pwsh', arguments: '{"command":"dir"}' },
        ],
      },
      { role: 'tool', toolCallId: 'c1', content: 'ok' },
    ],
  })

  const assistant = out.find((m) => m.role === 'assistant')
  assert.ok(assistant)
  assert.ok(!String(assistant.content).includes('DSML'), '正文里不应再有 DSML 残片')
  assert.equal(assistant.content.trim(), '让我构建：')
  assert.equal(assistant.tool_calls.length, 1)
  assert.equal(assistant.tool_calls[0].function.name, 'pwsh')
})

test('用户消息里的残片也被清掉，空正文保留占位', async () => {
  const out = await toChatMessages({
    messages: [
      { role: 'user', content: '<｜DSML｜x' },
      { role: 'assistant', content: [{ type: 'text', text: '好的' }] },
    ],
  })
  assert.equal(out[0].content, ' ')
  assert.equal(out[1].content, '好的')
})

test('图片块转成 OpenAI 多段 content（data URL），读不到就退占位', async () => {
  const url = 'data:image/png;base64,AAAA'
  const withImage = await toChatMessages(
    {
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '这张图是什么颜色？' },
            { type: 'image', attachment: { attachmentId: 'a1', mediaType: 'image/png' } },
          ],
        },
      ],
    },
    { resolveImage: async (ref) => (ref.attachmentId === 'a1' ? { url } : null) },
  )
  assert.deepEqual(withImage[0].content, [
    { type: 'text', text: '这张图是什么颜色？' },
    { type: 'image_url', image_url: { url } },
  ])

  const degraded = await toChatMessages({
    messages: [
      { role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'a1' } }] },
    ],
  })
  assert.match(degraded[0].content, /图片已省略/)
})

test('工具 schema 透传参数，空工具列表返回 undefined', () => {
  assert.equal(toChatTools([]), undefined)
  const tools = toChatTools([
    { name: 'read', description: 'r', parameters: { type: 'object', properties: {} } },
  ])
  assert.equal(tools.length, 1)
  assert.equal(tools[0].type, 'function')
  assert.equal(tools[0].function.name, 'read')
})
