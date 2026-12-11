/**
 * 工具注册：把插件能力暴露成模型可调用的 tool。
 *
 * 约定：execute 返回 JSON 值（对象），render 负责给人看的文本。
 * 参数一律用 `parameters`（不是 inputSchema），`output.schema` 必填，否则宿主直接 TypeError。
 */

/** 文本输出：render 产出一个 text 块。 */
function textOutput(schema = { type: 'object', additionalProperties: true }) {
  return {
    schema,
    /** @param {any} _args @param {any} value */
    render(_args, value) {
      if (typeof value === 'string') return [{ type: 'text', text: value }]
      return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
    },
  }
}

/**
 * 宿主只接受「无损 JSON」：`undefined` / `NaN` 会让整次工具调用报
 * `returned invalid output: value is not lossless JSON`，所以返回值统一过一遍 JSON。
 */
export function pruneJson(value) {
  if (value === undefined) return null
  return JSON.parse(JSON.stringify(value))
}

/**
 * @param {object} deps
 * @param {ReturnType<import('../credentials/manager.mjs').createCredentialManager>} deps.credentials
 * @param {ReturnType<import('../dsh/usage.mjs').createUsageService>} deps.usage
 * @param {ReturnType<typeof import('../dsh/catalog.mjs').createCatalog>} deps.catalog
 * @param {(level: string, message: string) => void} deps.log
 * @param {() => string[]} [deps.host] 宿主 llm 注册表里的 provider id 列表
 * @returns {any[]} 工具定义数组
 */
export function buildTools({ credentials, usage, catalog, log, host }) {
  const tools = []

  tools.push({
    name: 'croli_status',
    description:
      '查看 Croli 免费模型的接入状态：登录态是否有效、设备凭据是否可读、网关 Key 是否已换到、当前积分余额。排障时先调这个。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: textOutput(),
    async execute() {
      const status = await credentials.status()
      const chip = await usage.chip({ force: true })
      return {
        signedIn: status.signedIn,
        sessionExpiresAt: status.sessionExpiresAt ? new Date(status.sessionExpiresAt).toISOString() : '',
        sessionExpired: status.sessionExpired,
        deviceReady: status.deviceReady,
        deviceId: status.deviceId ? `${status.deviceId.slice(0, 12)}…` : '',
        keyPresent: status.keyPresent,
        baseUrl: status.baseUrl,
        balance: chip.balance,
        trialActive: chip.trial?.active ?? false,
        usageError: chip.error || undefined,
        hostProviders: typeof host === 'function' ? host() : undefined,
      }
    },
  })

  tools.push({
    name: 'croli_login',
    description:
      '导入 Croli 登录态。不带参数时读官方客户端的 %APPDATA%\\croli\\auth.json；也可以直接传 refresh_token 或 access_token。用户说「登录 / 导入账号 / 连不上」时调用。',
    parameters: {
      type: 'object',
      properties: {
        refreshToken: { type: 'string', description: 'Clerk 的 opaque refresh_token（可选）' },
        accessToken: { type: 'string', description: 'Clerk 的 JWT access_token（可选，一般不需要）' },
      },
      additionalProperties: false,
    },
    output: textOutput(),
    async execute(args = {}) {
      const result = await credentials.login({
        refreshToken: typeof args.refreshToken === 'string' ? args.refreshToken : '',
        accessToken: typeof args.accessToken === 'string' ? args.accessToken : '',
      })
      usage.invalidate()
      return {
        ok: true,
        source: result.source,
        uid: result.uid,
        expiresAt: result.expiresAt ? new Date(result.expiresAt).toISOString() : '',
        next: '现在可以正常对话了；额度与签到信息会显示在输入框旁的 chip 里。',
      }
    },
  })

  tools.push({
    name: 'croli_credits',
    description: '查看 Croli 积分余额、今日免费额度用量，以及每日任务（签到 / 首次对话）的完成情况。只读，不会触发签到。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: textOutput(),
    async execute() {
      const chip = await usage.chip({ force: true })
      let taskView = { enabled: false, tasks: [] }
      try {
        taskView = await usage.tasks()
      } catch (error) {
        log('warn', `读取任务失败：${error?.message ?? error}`)
      }
      return {
        balance: chip.balance,
        trial: chip.trial,
        usageError: chip.error || undefined,
        tasksEnabled: taskView.enabled,
        tasks: taskView.tasks,
      }
    },
  })

  tools.push({
    name: 'croli_checkin',
    description:
      '执行 Croli 每日签到（有副作用：真的会发积分；同一天重复调用会被上游判为已签到）。用户说「签到 / 领积分」时调用。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: textOutput(),
    async execute() {
      const result = await usage.runCheckin({ force: true })
      usage.invalidate()
      return result
    },
  })

  tools.push({
    name: 'croli_invite',
    description: '查看 Croli 邀请码、分享链接与邀请奖励进度（只读，不会轮换邀请码）。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: textOutput(),
    async execute() {
      return usage.invite()
    },
  })

  tools.push({
    name: 'croli_models',
    description: '列出 Croli 网关当前给出的模型 id（来自 /v1/models，失败时给出兜底模型）。用户问「能用哪些模型」时调用。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: textOutput(),
    async execute() {
      const entries = await catalog.list({ force: true })
      return {
        count: entries.length,
        models: entries.map((entry) => ({
          id: entry.id,
          contextWindow: entry.contextWindow,
          reasoning: entry.reasoning,
        })),
      }
    },
  })

  return tools
}
