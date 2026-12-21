# dsh-croli-next

把 **Croli 免费模型** 接进 DeepSeek Harness 的零依赖插件。

它做三件事：

1. **provider `croli-next`**（显示名「Croli 免费模型」）—— 在模型选择器里出现，走 Croli 网关的 OpenAI 兼容接口（`https://ds.croli.net/v1`），支持流式正文、思考内容、工具调用、usage；每请求带设备签名（`x-croli-signature` 等）。
2. **6 个工具** —— `croli_status` / `croli_login` / `croli_credits` / `croli_checkin` / `croli_invite` / `croli_models`，让模型自己查状态、导入登录态、签到领积分。
3. **输入框积分 chip** —— 显示积分余额 + 今日免费额度用量，点开有任务列表和「签到」按钮；聊完一轮会在后台补签到 / 上报首次对话，另有定时补签兜底「一整天没用模型」的情况（可关）。

## 凭据从哪来

插件不要求你在 DSH 里填账号：

- **登录态**：读官方客户端的 `%APPDATA%\croli\auth.json`（`access_token` / `refresh_token` / `expires_at`），也可以调用 `croli_login` 直接传 `refresh_token`。临期会自己续（Clerk `oauth/token`，先落盘再换 Key）；官方客户端自己续过期时，插件会自动采用 `auth.json` 里更新的那份（0.3.1）。
- **设备私钥**：读 Windows 凭据管理器 `secret:free-device-key.croli`（只读，不落盘）。没有它就只能对话失败，工具会明确提示「先打开一次 Croli 客户端」。
- **网关 Key**：用 Clerk JWT 打 relay 换 `csk_`，缓存在 `~/.dsh/croli-next/state.json`；401 时自动重换一次。

所以正常路径是：**官方客户端登录一次 → 插件自动导入 → 直接用**。

## 隐私与风险

- **不收集、不上报**：插件只在本机读写 `%APPDATA%\croli\auth.json`、Windows 凭据管理器里的设备私钥，以及 `~/.dsh/croli-next/state.json`；所有网络请求只发往 Croli 官方域名（`api.croli.net` / `ds.croli.net`）。
- **没有内置凭据**：每个使用者都要在本机装一次 Croli 官方客户端并登录，插件才能读到会话与设备私钥；凭据不跨机器迁移。
- **非官方实现**：签名、UA、接口都按官方客户端行为对齐，上游随时可能改；可能触发风控或接口封堵，是否公开请自行权衡。
- **只监听本机**：Web 接口挂在宿主回环地址上，非本机来源直接 403。

## 装到 DSH

开发期直接用本地路径：

1. 在 profile 的 `package.json` 里加依赖：`"dsh-croli-next": "link:<插件目录>"`
2. 在 `dsh.profile.bundles` 数组里加 `"dsh-croli-next"`
3. 重启 / 重载 DSH，模型选择器里应出现「Croli 免费模型」

从 GitHub 安装也可以走 pnpm 的 git 依赖（`"dsh-croli-next": "github:<user>/<repo>"`），只要仓库里带着 `index.mjs`、`client.js`、`cordis.patch.yml` 和 `src/`。

`cordis.patch.yml` 负责把包插进 Cordis 树；宿主加载时会读本包的 `dsh.bundle.patch` 与 `dsh.client.platform: "web"`。

## 界面在哪

- **输入框左边**：`Croli 积分` chip，一眼看余额；点开是小面板（余额 / 今日免额 / 今日任务 / 签到 / 刷新），60 秒自动刷新，页面隐藏时不打请求。
- **设置 → Croli 账户**：完整页签。余额、今日免额进度条、任务列表与一键签到、邀请码与邀请链接（可复制）、登录状态与设备凭据状态。
- **模型选择器**：`Croli 免费模型` 分组下有 4 个聊天模型；选中模型后旁边有「思考强度」四档（默认 / 低 / 中 / 高），选「默认」就是不往上塞 `reasoning_effort`，任何时候都能退回。

## 配置

