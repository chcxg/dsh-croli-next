/**
 * 真实对话探针：发一条极短请求，验证「签名 + 流式 chunk + usage」在真上游可用。
 * 会消耗极少积分（max_tokens 很小）。用法：node scripts/probe-chat.mjs [model]
 */

import { loadDeviceKey } from '../src/credentials/device-key.mjs'
import { readOfficialAuth } from '../src/credentials/clerk.mjs'
import { exchangeGatewayKey } from '../src/credentials/gateway.mjs'
import { listModels } from '../src/upstream/models.mjs'
import { openChatStream } from '../src/upstream/chat.mjs'
import { fetchBalance, fetchOpsHome, findTask, isTaskDone, rewardOf } from '../src/credits/ops.mjs'

async function main() {
  const auth = readOfficialAuth()
  if (!auth) throw new Error('没有 auth.json')
  const key = await loadDeviceKey()
  const gateway = await exchangeGatewayKey({ accessToken: auth.accessToken })
  const catalog = await listModels({
    key: gateway.key,
    baseUrl: gateway.endpoint,
    deviceId: key.deviceId,
    privateKey: key.privateKey,
  })
  const ids = [...catalog.keys()]
  const wanted = process.argv[2] || ids.find((id) => !/seedream/i.test(id)) || ids[0]
  console.log('使用模型:', wanted)

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 90_000)

  const events = await openChatStream({
    model: wanted,
    messages: [{ role: 'user', content: '只回答两个字：收到' }],
    key: gateway.key,
    baseUrl: gateway.endpoint,
    deviceId: key.deviceId,
    privateKey: key.privateKey,
    maxTokens: 16,
    signal: controller.signal,
  })

  let text = ''
  let finish = ''
  let usage = null
  try {
    for await (const event of events) {
      if (event.type === 'text') text += event.text
      else if (event.type === 'reasoning') process.stdout.write('.')
      else if (event.type === 'usage') usage = event.usage
      else if (event.type === 'finish') finish = event.reason
      else if (event.type === 'truncated') console.log('\n(流被截断)')
    }
  } finally {
    clearTimeout(timer)
  }
  console.log('\n正文:', JSON.stringify(text))
  console.log('finish:', finish)
  console.log('usage:', usage)

  const balance = await fetchBalance(auth.accessToken)
  console.log('余额:', balance.balance, '试用:', balance.trial ? { active: balance.trial.active, used: balance.trial.usedCredits, limit: balance.trial.dailyLimitCredits } : null)

  const home = await fetchOpsHome(auth.accessToken)
  console.log('任务开关:', home.enabled)
  const checkin = findTask(home, 'daily-checkin')
  console.log('签到任务:', checkin ? { key: checkin.key, status: checkin.status, done: isTaskDone(checkin), reward: rewardOf(checkin) } : '(没有)')
}

main().catch((error) => {
  console.error('探针失败:', error?.code ?? '', error?.message ?? error)
  process.exitCode = 1
})
