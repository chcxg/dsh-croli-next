# dsh-croli-next

把 **Croli 免费模型** 接进 DeepSeek Harness 的新插件（与仓库里的旧 `dsh-croli` 独立，零依赖）。

它做三件事：

1. **provider `croli-next`**（显示名「Croli 免费模型 · 新版」）—— 在模型选择器里出现，走 Croli 网关的 OpenAI 兼容接口（`https://ds.croli.net/v1`），支持流式正文、思考内容、工具调用、usage；每请求带设备签名（`x-croli-signature` 等）。provider id 与旧插件 `dsh-croli` 不同，所以两版可以同时启用、互不冲突。
2. **6 个工具** —— `croli_status` / `croli_login` / `croli_credits` / `croli_checkin` / `croli_invite` / `croli_models`，让模型自己查状态、导入登录态、签到领积分。
3. **输入框积分 chip** —— 显示积分余额 + 今日免费额度用量，点开有任务列表和「签到」按钮；聊完一轮会在后台补签到 / 上报首次对话（可关）。

## 凭据从哪来

插件不要求你在 DSH 里填账号：

- **登录态**：读官方客户端的 `%APPDATA%\croli\auth.json`（`access_token` / `refresh_token` / `expires_at`），也可以调用 `croli_login` 直接传 `refresh_token`。临期会自己续（Clerk `oauth/token`，先落盘再换 Key）。
- **设备私钥**：读 Windows 凭据管理器 `secret:free-device-key.croli`（只读，不落盘）。没有它就只能对话失败，工具会明确提示「先打开一次 Croli 客户端」。
- **网关 Key**：用 Clerk JWT 打 relay 换 `csk_`，缓存在 `~/.dsh/croli-next/state.json`；401 时自动重换一次。

所以正常路径是：**官方客户端登录一次 → 插件自动导入 → 直接用**。

## 装到 DSH

开发期用 `link:`：

1. 在 profile 的 `package.json` 里加依赖：`"dsh-croli-next": "link:D:\\work\\dsh-croli-next"`
2. 在 `dsh.profile.bundles` 数组里加 `"dsh-croli-next"`
3. 重启 / 重载 DSH，模型选择器里应出现「Croli 免费模型 · 新版」

与旧 `dsh-croli` 并存不需要额外操作：两个包名、provider id、HTTP 路由前缀都不同。

`cordis.patch.yml` 负责把包插进 Cordis 树；宿主加载时会读本包的 `dsh.bundle.patch` 与 `dsh.client.platform: "web"`。

## 配置

`cordis.patch.yml` 的 `config:` 支持两个键（都可省略）：

```yaml
config:
  stateFile: 'D:\\path\\state.json'  # 默认 ~/.dsh/croli-next/state.json
  autoCheckin: true                  # 聊完自动补签到 + 首次对话上报
```

## 能力边界

- 只声明 `text` 模态：图片 / 文件附件会被降级成占位文本（免费池通道本来也只吃文本）。
- 不自己重试：宿主的 `dsh-llm-retry` 已经接管重试与退避；`failure.code` 按它的词表给（`AUTH`/`QUOTA`/`RATE_LIMIT`/`SERVER`/`HTTP_n`/`TIMEOUT`/`TRANSPORT`）。
- 非官方客户端：签名与 UA 都按官方客户端行为实现，用于个人接入；上游改协议时可能失效。
- 工具与 Web API 只读本机状态，不代理任意 URL。

## 开发

```powershell
cd D:\work\dsh-croli-next
node --test test/
```

`test/credentials.test.mjs` 覆盖状态文件、auth.json 读写、relay 资源选择；`test/adapter.test.mjs` 用一个本地 SSE 服务器跑完整的 chunk 协议（文本/思考/工具调用/usage/finish 顺序、401 的错误收尾）；`test/plugin.test.mjs` 用假 ctx 验证注册与降级。

排障脚本：`node scripts/debug-adapter.mjs`（本地假上游，只打 chunk，不发真实请求）。

## 目录

```
index.mjs                 插件入口（apply）
client.js                 Web 端积分 chip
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