`cordis.patch.yml` 的 `config:` 支持三个键（都可省略）：

```yaml
config:
  stateFile: 'D:\\path\\state.json'  # 默认 ~/.dsh/croli-next/state.json
  autoCheckin: true                  # 自动签到 + 首次对话上报（总开关）
  checkinIntervalMs: 1800000         # 补签检查间隔，默认 30 分钟（最小 5 分钟，最大 1 天）
```

## 自动签到怎么触发

两条路，互相兜底：

1. **每轮对话结束**（`onChatDone`）——正常用着的时候走这条，最即时。
2. **定时检查**（`startDailyCheckin`，默认每 30 分钟）——给「一整天没碰 croli 模型」的情况兜底。只要 DSH 端口开着、跨过零点，最迟 30 分钟内就会补上；启动后 10 秒也会先补一次当天漏掉的签到。

两路都调同一个幂等的 `afterChatCompleted()`：今天签过就在本地 `state.ops.lastCheckinPeriod` 直接返回，不发请求，所以高频检查只花一次本地读。失败只记 `warn`，不影响聊天。

**唯一盖不住的情况**：那天 DSH 压根没启动过。插件活在 DSH 进程里，进程不在就没人跑定时器。想连这个都覆盖，只能加一个系统级计划任务，让它在每天固定时间拉起 DSH 后打 `/dsh-croli-next/api/checkin`；但那样会多开一个宿主实例，反而更容易把状态文件写乱，我没默认做。真需要的话告诉我，我按「不启 DSH、直接走设备密钥 + refresh token」的独立脚本给你写，前提是那个脚本和插件共用同一份状态文件、串行刷新，避免 Clerk 的 refresh token 旋转互相作废。

## 能力边界

- **图片输入**：只给实测吃图的模型声明 `image` 模态 —— `claude-opus-5.5`、`DeepSeek-V4.1-Flash`、`gpt-6.1-sol`；其余模型（如 `gpt-5.6-luna`）宿主会先把图片投影成占位文本，不会假装支持。图片经 `ctx.attachments.readImageRequest()` 读成字节、转成 OpenAI 的 `image_url` data URL 随消息发出，上限 2048² / 4MB；附件读不到只降级成占位文本，不影响整条对话。实测依据见 `scripts/probe-vision.mjs`（1×1 红点 PNG：claude-opus-5.5 / DeepSeek-V4.1-Flash 都答「红色」，`gpt-5.6-luna` 只算了 18 个文本 token）。
- 文件附件仍降级成占位文本：中转没有文件通道。
- 只放聊天模型：上游 `/models` 不带类型字段，按名字挡住画图/语音/向量模型（`seedream`、`dall-e`、`whisper`、`embedding` 等）。当前可对话的是 4 个：`gpt-5.6-luna`、`gpt-6.1-sol`、`claude-opus-5.5`、`DeepSeek-V4.1-Flash`；`bytedance-seed/seedream-5-5` 是画图模型，进对话只会报 `request_too_long`。
- **思考档位**：`resolveModel()` 给每个模型声明 `default / low / medium / high` 四档，并把 `default` 声明成 `defaultEffort`——宿主自带的英文「Default」入口只在适配器不声明 `defaultEffort` 时出现，与其依赖它，不如自己给一个中文「默认」档，保证选了档位之后还能退回去。`default` 不会透传成参数；其余档透传成 `reasoning_effort`，**claude 系除外**：实测（`scripts/probe-reasoning.mjs`）上游收到这个参数后 claude 反而不吐思考内容，所以按模型族过滤。思考过程本身始终透传：模型吐 `reasoning_content` 就显示成思考块。
- 会剥掉 DSML 残片：DeepSeek 系在工具调用前会把 `<｜DSML｜function_calls` 这个特殊 token 当正文吐出来，真正的调用随后以标准 `tool_calls` 到达。`src/upstream/dsml.mjs` 按流式分片剥掉它（`scripts/probe-tools.mjs` 可复现），**并且**在把历史消息回传给上游前再清一遍 —— 旧会话里存下的残片会诱导模型继续吐 token 而不给参数，宿主看到的就是「模型调用工具时没有给出参数」反复重试。
- **上下文长度**：上游 `/models` 不带上下文窗口，所以按厂商公布的窗口补了一张能力表 —— `DeepSeek-V4.1-Flash` 1,048,576、`gpt-5.6-luna` / `claude-opus-5.5` 1,000,000、`gpt-6.1-sol` 1,050,000，未知模型才退回 128k。上游哪天真的回了 `context_length`，以它为准（`normalizeEntry` 里上游优先）。输出上限统一按 32k 截断，避免宿主默认请求过大的 `max_tokens`。
- 流式超时按「最后一片数据」计时（`TIMEOUTS.chatIdle` = 180s，总上限 900s）。DeepSeek 长上下文里单次思考可能一分多钟不出字节，按总时长或固定 90s 一刀切会误杀成 `TRANSPORT`，宿主再重试就是「卡住然后结束」。
- 不自己重试：宿主的 `dsh-llm-retry` 已经接管重试与退避；`failure.code` 按它的词表给（`AUTH`/`QUOTA`/`RATE_LIMIT`/`SERVER`/`HTTP_n`/`TIMEOUT`/`TRANSPORT`）。
- 非官方客户端：签名与 UA 都按官方客户端行为实现，用于个人接入；上游改协议时可能失效。
- 工具与 Web API 只读本机状态，不代理任意 URL。

