/**
 * Web 接口的访问边界：这些路由会读本机凭据，非本机来源必须拒绝。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { registerRoutes } from '../src/http/routes.mjs'

/** @returns {any} */
function fakeServer() {
  /** @type {Map<string, Function>} */
  const handlers = new Map()
  return {
    register(route) {
      handlers.set(route.path, route.handler)
    },
    handler(path) {
      return handlers.get(path)
    },
  }
}

function fakeRes() {
  return {
    status: 0,
    body: '',
    writeHead(status) {
      this.status = status
    },
    end(body) {
      this.body = body ?? ''
    },
  }
}

const CLOUD = { socket: { remoteAddress: '10.1.2.3' }, url: '/' }
const LOCAL = { socket: { remoteAddress: '127.0.0.1' }, url: '/' }
const LOCAL_V6 = { socket: { remoteAddress: '::ffff:127.0.0.1' }, url: '/' }

function setup() {
  const server = fakeServer()
  registerRoutes({
    webServer: server,
    credentials: { status: async () => ({ loggedIn: true }) },
    usage: {
      chip: async () => ({ balance: 1 }),
      tasks: async () => ({ tasks: [] }),
      invite: async () => ({ code: 'x' }),
    },
    log: () => {},
  })
  return server
}

test('routes: 非本机来源返回 403', async () => {
  const handler = setup().handler('/dsh-croli-next/api/status')
  const res = fakeRes()
  await handler(CLOUD, res)
  assert.equal(res.status, 403)
  assert.match(res.body, /仅允许本机访问/)
})

test('routes: 本机来源（含 IPv4 映射地址）正常放行', async () => {
  const handler = setup().handler('/dsh-croli-next/api/status')
  for (const req of [LOCAL, LOCAL_V6]) {
    const res = fakeRes()
    await handler(req, res)
    assert.equal(res.status, 200)
    assert.match(res.body, /loggedIn/)
  }
})

test('routes: 拿不到 remoteAddress 时保持原有行为', async () => {
  const handler = setup().handler('/dsh-croli-next/api/status')
  const res = fakeRes()
  await handler({ url: '/' }, res)
  assert.equal(res.status, 200)
})
