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
 * @typedef {object} CatalogEntry
 * @property {string} id          上游请求里使用的 id（原样）
 * @property {string} name        展示名
 * @property {string} [description]
 * @property {number} contextWindow
 * @property {number} maxTokens
 * @property {boolean} reasoning
 */

/** @param {any} item @returns {CatalogEntry | null} */
export function normalizeEntry(item) {
  const id = typeof item?.id === 'string' ? item.id.trim() : ''
  if (!id) return null
  const contextWindow = Number(item?.context_length ?? item?.context_window ?? item?.context ?? 0)
  const maxTokens = Number(item?.max_tokens ?? item?.max_output_tokens ?? 0)
  return {
    id,
    name: typeof item?.name === 'string' && item.name ? item.name : id,
    description: typeof item?.description === 'string' && item.description ? item.description : undefined,
    contextWindow: contextWindow > 0 ? contextWindow : 128_000,
    maxTokens: maxTokens > 0 ? Math.min(maxTokens, 32_768) : 8192,
    reasoning:
      item?.supports_reasoning === true || item?.reasoning === true || REASONING_HINT.test(id),
  }
}

/** 拿不到目录时唯一可用的条目。 */
export function fallbackEntry() {
  return {
    id: DEFAULT_MODEL_ID,
    name: DEFAULT_MODEL_ID,
    description: '目录不可用时的兜底模型',
    contextWindow: 128_000,
    maxTokens: 8192,
    reasoning: true,
  }
}

/**
 * @param {object} options
 * @param {{get: () => Promise<{key: string, deviceId: string, privateKey: import('node:crypto').KeyObject}>}} options.credentials
 * @param {number} [options.ttlMs]
 * @param {() => number} [options.now]
 */
export function createCatalog({ credentials, ttlMs = 5 * 60 * 1000, now = Date.now } = {}) {
  /** @type {CatalogEntry[] | null} */
  let cached = null
  let expiresAt = 0
  /** @type {Promise<CatalogEntry[]> | null} */
  let inflight = null

  async function load() {
    const creds = await credentials.get()
    const byId = await fetchModels({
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
    return entries
  }

  return {
    fallback: fallbackEntry,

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

    /** 已完成过一次加载就用缓存，否则用兜底条目；永远不抛。 */
    async bestEffort() {
      if (cached) return cached
      try {
        return await this.list()
      } catch {
        return [fallbackEntry()]
      }
    },

    clear() {
      cached = null
      expiresAt = 0
    },
  }
}
