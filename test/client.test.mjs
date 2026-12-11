/**
 * client.js 的冒烟测试：它不能像普通模块那样 import（是给宿主的 IIFE），
 * 所以这里用 vm 跑一遍，验证「注册了两个槽位」以及「组件能渲染出结构、不抛异常」。
 * 真浏览器渲染要等宿主重启，这里能挡住的是拼写错误、槽位名写错、组件内部引用错。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

function makeReact() {
  const created = []
  const React = {
    createElement(type, props, ...children) {
      const element = { type, props: props ?? {}, children }
      created.push(element)
      return element
    },
    Fragment: Symbol('Fragment'),
    useState: (initial) => [initial, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
  }
  return { React, created }
}

function loadClient() {
  let captured = null
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(config) {
          captured = config
        },
      },
    },
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    navigator: { clipboard: { writeText: async () => {} } },
    URL,
  }
  vm.createContext(sandbox)
  vm.runInContext(SOURCE, sandbox, { filename: 'client.js' })
  return captured
}

test('client: 注册 id 与包名一致，并暴露 apply', () => {
  const config = loadClient()
  assert.ok(config, 'ModuleLoader.load 没被调用')
  assert.equal(config.id, 'dsh-croli-next')
  const { React } = makeReact()
  const module = config.factory((id) => {
    assert.equal(id, 'react')
    return React
  })
  assert.equal(typeof module.apply, 'function')
  assert.deepEqual([...module.inject], ['slots'])
})

test('client: apply 往 input.left 与 settings.section 各注入一个条目', () => {
  const config = loadClient()
  const { React } = makeReact()
  const module = config.factory(() => React)

  const registered = []
  const slots = {
    inject(name, factory) {
      factory(this)
      return name
    },
    register(options, provider) {
      registered.push({ options, provider })
      return options
    },
  }
  module.apply({ slots })

  assert.deepEqual(
    registered.map((item) => item.options.name),
    ['conversation.input.left', 'settings.section'],
  )
  const account = registered.find((item) => item.options.name === 'settings.section')
  assert.equal(account.options.id, 'croli-next-account')
  assert.equal(account.options.label, 'Croli 账户')
  assert.equal(typeof account.provider, 'function')
})

test('client: 两个组件首帧渲染不抛异常（数据未到时也不炸）', () => {
  const config = loadClient()
  const { React, created } = makeReact()
  const module = config.factory(() => React)

  const providers = []
  const slots = {
    inject(name, factory) {
      factory()
    },
    register(options, provider) {
      providers.push(provider)
    },
  }
  module.apply({ slots })
  assert.equal(providers.length, 2, '应该注册两个组件')

  for (const provider of providers) {
    const element = provider()
    assert.ok(element && typeof element === 'object')
    // provider 返回的是 h(Component)，真正渲染还需要调组件的函数体
    const rendered = element.type()
    assert.ok(rendered && typeof rendered === 'object')
  }
  assert.ok(created.length > 0)
})

test('client: 浮层用宿主设计变量取色，不写死白底', () => {
  // 暗色主题下写死 #ffffff 会得到「白底白字」= 打开一片白。这里钉住 token 用法。
  assert.match(SOURCE, /--dsw-alias-bg-overlay/)
  assert.match(SOURCE, /--dsw-alias-label-primary/)
  assert.doesNotMatch(SOURCE, /#ffffff/i)
})

test('client: 账户页在无数据时给出可读占位文案', () => {
  const config = loadClient()
  const { React, created } = makeReact()
  const module = config.factory(() => React)

  const providers = []
  module.apply({
    slots: {
      inject: (name, factory) => factory(),
      register: (options, provider) => providers.push(provider),
    },
  })

  // 找到账户页那个 provider（settings.section 是第二个注册）
  const account = providers[1]
  assert.equal(typeof account, 'function')
  const root = account().type()

  const texts = []
  const walk = (node) => {
    if (node === null || node === undefined) return
    if (typeof node === 'string' || typeof node === 'number') {
      texts.push(String(node))
      return
    }
    if (Array.isArray(node)) {
      node.forEach(walk)
      return
    }
    if (typeof node === 'object' && Array.isArray(node.children)) {
      node.children.forEach(walk)
      return
    }
  }
  walk(root)
  const joined = texts.join(' ')
  assert.match(joined, /Croli 账户/)
  assert.match(joined, /积分余额/)
  assert.match(joined, /每日任务/)
})
