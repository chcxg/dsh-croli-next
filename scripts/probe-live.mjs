/**
 * 只读联调探针：不续期、不写 auth.json、不签到，只验证「凭据 → relay → 模型目录」这条链。
 *
 * 用法：node scripts/probe-live.mjs
 */

import { loadDeviceKey } from '../src/credentials/device-key.mjs'
import { officialAuthFile, readOfficialAuth } from '../src/credentials/clerk.mjs'
import { exchangeGatewayKey } from '../src/credentials/gateway.mjs'
import { listModels } from '../src/upstream/models.mjs'

function mask(value) {
  const text = String(value ?? '')
  return text.length <= 12 ? '***' : `${text.slice(0, 6)}…${text.slice(-4)}`
}

async function main() {
  console.log('auth.json 路径:', officialAuthFile())
  const auth = readOfficialAuth()
  if (!auth) {
    console.log('结果: 没有可用的 auth.json（先在官方客户端登录一次）')
    return
  }
  console.log('登录态:', {
    accessToken: mask(auth.accessToken),
    refreshToken: mask(auth.refreshToken),
    expiresAt: auth.expiresAt ? new Date(auth.expiresAt).toISOString() : '(读不到)',
    expired: auth.expiresAt > 0 ? auth.expiresAt <= Date.now() : '未知',
  })

  const key = await loadDeviceKey()
  console.log('设备凭据:', { deviceId: key.deviceId })

  if (auth.expiresAt > 0 && auth.expiresAt <= Date.now()) {
    console.log('结果: access_token 已过期（本探针不续期，避免轮换 refresh_token）')
    return
  }

  const gateway = await exchangeGatewayKey({ accessToken: auth.accessToken })
  console.log('网关 Key:', { key: mask(gateway.key), endpoint: gateway.endpoint, models: gateway.models.length })

  const catalog = await listModels({
    key: gateway.key,
    baseUrl: gateway.endpoint,
    deviceId: key.deviceId,
    privateKey: key.privateKey,
  })
  console.log('模型目录:', catalog.size, '个')
  console.log([...catalog.keys()].join(', '))
}

main().catch((error) => {
  console.error('探针失败:', error?.code ?? '', error?.message ?? error)
  process.exitCode = 1
})
