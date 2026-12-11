/**
 * 排障用：打印适配器眼里的「模型目录 + 单个模型的能力声明」。
 * 用法：node scripts/probe-model.mjs [模型 id]
 * 这不经过 DSH 宿主，只验证 adapter/catalog 两层，落盘后即可独立运行。
 */
import { createCroliAdapter } from '../src/dsh/adapter.mjs'
import { createCatalog } from '../src/dsh/catalog.mjs'
import { createCredentialManager } from '../src/credentials/manager.mjs'

const credentials = createCredentialManager({ log: () => {} })
const catalog = createCatalog({ credentials, now: Date.now })
const adapter = createCroliAdapter({ credentials, catalog, log: () => {} })

const models = await adapter.listModels('croli-next')
console.log('MODELS', models.map((m) => m.id).join(', '))

const wanted = process.argv[2] || models[0]?.id
if (!wanted) process.exit(0)
const resolved = await adapter.resolveModel('croli-next', wanted)
console.log(
  'RESOLVED',
  JSON.stringify({
    id: resolved.id,
    description: resolved.description,
    context: resolved.context,
    defaultMaxTokens: resolved.defaultMaxTokens,
    efforts: resolved.reasoning?.efforts?.map((effort) => `${effort.id}:${effort.name}`),
    defaultEffort: resolved.reasoning?.defaultEffort,
  }),
)
