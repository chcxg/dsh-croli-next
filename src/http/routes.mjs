/**
 * Web API：给 client 侧的 chip / 面板读数据用。
 *
 * 路径都在 `/dsh-croli-next/api/*` 下，同源 fetch 即可；宿主本身不鉴权，所以这里只读
 * 本进程状态，不代理任意上游请求，避免变成 SSRF 口子。
 */

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {any} value
 */
function json(res, status, value) {
  const text = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<any>}
 */
async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 64 * 1024) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  return JSON.parse(text)
}

/**
 * @param {object} deps
 * @param {{register: (route: any) => void}} deps.webServer
 * @param {ReturnType<import('../credentials/manager.mjs').createCredentialManager>} deps.credentials
 * @param {ReturnType<import('../dsh/usage.mjs').createUsageService>} deps.usage
 * @param {(level: string, message: string) => void} deps.log
 * @param {() => Promise<any>} [deps.diag] 宿主 llm 注册表的实时快照（排障用）
 */
export function registerRoutes({ webServer, credentials, usage, log, diag }) {
  const routes = [
    {
      kind: 'exact',
      path: '/dsh-croli-next/api/status',
      handler: wrap(async (req, res) => json(res, 200, await credentials.status())),
    },
    {
      kind: 'exact',
      path: '/dsh-croli-next/api/credits',
      handler: wrap(async (req, res) => {
        const chip = await usage.chip({ force: req.url?.includes('force=1') })
        json(res, 200, chip)
      }),
    },
    {
      kind: 'exact',
      path: '/dsh-croli-next/api/tasks',
      handler: wrap(async (req, res) => json(res, 200, await usage.tasks())),
    },
    {
      kind: 'exact',
      path: '/dsh-croli-next/api/login',
      handler: wrap(async (req, res) => {
        const body = await readJson(req)
        const result = await credentials.login({
          refreshToken: typeof body.refreshToken === 'string' ? body.refreshToken : '',
          accessToken: typeof body.accessToken === 'string' ? body.accessToken : '',
        })
        usage.invalidate()
        json(res, 200, { ok: true, source: result.source, uid: result.uid })
      }),
    },
    {
      kind: 'exact',
      path: '/dsh-croli-next/api/logout',
      handler: wrap(async (req, res) => {
        credentials.logout()
        usage.invalidate()
        json(res, 200, { ok: true })
      }),
    },
    {
      kind: 'exact',
      path: '/dsh-croli-next/api/checkin',
      handler: wrap(async (req, res) => {
        const result = await usage.runCheckin({ force: true })
        json(res, 200, result)
      }),
    },
    {
      kind: 'exact',
      path: '/dsh-croli-next/api/invite',
      handler: wrap(async (req, res) => json(res, 200, await usage.invite())),
    },
    {
      kind: 'exact',
      path: '/dsh-croli-next/api/diag',
      handler: wrap(async (req, res) => {
        if (typeof diag !== 'function') {
          json(res, 200, { ok: false, error: 'diag 不可用' })
          return
        }
        json(res, 200, await diag())
      }),
    },
  ]

  for (const route of routes) {
    try {
      webServer.register(route)
    } catch (error) {
      log('warn', `注册路由 ${route.path} 失败：${error?.message ?? error}`)
    }
  }
  return routes.map((route) => route.path)
}

/**
 * 把 handler 包成「永不把异常抛给宿主」的形态。
 * @param {(req: any, res: any) => Promise<void>} handler
 */
function wrap(handler) {
  return (req, res) => {
    if (!isLoopback(req)) {
      json(res, 403, { ok: false, error: '仅允许本机访问' })
      return
    }
    handler(req, res).catch((error) => {
      try {
        json(res, 500, { ok: false, error: String(error?.message ?? error) })
      } catch {
        // 响应已经发出去就没什么可做的了
      }
    })
  }
}

/**
 * 这些接口会读本机凭据，宿主若被配置成对外监听也必须拒绝外网来源。
 * 拿不到 remoteAddress（测试 / 反向代理）时保持原有行为。
 * @param {any} req
 */
function isLoopback(req) {
  const address = req?.socket?.remoteAddress
  if (!address) return true
  return address === '::1' || address === '127.0.0.1' || address === '::ffff:127.0.0.1'
}
