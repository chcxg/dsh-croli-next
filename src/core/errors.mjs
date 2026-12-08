/**
 * 错误分层。DSH 侧只需要知道「这条错误要不要用户动手 / 能不能自动重试」。
 *
 * - CredentialError：凭据问题，必须用户动手（装客户端 / 重登 / 重新导入）。
 * - UpstreamError  ：上游问题，按 retryable 决定是否退避重试。
 * - ProtocolError  ：我们解析不了（形状变了），不重试，记日志上报。
 */

export class CroliError extends Error {
  /** @param {string} code 机器可读错误码 */
  constructor(code, message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined)
    this.name = 'CroliError'
    this.code = code
  }
}

export class CredentialError extends CroliError {
  /**
   * @param {string} code 例如 device_credential_missing / session_expired / key_rejected
   * @param {string} message 面向用户的说明（要能直接贴进 UI）
   */
  constructor(code, message, options = {}) {
    super(code, message, options)
    this.name = 'CredentialError'
    this.needsUserAction = options.needsUserAction ?? true
  }
}

export class UpstreamError extends CroliError {
  /**
   * @param {string} code upstream_error / rate_limited / quota_exhausted / gateway_down …
   * @param {string} message
   * @param {{status?: number, retryable?: boolean, retryAfterMs?: number, body?: string}} options
   */
  constructor(code, message, options = {}) {
    super(code, message, options)
    this.name = 'UpstreamError'
    this.status = options.status ?? 0
    this.retryable = options.retryable ?? false
    this.retryAfterMs = options.retryAfterMs ?? 0
    this.body = options.body ?? ''
  }
}

export class ProtocolError extends CroliError {
  constructor(code, message, options = {}) {
    super(code, message, options)
    this.name = 'ProtocolError'
  }
}

/** @param {unknown} error */
export function isRetryable(error) {
  return error instanceof UpstreamError && error.retryable === true
}

/** @param {unknown} error */
export function describe(error) {
  if (error instanceof CroliError) return `${error.code}: ${error.message}`
  if (error instanceof Error) return `${error.name}: ${error.message}`
  return String(error)
}