## 开发

```powershell
cd D:\work\dsh-croli-next
node --test
```

`test/credentials.test.mjs` 覆盖状态文件、auth.json 读写、relay 资源选择，以及「官方客户端续期后自动采用新 token」「401 后强制续期一次」；`test/adapter.test.mjs` 用一个本地 SSE 服务器跑完整的 chunk 协议（文本/思考/工具调用/usage/finish 顺序、思考档位透传策略、401 的错误收尾、图片转 data URL 与纯文本模型的降级）；`test/messages.test.mjs` 验证历史里的 DSML 残片会被清掉、图片块转多段 content；`test/http.test.mjs` 验证空闲超时按最后一片数据重置；`test/catalog.test.mjs` 管模型目录的过滤、兜底与「登录失效时用目录快照顶上」；`test/client.test.mjs` 用 vm 跑一遍 client.js，验证槽位注册与组件首帧渲染；`test/plugin.test.mjs` 用假 ctx 验证注册、降级与定时补签的启停。目前共 56 条，全绿。

排障脚本：`node scripts/debug-adapter.mjs`（本地假上游，只打 chunk，不发真实请求）。

## 目录

```
index.mjs                 插件入口（apply）
client.js                 Web 端：积分 chip + 设置里的「Croli 账户」页
src/core/                 常量、错误分层
src/protocol/             HTTP 直连、设备签名
src/upstream/             chat / models / SSE / 响应分类
src/credentials/          凭据管理器、Clerk、relay、设备私钥、状态文件
src/credits/              余额、任务、签到、事件、邀请
src/dsh/                  DSH 适配：adapter / messages / catalog / usage
src/tools/                6 个工具定义
src/http/routes.mjs       /dsh-croli-next/api/*
test/                     node:test
```

## 排障：模型没出现在模型选择器里

宿主对 adapter 是「鸭子类型 + 同步调用」，漏一个方法不会报「加载失败」，只会静默不生效：

1. `registerAdapter()` 内部会**同步**调用 `providerInfo()` 和 `providerRetryPolicy()`。缺任意一个就抛 `TypeError`，provider 根本不注册；而工具与 Web 路由照常工作，最容易被误判成「插件已加载」。
2. 模型元数据在 `resolveModel()` 的返回值上校验：`systemPromptUpdate` 只接受 `'in-history'`；`reasoning.efforts` 必须非空且 `defaultEffort` 要在其中；`context.contextWindow` 必须是正整数。填错任一项，**整组**模型会进 `catalog.failures`，界面显示「加载失败」。
3. 自检接口：`http://127.0.0.1:<GUI端口>/dsh-croli-next/api/diag`，确认 `providers` 含 `croli-next`、`models["croli-next"]` 有模型、`resolved["croli-next"]` 不是 `ERR` 开头，`applyErrors` 为空。三项都过才算真挂上。

