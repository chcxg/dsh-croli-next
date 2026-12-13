/**
 * 模型目录：把上游 `/v1/models` 换成 DSH 需要的「条目 + 能力」形状，并做短缓存。
 *
 * 目录是事实来源，但它依赖凭据与网络；任何一步失败都不能把对话入口打死，
 * 因此调用方拿到异常后可以用 `fallback()` 顶一下。
 */

import { listModels as fetchModels } from '../upstream/models.mjs'
import { DEFAULT_MODEL_ID } from '../core/constants.mjs'

/** 名字里带这些词就认为支持思考档位（与上游字段缺失时的兜底判断）。 */
const REASONING_HINT = /(?:thinking|reason|-r1|-r2|o[1-9](?:-|$)|gpt-5|kimi-k2|glm-4\.[5-9]|qwq|deepseek-r)/i

/**
 * 名字命中这些词就不是聊天模型（画图 / 语音 / 向量）。
 * 上游 `/models` 不带类型字段，只能按名字挡；命中的模型不进对话选择器，
 * 否则点进去只会得到 `request_too_long` 之类莫名其妙的报错。
 */
const NON_CHAT_HINT =
  /(?:seedream|seedance|dall-e|imagen|flux|sdxl|stable-diffusion|midjourney|nano-banana|tts|whisper|transcribe|embedding|embed-|rerank|moderation)/i

/**
 * 实测支持图片输入的模型（`GET /v1/models` 不返回模态字段，只能静态声明）。
 *
 * 依据 `scripts/probe-vision.mjs` 的实测：claude-opus-5.5 / DeepSeek-V4.1-Flash 都读到了
 * 图片内容（promptTokens 197），gpt-6.1-sol 也吃图但很慢；gpt-5.6-luna 只算了 18 个文本
 * token、正文为空，说明图片被上游丢掉，不能给它声明 image。
 */
const VISION_MODELS = new Set(['claude-opus-5.5', 'deepseek-v4.1-flash', 'gpt-6.1-sol'])

/**
 * 上游 `/models` 只回 `id / object / created / owned_by / supported_endpoint_types`，
 * 不带上下文长度与输出上限。这里按厂商公布的窗口补一张能力表；上游将来若真带了
 * `context_length` 之类字段，仍以上游为准（见 normalizeEntry）。
 *
 * 数值比 128k 一刀切更接近真实：用错了最坏情况是宿主按这个数算预算。
 */
export const MODEL_SPECS = Object.freeze(
  Object.fromEntries(
    [
      ['deepseek-v4.1-flash', { contextWindow: 1_048_576, maxOutput: 384_000 }],
      ['gpt-6-luna', { contextWindow: 1_050_000, maxOutput: 128_000 }],
      ['gpt-6.1-sol', { contextWindow: 1_050_000, maxOutput: 128_000 }],
      ['gpt-5.6-sol', { contextWindow: 1_000_000, maxOutput: 128_000 }],
      ['gpt-5.6-luna', { contextWindow: 1_000_000, maxOutput: 128_000 }],
      ['claude-opus-5.5', { contextWindow: 1_000_000, maxOutput: 128_000 }],
      ['claude-sonnet-5', { contextWindow: 1_000_000, maxOutput: 128_000 }],
      ['grok-4.6', { contextWindow: 500_000, maxOutput: 450_000 }],
      ['gemini-4-argon', { contextWindow: 1_048_576, maxOutput: 65_536 }],
    ].map(([id, spec]) => [id, Object.freeze(spec)]),
  ),
)

/** @param {string} id */
export function modelSpecOf(id) {
  return MODEL_SPECS[String(id).trim().toLowerCase()] ?? null
}

/**
 * @typedef {object} CatalogEntry
 * @property {string} id          上游请求里使用的 id（原样）
 * @property {string} name        展示名
 * @property {string} [description]
 * @property {number} contextWindow
 * @property {number} maxTokens
 * @property {boolean} reasoning
 * @property {boolean} vision
 */

/** @param {any} item @returns {CatalogEntry | null} */
export function normalizeEntry(item) {
  const id = typeof item?.id === 'string' ? item.id.trim() : ''
  if (!id) return null
  if (NON_CHAT_HINT.test(id)) return null
  const key = id.toLowerCase()
  const contextWindow = Number(item?.context_length ?? item?.context_window ?? item?.context ?? 0)
  const maxTokens = Number(item?.max_tokens ?? item?.max_output_tokens ?? 0)
  const spec = modelSpecOf(id)
  return {
    id,
    name: typeof item?.name === 'string' && item.name ? item.name : id,
    description: typeof item?.description === 'string' && item.description ? item.description : undefined,
    contextWindow: contextWindow > 0 ? contextWindow : (spec?.contextWindow ?? 128_000),
    maxTokens: maxTokens > 0 ? Math.min(maxTokens, 32_768) : Math.min(spec?.maxOutput ?? 8192, 32_768),
    reasoning:
      item?.supports_reasoning === true || item?.reasoning === true || REASONING_HINT.test(id),
    vision: item?.supports_vision === true || VISION_MODELS.has(key),
  }
}

