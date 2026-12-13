/**
 * 插件入口：注册 llm provider、工具和 Web API。
 *
 * 设计取舍：
 * - 只依赖宿主注入的 `llm` / `tools` / `webServer` 三个服务，任何一项缺失都降级而不是崩；
 * - 注册失败只记日志（同 provider 被占用时不能把整个 DSH 拖下水）；
 * - 不做模块顶层副作用：所有 I/O 都发生在 `apply` 之后。
 */

import { createStore, defaultStateFile } from './src/credentials/store.mjs'
import { createCredentialManager } from './src/credentials/manager.mjs'
import { createCatalog } from './src/dsh/catalog.mjs'
import { createCroliAdapter, PROVIDER_ID } from './src/dsh/adapter.mjs'
import { createUsageService } from './src/dsh/usage.mjs'
import { buildTools, pruneJson } from './src/tools/index.mjs'
import { registerRoutes } from './src/http/routes.mjs'

export const name = 'dsh-croli-next'
export const inject = ['llm', 'tools', 'webServer']

/**
 * @param {any} ctx
 * @param {{stateFile?: string, autoCheckin?: boolean, checkinIntervalMs?: number}} [config]
 */
export function apply(ctx, config = {}) {
  const logger = createLogger(ctx)

  const store = createStore({ file: config.stateFile || defaultStateFile() })
  const credentials = createCredentialManager({ store, log: logger })
  const catalog = createCatalog({ credentials, store })
  const usage = createUsageService({ credentials, store, log: logger })
  const adapter = createCroliAdapter({
    credentials,
    catalog,
    log: logger,
    // attachments 是可选服务：没有它图片会退化成占位文本，对话本身不受影响
    resolveAttachments: () => {
      try {
        return ctx.get?.('attachments') ?? null
      } catch {
        return null
      }
    },
    onChatDone: ({ model }) => {
      // 副链路在后台跑，绝不阻塞对话
      void usage.afterChatCompleted({ model, autoCheckin: config.autoCheckin !== false })
    },
  })

  const disposers = []
  /** @type {{step: string, message: string}[]} 注册阶段的失败，diag 路由会原样吐出来 */
  const applyErrors = []

  // 每日补签不依赖「有没有用 croli 模型」：只要 DSH 今天开着，定时器就会补一次。
  const stopCheckinTimer = startDailyCheckin(usage, {
    enabled: config.autoCheckin !== false,
    intervalMs: normalizeInterval(config.checkinIntervalMs),
    log: logger,
  })

  // 1) llm provider
  try {
    const handle = ctx.llm.registerAdapter([PROVIDER_ID], adapter)
    if (handle && typeof handle.dispose === 'function') disposers.push(() => handle.dispose())
    logger('info', `已注册 provider「${PROVIDER_ID}」`)
  } catch (error) {
    applyErrors.push({ step: 'llm.registerAdapter', message: String(error?.message ?? error) })
    logger('error', `注册 provider 失败：${error?.message ?? error}`)
  }

  // 后台预热目录：GUI 打开模型选择器时会调 listModels/resolveModel，
  // 第一次要读设备密钥 + 走一次 relay（~2s），预热后展开就是即时的。
  void catalog.list().catch((error) => {
    logger('warn', `预热模型目录失败：${error?.message ?? error}`)
  })

  // 2) tools（宿主只吃无损 JSON，这里统一把 undefined/NaN 洗掉）
  for (const definition of buildTools({
    credentials,
    usage,
    catalog,
    log: logger,
    host: () => listHostProviders(ctx),
  })) {
    try {
      const original = definition.execute
      ctx.tools.register({
        ...definition,
        /** @param {any} args @param {any} exec @returns {Promise<any>} */
        async execute(args, exec) {
          return pruneJson(await original.call(definition, args, exec))
        },
      })
    } catch (error) {
      logger('warn', `注册工具 ${definition.name} 失败：${error?.message ?? error}`)
    }
  }

  // 3) Web API（client 侧的 chip 读这里）
  try {
    registerRoutes({
      webServer: ctx.webServer,
      credentials,
      usage,
      log: logger,
      diag: () => buildHostDiag(ctx, applyErrors),
    })
  } catch (error) {
    logger('warn', `注册 Web API 失败：${error?.message ?? error}`)
  }

  ctx.on?.('dispose', () => {
    stopCheckinTimer()
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // 卸载阶段的异常没有接收方，忽略
      }
    }
  })
}

/**
 * 补签间隔（分钟）：小于 5 按 5 算，未配置按 30 分钟，最大 1 天。
 * @param {unknown} value
 */
