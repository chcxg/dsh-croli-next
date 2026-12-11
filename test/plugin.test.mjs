import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply, name, inject, startDailyCheckin } from '../index.mjs'

function fakeContext() {
  /** @type {any[]} */
  const adapters = []
  /** @type {any[]} */
  const tools = []
  /** @type {any[]} */
  const routes = []
  /** @type {string[]} */
  const logs = []
  const ctx = {
    logger: () => ({
      info: (m) => logs.push(`info:${m}`),
      warn: (m) => logs.push(`warn:${m}`),
      error: (m) => logs.push(`error:${m}`),
    }),
    llm: {
      registerAdapter(providers, adapter) {
        adapters.push({ providers, adapter })
        return { dispose() {}, replace() {} }
      },
    },
    tools: {
      register(definition) {
        if (tools.some((tool) => tool.name === definition.name)) throw new Error('duplicate tool')
        tools.push(definition)
      },
    },
    webServer: {
      register(route) {
        routes.push(route)
      },
    },
    on() {},
  }
  return { ctx, adapters, tools, routes, logs }
}

test('plugin: 声明与包名一致，注入三个服务', () => {
  assert.equal(name, 'dsh-croli-next')
  assert.deepEqual([...inject].sort(), ['llm', 'tools', 'webServer'])
})

test('plugin: apply 注册 1 个 adapter、6 个工具、8 条路由', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'croli-plugin-'))
  const { ctx, adapters, tools, routes, logs } = fakeContext()
  apply(ctx, { stateFile: join(dir, 'state.json') })

  assert.equal(adapters.length, 1)
  assert.deepEqual(adapters[0].providers, ['croli-next'])
  assert.equal(adapters[0].adapter.providerInfo('croli-next').id, 'croli-next')

  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    ['croli_checkin', 'croli_credits', 'croli_invite', 'croli_login', 'croli_models', 'croli_status'],
  )
  for (const tool of tools) {
    assert.ok(tool.description.length > 10, `${tool.name} 缺少描述`)
    assert.equal(typeof tool.parameters, 'object')
    assert.equal(typeof tool.execute, 'function')
    assert.equal(typeof tool.output?.schema, 'object', `${tool.name} 缺少 output.schema`)
    assert.equal(typeof tool.output?.render, 'function', `${tool.name} 缺少 output.render`)
  }

  assert.deepEqual(
    routes.map((route) => route.path).sort(),
    [
      '/dsh-croli-next/api/checkin',
      '/dsh-croli-next/api/credits',
      '/dsh-croli-next/api/diag',
      '/dsh-croli-next/api/invite',
      '/dsh-croli-next/api/login',
      '/dsh-croli-next/api/logout',
      '/dsh-croli-next/api/status',
      '/dsh-croli-next/api/tasks',
    ],
  )
  assert.ok(!logs.some((line) => line.startsWith('error:')), `不应出现错误日志：${logs.join(' / ')}`)
})

test('plugin: 宿主重复注册时降级为日志而不是抛错', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'croli-plugin-'))
  const { ctx, logs } = fakeContext()
  ctx.llm.registerAdapter = () => {
    throw new Error('DUPLICATE_ADAPTER')
  }
  ctx.tools.register = () => {
    throw new Error('duplicate tool')
  }
  ctx.webServer.register = () => {
    throw new Error('duplicate route')
  }
  assert.doesNotThrow(() => apply(ctx, { stateFile: join(dir, 'state.json') }))
  assert.ok(logs.some((line) => line.startsWith('error:')), '应当记录 provider 注册失败')
  assert.ok(logs.some((line) => line.includes('注册工具')), '应当记录工具注册失败')
})

test('plugin: 定时补签周期性触发，stop 后不再调用；关掉时一次都不调', async () => {
  let calls = 0
  const usage = {
    afterChatCompleted: () => {
      calls += 1
    },
  }
  const stop = startDailyCheckin(usage, { enabled: true, intervalMs: 15, log: () => {} })
  await new Promise((resolve) => setTimeout(resolve, 90))
  const seen = calls
  assert.ok(seen >= 2, `期望至少触发 2 次，实际 ${seen}`)
  stop()
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(calls, seen, 'stop 之后不应再触发')

  const disabled = startDailyCheckin(usage, { enabled: false, intervalMs: 15, log: () => {} })
  disabled()
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(calls, seen, '关闭时不应触发')
})

test('manifest: 包声明能满足宿主加载约定', async () => {
  const root = new URL('..', import.meta.url)
  const pkg = JSON.parse(await readFile(new URL('package.json', root), 'utf8'))

  assert.equal(pkg.name, 'dsh-croli-next')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.main, 'index.mjs')
  assert.equal(pkg.exports['.'], './index.mjs')

  // client bundle：id 必须等于包名，且必须声明 exports["./client"]
  assert.equal(pkg.exports['./client'], './client.js')
  assert.equal(pkg.dsh.client.platform, 'web')
  const client = await readFile(new URL('client.js', root), 'utf8')
  assert.match(client, /window\.__ModuleLoader__\.load\(\{/)
  assert.match(client, new RegExp(`id: '${pkg.name}'`))

  // bundle patch：insert 的 id/name 都要写包名，否则宿主报 Cannot find package
  assert.equal(pkg.dsh.bundle.patch, 'cordis.patch.yml')
  const patch = await readFile(new URL('cordis.patch.yml', root), 'utf8')
  assert.match(patch, new RegExp(`name: ${pkg.name}`))
  assert.match(patch, new RegExp(`id: ${pkg.name}`))

  // icon 有上限（256KiB）
  const icon = await readFile(new URL(pkg.icon, root))
  assert.ok(icon.byteLength > 0 && icon.byteLength <= 256 * 1024)
})

