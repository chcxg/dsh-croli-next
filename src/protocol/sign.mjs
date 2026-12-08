/**
 * 设备签名。协议里最容易写错的一段，逐字节照规格实现：
 *
 *   canonical = 六行、LF 连接、末尾不加换行：
 *     <METHOD 大写>
 *     <pathname，不含 query>
 *     <timestamp，Unix 秒>
 *     <nonce，16 字节的 32 位小写 hex>
 *     <sha256(原始 body 字节) 小写 hex>
 *     <sha256(csk_ 字符串 UTF-8 字节) 小写 hex>
 *   signature = base64url(ECDSA-P256/SHA-256 DER)
 *
 * 传的 body 必须是**实际发出去的字节**：不要在这里重新序列化 JSON。
 */

import { createHash, randomBytes, sign, createPublicKey } from 'node:crypto'

/**
 * @param {object} parts
 * @param {string} parts.method HTTP 方法（大小写不敏感，签之前统一大写）
 * @param {string} parts.pathname 只取 pathname，不含 query
 * @param {number|string} parts.timestamp Unix 秒
 * @param {string} parts.nonce 32 位小写 hex
 * @param {string} parts.bodyHash body 的 sha256 hex
 * @param {string} parts.keyHash csk_ 的 sha256 hex
 * @returns {string}
 */
export function canonicalString(parts) {
  return [
    String(parts.method).toUpperCase(),
    parts.pathname,
    String(parts.timestamp),
    parts.nonce,
    parts.bodyHash,
    parts.keyHash,
  ].join('\n')
}

/**
 * 对一个请求生成四个签名头。
 *
 * @param {object} options
 * @param {string} options.method
 * @param {string} options.url 完整地址；只有 pathname 进签名
 * @param {string | Buffer | null | undefined} options.body 实际发送的字节
 * @param {string} options.key csk_ 网关 Key（不带 "Bearer "）
 * @param {string} options.deviceId
 * @param {import('node:crypto').KeyObject} options.privateKey P-256 私钥
 * @param {number} [options.now] 毫秒时间戳，测试注入
 * @param {string} [options.nonce] 注入 nonce，测试用
 * @returns {Record<string, string>}
 */
export function signRequest(options) {
  const { method, url, body, key, deviceId, privateKey } = options
  const timestamp = Math.floor((options.now ?? Date.now()) / 1000)
  const nonce = options.nonce ?? randomNonce()
  const path = pathnameOf(url)
  const canonical = canonicalString({
    method,
    pathname: path,
    timestamp,
    nonce,
    bodyHash: hashHex(bodyBuffer(body)),
    keyHash: hashHex(Buffer.from(key, 'utf8')),
  })

  return {
    'x-croli-device-id': deviceId,
    'x-croli-timestamp': String(timestamp),
    'x-croli-nonce': nonce,
    'x-croli-signature': signCanonical(canonical, privateKey),
  }
}

/**
 * @param {string} canonical
 * @param {import('node:crypto').KeyObject} privateKey
 * @returns {string} base64url（无 padding）
 */
export function signCanonical(canonical, privateKey) {
  const der = sign('sha256', Buffer.from(canonical, 'utf8'), { key: privateKey, dsaEncoding: 'der' })
  return der.toString('base64url')
}

/**
 * device_id = hex(sha256(0x04 || X || Y))，公钥未压缩点。
 *
 * @param {import('node:crypto').KeyObject} publicKey
 * @returns {string} 64 位小写 hex
 */
export function deriveDeviceId(publicKey) {
  const jwk = publicKey.export({ format: 'jwk' })
  if (!jwk.x || !jwk.y) throw new Error('公钥不是 EC 点，无法推导 device_id')
  const x = Buffer.from(jwk.x, 'base64url')
  const y = Buffer.from(jwk.y, 'base64url')
  return hashHex(Buffer.concat([Buffer.from([0x04]), x, y]))
}

/**
 * 从私钥拿到 device_id。
 * @param {import('node:crypto').KeyObject} privateKey
 */
export function deviceIdOf(privateKey) {
  return deriveDeviceId(createPublicKey(privateKey))
}

/** @returns {string} 16 字节随机 → 32 位小写 hex */
export function randomNonce() {
  return randomBytes(16).toString('hex')
}

/** @param {string | Buffer | null | undefined} body */
export function bodyBuffer(body) {
  if (body == null) return Buffer.alloc(0)
  return Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8')
}

/** @param {Buffer} buffer */
export function hashHex(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

/**
 * 取 pathname；不合法时退回原串，避免因为签名把请求整个打死。
 * @param {string} url
 */
export function pathnameOf(url) {
  try {
    return new URL(url).pathname
  } catch {
    const withoutQuery = String(url).split('#')[0].split('?')[0]
    const match = /^[a-z]+:\/\/[^/]+(\/.*)$/i.exec(withoutQuery)
    return match ? match[1] : withoutQuery
  }
}