function normalizeInterval(value) {
  const minutes = Number(value)
  if (!Number.isFinite(minutes) || minutes <= 0) return 30 * 60 * 1000
  return Math.min(Math.max(minutes, 5), 24 * 60) * 60 * 1000
}

/**
 * 定时补签。`afterChatCompleted` 本身是幂等的：今天签过就在本地状态里直接返回，
 * 不发网络请求，所以高频调用只花一次本地读。
 *
 * 局限说明：这依赖 DSH 进程活着。整天没开机、或者 DSH 从早到晚没启动，
 * 那天就不会补签 —— 想连这个也覆盖，只能交给系统级计划任务（见 README）。
 *
 * @param {{afterChatCompleted: (options?: {autoCheckin?: boolean}) => void}} usage
 * @param {{enabled: boolean, intervalMs: number, log: (level: string, message: string) => void}} options
 * @returns {() => void} 停止定时器
 */
export function startDailyCheckin(usage, { enabled, intervalMs, log }) {
  if (!enabled) {
    log('info', '自动签到已关闭（config.autoCheckin = false）')
    return () => {}
  }
  let stopped = false
  /** 启动后先给宿主 10 秒缓冲，再补第一次，避免和别的插件抢启动时的网络 */
  const first = setTimeout(() => {
    if (!stopped) usage.afterChatCompleted({ autoCheckin: true })
  }, 10_000)
  first.unref?.()
  const interval = setInterval(() => {
    if (!stopped) usage.afterChatCompleted({ autoCheckin: true })
  }, intervalMs)
  interval.unref?.()
  log('info', `自动签到已启用：每 ${Math.round(intervalMs / 60_000)} 分钟检查一次，今天没签就补`)
  return () => {
    stopped = true
    clearTimeout(first)
    clearInterval(interval)
  }
}

/**
 * 宿主当前注册了哪些 llm provider —— 用来回答「插件明明激活了，为什么
 * GUI 模型列表里看不到」这类问题（probe 结果直接吐在 croli_status 里）。
 * @param {any} ctx
 * @returns {string[]}
 */
export function listHostProviders(ctx) {
  try {
    const providers = ctx.llm?.listProviders?.() ?? []
    return providers.map((provider) => provider?.id).filter((id) => typeof id === 'string' && id)
  } catch {
    return []
  }
}

/**
 * 宿主 llm 注册表的实时快照：provider 列表 + 每个 provider 的模型 + resolve 结果。
 * 只回答「宿主有没有认出这个 provider」，不碰网络之外的任何东西。
 * @param {any} ctx
 * @param {{step: string, message: string}[]} [applyErrors]
 */
async function buildHostDiag(ctx, applyErrors = []) {
  const providers = listHostProviders(ctx)
  /** @type {Record<string, string[]>} */
  const models = {}
  /** @type {Record<string, string>} */
  const errors = {}
  /** @type {Record<string, string>} */
  const resolved = {}
  for (const provider of providers) {
    try {
      const list = await ctx.llm.listModels(provider)
      models[provider] = list.map((model) => model.id)
      for (const model of list.slice(0, 1)) {
        try {
          const info = await ctx.llm.resolveModelInfo(provider, model.id)
          resolved[provider] = `${info.name} | ctx=${info.context?.contextWindow ?? '-'} | max=${info.defaultMaxTokens ?? '-'}`
        } catch (error) {
          resolved[provider] = `ERR ${error?.message ?? error}`
        }
      }
    } catch (error) {
      errors[provider] = String(error?.message ?? error)
    }
  }
  return { providers, models, errors, resolved, applyErrors }
}

/**
 * 尽量用宿主 logger；拿不到就退回到 console，保证排障时一定有输出。
 * @param {any} ctx
 */
function createLogger(ctx) {
  /** @type {any} */
  let target = null
  try {
    target = typeof ctx.logger === 'function' ? ctx.logger('dsh-croli-next') : ctx.logger
  } catch {
    target = null
  }
  if (target && typeof target.warn === 'function') {
    return (level, message) => {
      const method = typeof target[level] === 'function' ? target[level] : target.info
      try {
        method.call(target, message)
      } catch {
        console.error(`[dsh-croli-next] ${level}: ${message}`)
      }
    }
  }
  return (level, message) => {
    const line = `[dsh-croli-next] ${level}: ${message}`
    if (level === 'error') console.error(line)
    else if (level === 'warn') console.warn(line)
    else console.log(line)
  }
}