## 排障：对话「无声中断」

现象：模型说了一句「现在我来改文件」，然后对话直接结束，没有报错、没有工具调用。

原因（已实测取证）：DeepSeek 在长上下文里偶发先吐工具调用标记 `<｜DSML｜function_calls`，随后连接静默一两分钟，最后以 `finish_reason: "stop"` 关闭，`tool_calls` 一个都没有。宿主把 `stop` 当正常结束，于是「什么都没发生」。

处理：0.2.5 起 adapter 会记住流里是否出现过 DSML 标记；出现过却没有 `tool_calls` 时，收尾从 `stop` 改成 `error` + `TOOL_CALL_LOST`（带 `retryable: true`）。这样界面上会明确显示「上游截断了工具调用」，重试或再发一句就能继续，而不是毫无提示地停下。

如果重试仍失败，说明上游确实在截断长上下文，可依次尝试：换更短的模型（如 `gpt-5.6-luna`）、把上下文压小、或在本会话里重开一条对话。

## 排障：提示「登录已失效」

Croli 的登录态由 Clerk 管理：`refresh_token` 一旦被上游拒绝（客户端退出登录、换设备、会话过期），插件无论怎么续期都救不回来，只能重新登录。

先看一种不用重新登录的情况（0.3.1 起自动处理）：你在 Croli 官方客户端里续过期或重新登录后，官方 `auth.json` 换了一份更新的 token，而插件状态文件里还留着上一份；旧的 access token 会被额度接口拒 401（面板显示「Croli 登录态被拒（401）」「积分任务未开启」，但聊天可能还能用）。现在插件每次取会话前都会和官方 `auth.json` 比对，官方那份更新就直接采用（不触网、不动 `refresh_token`）；额度接口收到 401 时也会先采用官方新 token 重试一次，官方文件里没有更新的才强制续期一次。以前需要你在面板里点「导入登录态」或重启，0.3.1 起刷新一次面板就好。

如果采用官方新 token 后仍然是 401，说明官方客户端也已退出登录，按下面流程重新登录即可。

0.2.13 起的行为是「能用就继续用，真不能用了才报错」：

1. 每个调用先检查本地会话，临近过期就尝试续期一次；
2. 续期被上游**确定性拒绝**（400/401/403）时，如果手里还有之前换到的网关 Key（`csk_`），就继续用它聊，只把这次失败记 5 分钟冷却，避免每个请求都撞一遍网络（以前要等 7~14 秒的网络往返，长对话里会被误以为「卡住了」）；**不再因为 Clerk 续不动就删掉还能用的 Key**（0.2.11 这样干过一次，模型列表随后退化成兜底的一个模型）；
3. 只有旧 Key 也被上游判失效（401）、清掉之后再续期仍失败，才返回 `AUTH` / `session_expired`，提示「重新打开 Croli 官方客户端登录一次」；
4. 网络故障、5xx 不算「确定性拒绝」，不进冷却，下次照常重试。

真失效时会看到类似「登录态已失效（refresh_token 被上游拒绝）。请重新打开 Croli 官方客户端登录一次，再让插件导入。」的明确报错，而不是干等。重启 DSH 后生效。

登录失效时**模型选择器不会塌成一个模型**：成功拉到的目录会落盘到 `state.json` 的 `catalogModels`，凭据失效或断网时 `listModels` 用这份快照顶上（0.2.12 起）；只有从来没成功拉到过目录，才退回唯一兜底模型。重新登录后目录会刷新。

## 许可

[MIT](LICENSE) © 2026 chcxg

本插件与 Croli 官方无隶属关系；它只使用你自己账号的登录态调用你本就有权使用的接口。使用前请自行确认符合 Croli 的服务条款。

