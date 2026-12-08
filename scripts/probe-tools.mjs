/**
 * 工具冒烟：用 fake ctx 装出真插件，逐个调工具，检查返回值是不是「无损 JSON」。
 * 只调用只读工具（跳过 croli_checkin 这种有副作用的）。
 *
 * 用法：node scripts/probe-tools.mjs
 */

import { apply } from '../index.mjs'

function fakeContext() {
  /** @type {Map<string, any>} */
  const tools = new Map()
  return {
    tools,
    ctx: {
      llm: { registerAdapter: () => ({ dispose() {} }) },
      tools: { register: (definition) => tools.set(definition.name, definition) },
      webServer: { register: () => {} },
      logger: () => ({ info() {}, warn() {}, error() {} }),
      on: () => {},
    },
  }
}

/** 深度扫有没有 undefined（JSON 里会凭空消失，宿主判非法）。 */
function findUndefined(value, path = '$') {
  if (value === undefined) return [path]
  if (typeof value === 'number' && !Number.isFinite(value)) return [path]
  if (Array.isArray(value)) return value.flatMap((item, index) => findUndefined(item, `${path}[${index}]`))
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, item]) => findUndefined(item, `${path}.${key}`))
  }
  return []
}

const { ctx, tools } = fakeContext()
apply(ctx, {})

for (const name of ['croli_status', 'croli_credits', 'croli_models', 'croli_invite']) {
  const definition = tools.get(name)
  if (!definition) {
    console.log(`${name}: 未注册`)
    continue
  }
  try {
    const value = await definition.execute({}, {})
    const bad = findUndefined(value)
    const rendered = definition.output.render({}, value)
    console.log(`${name}: ${bad.length === 0 ? 'OK' : `非法字段 ${bad.join(', ')}`}；渲染 ${rendered[0].text.split('\n').length} 行`)
    if (bad.length === 0) console.log(rendered[0].text.split('\n').slice(0, 4).join('\n'))
  } catch (error) {
    console.log(`${name}: 抛错 ${error?.code ?? ''} ${error?.message ?? error}`)
  }
}
