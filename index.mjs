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
 * @param {{stateFile?: string, autoCheckin?: boolean}} [config]
 */
export function apply(ctx, config = {}) {
  const logger = createLogger(ctx)

  const store = createStore({ file: config.stateFile || defaultStateFile() })
  const credentials = createCredentialManager({ store, log: logger })
  const catalog = createCatalog({ credentials, log: logger })
  const usage = createUsageService({ credentials, store, log: logger })
  const adapter = createCroliAdapter({
    credentials,
    catalog,
    log: logger,
    onChatDone: ({ model }) => {
      // 副链路在后台跑，绝不阻塞对话
      void usage.afterChatCompleted({ model, autoCheckin: config.autoCheckin !== false })
    },
  })

  const disposers = []

  // 1) llm provider
  try {
    const handle = ctx.llm.registerAdapter([PROVIDER_ID], adapter)
    if (handle && typeof handle.dispose === 'function') disposers.push(() => handle.dispose())
    logger('info', `已注册 provider「${PROVIDER_ID}」`)
  } catch (error) {
    logger('error', `注册 provider 失败：${error?.message ?? error}`)
  }

  // 2) tools（宿主只吃无损 JSON，这里统一把 undefined/NaN 洗掉）
  for (const definition of buildTools({ credentials, usage, catalog, log: logger })) {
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
    registerRoutes({ webServer: ctx.webServer, credentials, usage, log: logger })
  } catch (error) {
    logger('warn', `注册 Web API 失败：${error?.message ?? error}`)
  }

  ctx.on?.('dispose', () => {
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
