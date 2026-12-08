/**
 * 插件自己的状态文件：`~/.dsh/croli-next/state.json`。
 *
 * 只存「会过期的东西」：Clerk 会话、网关 Key、设备 id（不给私钥）。
 * 写盘策略与官方客户端一致：先写同目录临时文件（0600）再 rename，避免半截 JSON。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'

/**
 * @typedef {object} CroliState
 * @property {number} version
 * @property {{accessToken?: string, refreshToken?: string, expiresAt?: number, uid?: string, importedAt?: number}} [session]
 * @property {{key?: string, baseUrl?: string, models?: string[], obtainedAt?: number}} [gateway]
 * @property {{deviceId?: string, checkedAt?: number}} [device]
 */

/** 默认状态文件路径（DSH 用户目录下，按插件名分目录）。 */
export function defaultStateFile() {
  const home = process.env.DSH_HOME ? String(process.env.DSH_HOME) : join(homedir(), '.dsh')
  return join(home, 'croli-next', 'state.json')
}

/** @returns {CroliState} */
function emptyState() {
  return { version: 1 }
}

export function createStore({ file = defaultStateFile(), now = Date.now } = {}) {
  /**
   * @returns {CroliState}
   */
  function load() {
    try {
      if (!existsSync(file)) return emptyState()
      const text = readFileSync(file, 'utf8')
      if (!text.trim()) return emptyState()
      const parsed = JSON.parse(text)
      if (!parsed || typeof parsed !== 'object') return emptyState()
      return { version: 1, ...parsed }
    } catch {
      // 文件坏了当空状态：凭据可以重新换，不能因为一个坏 JSON 打死插件
      return emptyState()
    }
  }

  /** @param {CroliState} state */
  function save(state) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const temp = `${file}.croli-next-${process.pid}-${randomUUID()}.tmp`
    const payload = JSON.stringify({ ...state, updatedAt: new Date(now()).toISOString() }, null, 2)
    writeFileSync(temp, payload, { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, file)
    return state
  }

  /**
   * 读-改-写。mutator 可以直接改传入对象。
   * @param {(state: CroliState) => void | CroliState} mutator
   * @returns {CroliState}
   */
  function update(mutator) {
    const state = load()
    const next = mutator(state) ?? state
    return save(next)
  }

  return {
    file,
    load,
    save,
    update,
    /** 清掉会话与网关 Key，保留设备 id。 */
    clearSession() {
      const state = load()
      delete state.session
      delete state.gateway
      return save(state)
    },
  }
}
