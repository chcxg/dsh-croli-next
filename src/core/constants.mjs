/**
 * 协议层常量。所有 URL / UA / 凭据名都集中在这里，方便上游变动时一处改。
 *
 * 取值依据：Croli 网关实测（2026-12）；UA 必须与官方客户端一致才能过鉴权。
 */

/** 免费池网关基址（OpenAI Chat-Completions 兼容）。 */
export const BASE_URL = 'https://ds.croli.net/v1'

/** relay：用 Clerk JWT 换 csk_ 网关 Key。 */
export const RELAY_URL = 'https://api.croli.net/relay/api/relay/search'

/** 额度接口基址（JWT）。 */
export const CREDITS_URL = 'https://ds.croli.net/credits/v1'

/** Clerk 公共客户端（无 secret，无 PKCE）。 */
export const CLERK_TOKEN_URL = 'https://clerk.croli.net/oauth/token'
export const CLERK_CLIENT_ID = 'znV4SkcUsY1AektQ'

/** Windows 凭据管理器里官方客户端注册的设备私钥。 */
export const DEVICE_CREDENTIAL_TARGET = 'secret:free-device-key.croli'

/**
 * 上游按 UA 判客户端：产品串（curl/x.y）会被当成第三方客户端拒掉
 * （403 `{"error_code":"TM.00000001"}`）。必须用官方客户端同一串。
 */
export const OFFICIAL_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0'

/** 各接口超时（毫秒）。 */
export const TIMEOUTS = {
  relay: 30_000,
  credits: 30_000,
  ops: 30_000,
  models: 30_000,
  /**
   * 流式对话的空闲上限：从「最后一个字节」算起。实测 DeepSeek 在长上下文里
   * 单次思考可能憋 1 分钟以上不出任何字节，90s 会误杀（宿主再重试就是「卡住」）。
   */
  chatIdle: 180_000,
  /** 单次流式对话的总上限，超了才真的放弃。 */
  chatTotal: 900_000,
  deviceKey: 20_000,
}

/**
 * 刷新提前量：新会话实测 24 小时有效，提前 6 小时续期。
 */
export const REFRESH_LEAD_MS = 6 * 60 * 60 * 1000

/** 上一条流式响应的事件流上限。 */
export const MAX_STREAM_BYTES = 32 * 1024 * 1024

/**
 * 目录拿不到时用来兜底的模型 id。只在「没凭据/网关抖」时出现，
 * 真实列表以 `GET /v1/models` 为准（用户可以在 model 选择器里改）。
 */
export const DEFAULT_MODEL_ID = 'gpt-5.6-luna'

/** 请求签名需要的四个头。 */
export const SIGNATURE_HEADERS = [
  'x-croli-device-id',
  'x-croli-timestamp',
  'x-croli-nonce',
  'x-croli-signature',
]