/**
 * 思考强度档位。网关的 `/v1/models` 不带这个字段，所以按同族口径给全量。
 *
 * 第一档 `default` 是「不往上塞 reasoning_effort」，对应上游的出厂行为。宿主自己也有
 * 一个英文「Default」入口，但只在适配器不声明 `defaultEffort` 时渲染，且实测在中文界面
 * 下容易被当成没有回退项（用户反馈：选了档位之后回不到默认）。与其依赖宿主那个入口，
 * 不如我们显式给一个中文档并把它声明成 `defaultEffort`：选择器里永远有回得去的路，
 * 适配器则把 `default` 当成「不传参数」（见 adapter.mjs 的 stream）。
 */
export const REASONING_EFFORTS = Object.freeze([
  Object.freeze({ id: 'default', name: '默认', description: '不指定强度，用上游默认行为' }),
  Object.freeze({ id: 'low', name: '低', description: '更快，少花思考 token' }),
  Object.freeze({ id: 'medium', name: '中', description: '中等强度' }),
  Object.freeze({ id: 'high', name: '高', description: '更深入，响应更慢' }),
])

/** 「不传档位」的档位 id，同时作为模型声明的 defaultEffort。 */
export const DEFAULT_REASONING_EFFORT = 'default'

/** 某个模型可选档位（目前按同族口径全给）。 */
export function reasoningEffortsFor(_id) {
  return REASONING_EFFORTS.map((effort) => ({ ...effort }))
}

/** 拿不到目录时唯一可用的条目。 */
export function fallbackEntry() {
  const spec = modelSpecOf(DEFAULT_MODEL_ID)
  return {
    id: DEFAULT_MODEL_ID,
    name: DEFAULT_MODEL_ID,
    description: '目录不可用时的兜底模型',
    contextWindow: spec?.contextWindow ?? 128_000,
    maxTokens: Math.min(spec?.maxOutput ?? 8192, 32_768),
    reasoning: true,
    vision: false,
  }
}

/**
 * @param {object} options
 * @param {{get: () => Promise<{key: string, deviceId: string, privateKey: import('node:crypto').KeyObject}>}} options.credentials
 * @param {{load?: () => any, update?: (mutator: (state: any) => void) => any}} [options.store] 用来记住上次成功拉到的目录
 * @param {number} [options.ttlMs]
 * @param {() => number} [options.now]
 * @param {typeof fetchModels} [options.fetch] 测试时可替换
 */
export function createCatalog({
  credentials,
  store,
  ttlMs = 5 * 60 * 1000,
  now = Date.now,
  fetch = fetchModels,
} = {}) {
  /** @type {CatalogEntry[] | null} */
  let cached = null
  let expiresAt = 0
  /** @type {Promise<CatalogEntry[]> | null} */
  let inflight = null

  /** 上次成功加载的目录（落盘），凭据失效时靠它保住模型选择器，而不是塌成一个兜底模型。 */
  function snapshot() {
    try {
      const saved = store?.load?.()?.catalogModels
      if (!Array.isArray(saved) || saved.length === 0) return null
      /** @type {CatalogEntry[]} */
      const entries = []
      for (const item of saved) {
        const entry = normalizeEntry(item)
        if (entry) entries.push(entry)
      }
      return entries.length ? entries : null
    } catch {
      return null
    }
  }

  /** @param {CatalogEntry[]} entries */
  function remember(entries) {
    try {
      store?.update?.((state) => {
        state.catalogModels = entries.map((entry) => ({
          id: entry.id,
          name: entry.name,
          description: entry.description,
          context_length: entry.contextWindow,
          max_tokens: entry.maxTokens,
          supports_reasoning: entry.reasoning,
          supports_vision: entry.vision,
        }))
      })
    } catch {
      // 状态文件写不进去不影响这次目录使用
    }
  }

  async function load() {
    const creds = await credentials.get()
    const byId = await fetch({
      key: creds.key,
      deviceId: creds.deviceId,
      privateKey: creds.privateKey,
    })
    /** @type {CatalogEntry[]} */
    const entries = []
    for (const item of byId.values()) {
      const entry = normalizeEntry(item)
      if (entry) entries.push(entry)
    }
    if (entries.length > 0) remember(entries)
    return entries
  }

  return {
    fallback: fallbackEntry,
    snapshot,

    /**
     * @param {{force?: boolean}} [options]
     * @returns {Promise<CatalogEntry[]>}
     */
    async list(options = {}) {
      const at = now()
      if (!options.force && cached && at < expiresAt) return cached
      if (!inflight) inflight = load().finally(() => { inflight = null })
      cached = await inflight
      expiresAt = now() + ttlMs
      return cached
    },

    /**
     * 已完成过一次加载就用缓存；否则用上次落盘的目录；再不行才用兜底条目。永远不抛。
     * @returns {Promise<CatalogEntry[]>}
     */
    async bestEffort() {
      if (cached) return cached
      try {
        return await this.list()
      } catch {
        return snapshot() ?? [fallbackEntry()]
      }
    },

    clear() {
      cached = null
      expiresAt = 0
    },
  }
}
