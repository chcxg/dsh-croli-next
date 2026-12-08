# dsh-croli-next 设计章程

> 一句话：把 Croli 免费模型池做成一个**独立**的 DeepSeek Harness bundle 插件，从零实现，
> 不依赖 magpie，也不复用旧的本地实验插件。

## 1. 目标

在 DSH 里注册 LLM provider `croli`，模型来自 Croli 免费池（上游 `https://ds.croli.net/v1`，
Anthropic Messages 协议 + 网关 Key + 设备签名），并提供：

1. **对话**：流式、思考档位、工具调用、中断、错误重试。
2. **凭据**：读本机 Croli 官方客户端留下的 Clerk 会话与设备私钥，换 `csk_` 网关 Key；
   token 快过期时刷新并原子写回，与官方客户端共用同一会话。
3. **额度**：`GET /credits/v1/account/balance` 两条只读通道 —— 输入框旁的 chip + `croli_credits` 工具。
4. **积分任务**：每日签到、每日首轮对话上报、整天没用时的保活；`croli_tasks` 工具可查/手动签到。
5. **可运维**：干净日志、可解释的错误码、可回滚的本地台账。

## 2. 非目标

- 不依赖 magpie / OpenCode 运行时（magpie-croli 只作为**协议参考**，不是运行时依赖）。
- 不改 Croli 官方客户端、不替代它的登录界面。
- 不做多账号池、不做模型路由/负载均衡（DSH 有自己的路由）。
- 跨平台只承诺 Windows（凭据来自 Windows 凭据管理器）；其它平台留接口、不承诺可用。

## 3. 硬约束（来自上游与宿主）

- **签名覆盖 body**：带 `x-croli-signature` 的请求必须用 `node:https` 直发，
  不能走 `globalThis.fetch`（会被 wire guard 判为不可改写而拒转发）。
- **设备私钥只在内存**：从凭据管理器读，不落盘、不写日志。
- **思考内容上游会缓冲**：SSE 往往在最后一次性到达，UI 上要如实呈现，不要假装边想边出。
- **凭据失败要可解释**：区分「没装客户端」「token 过期且刷新失败」「设备被移除」「Key 失效」。

## 4. 模块划分（草案，待 API 规格定稿后微调）

```
index.js              bundle 入口：挂 llm / tools / webServer，注册定时任务
client.js             Web UI：余额 chip
src/protocol/         上游协议层
  clerk.mjs           auth.json 解析、过期判定、刷新、原子写回
  relay.mjs           换 csk_ 网关 Key（缓存 + 失效重取）
  device-key.mjs      凭据管理器读取 P-256 私钥、device_id 推导
  sign.mjs            canonical 串 + ECDSA 签名 + 四个请求头
  http.mjs            node:https 直连封装（超时、错误分类）
src/upstream/         业务端点
  models.mjs          模型目录
  messages.mjs        /v1/messages 流式、SSE 解析、事件→chunk 映射
  credits.mjs         余额
  tasks.mjs           签到 / 首轮上报 / 保活
src/dsh/              宿主适配
  adapter.mjs         DSH llm adapter（models / stream / 错误）
  thinking.mjs        档位 → budget_tokens → max_tokens
  tools.mjs           croli_credits / croli_tasks
  routes.mjs          chip 用的只读快照 HTTP 路由
  ledger.mjs          本地台账（~/.dsh/dsh-croli-next/tasks.json）
tests/                node --test：纯函数 + 协议夹具 + 假流
scripts/              真连自检（gateway / stream / credits / tasks）
```

## 5. 设计取舍

- **台账与插件分离**：每天「是否已签到/已上报」落地成 JSON，带 schema 版本号，
  迁移时不做破坏性覆盖；写失败只告警不抛。
- **重试按轮次计**：一轮请求内有限次重试，成功即清零；不占用整段会话的额度。
- **chip 是只读快照 + TTL**：宿主每 30s 最多查一次，失败保留上次数字并标「过期」，
  不让 UI 抖动。
- **错误分层**：`CredentialError`（要用户行动）/ `UpstreamError`（可重试或不可）/ `ProtocolError`（我们解析不了）。

## 6. 验收标准

1. `node --test` 全绿；无网络也能跑的纯逻辑覆盖率 ≥ 主线路径。
2. 真连自检：拿到模型列表、跑通一轮带思考的流式、跑通一轮工具调用、查到余额、读到任务看板。
3. 装进 DSH profile 后：`croli` provider 出现、模型可选、chip 显示余额、两个工具可用。
4. README 能让人从零装好并自检。

## 7. 版本与仓库

- 包名/仓库名：`dsh-croli-next`（对外可再改名，provider id 固定 `croli`）。
- 起点 `0.1.0`，语义化版本 + git tag。
