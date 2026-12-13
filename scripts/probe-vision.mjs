/**
 * 排障用：验证 Croli 中转是否接受 OpenAI image_url（data URL）输入，以及哪些模型认。
 * 用法：node scripts/probe-vision.mjs
 */
import { createCredentialManager } from '../src/credentials/manager.mjs'
import { chatOnce } from '../src/upstream/chat.mjs'
import { listModels } from '../src/upstream/models.mjs'

// 1x1 红点 PNG
const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

const credentials = createCredentialManager({ log: (level, message) => console.log(`[${level}] ${message}`) })
const creds = await credentials.get()

const catalog = await listModels({ ...creds }).catch((error) => {
  console.log('MODELS FAILED', error.message)
  return new Map()
})
const models = [...catalog.entries()].map(([id, raw]) => ({ id, raw }))
console.log('MODELS', models.map((m) => m.id).join(', '))
console.log('RAW[0]', JSON.stringify(models[0]?.raw ?? null).slice(0, 400))

for (const model of models) {
  const started = Date.now()
  try {
    const reply = await chatOnce({
      ...creds,
      model: model.id,
      maxTokens: 32,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '这张图是什么颜色？只回答颜色。' },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG}` } },
          ],
        },
      ],
    })
    console.log(`OK ${model.id} (${Date.now() - started}ms)`, JSON.stringify(reply).slice(0, 300))
  } catch (error) {
    console.log(`FAIL ${model.id} (${Date.now() - started}ms)`, error.code ?? '', error.message.slice(0, 240))
  }
}
