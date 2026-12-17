# 管理 API v1（App 用）

前缀 `/api/dsh-channels/v1`，挂在 DSH web 端口上，沿用 DSH 登录态（`auth: required`）。
App 不直连：经 DSH 移动端插件现成的加密转发接口：

```http
POST /api/mobile/v1/extension/data          （v2 加密信封，需已配对设备）
{ "service": "dsh-mobile-channels", "method": "GET", "path": "/api/dsh-channels/v1/info", "body": null }
→ { "ok": true, "status": 200, "body": "<上游 JSON 字符串>" }
```

- `service` 来自本包 `package.json` 的 `dshMobileDataServices`（允许前缀 `/api/dsh-channels/`）。
- `body` 是字符串，先判断以 `{` 开头再 `JSON.parse`（可能是失败信封）。
- 非 GET 需要该设备有 `files.write` 权限（移动端插件规则），否则外层 `code: "permission-denied"`。
- 守护进程形态（`install.sh --daemon`）下 App 仍然只打 DSH 端口，插件把 `/v1/*` 原样转给 `127.0.0.1:18790`。

所有响应 `{ok:true, …}`；失败 `{ok:false, error:{code, message}}`，HTTP 码见末尾错误表。

## 能力探测

### GET `/info`

```json
{
  "ok": true, "name": "dsh-mobile-channels", "version": "0.2.3", "apiVersion": 1, "mode": "embedded | bridge | daemon",
  "kinds": [ { "kind": "wechat", "label": "微信 ClawBot", "maturity": "stable|beta|skeleton|external", "login": "qr|credentials|both|external",
               "capabilities": { "text": true, "image": true, "file": true, "voice": true, "video": true, "stream": false, "typing": true, "proactive": true, "group": false, "window": "24h", "approvalButtons": false, "proxy": false },
               "external": { "package": "@tencent-connect/dsh-qqbot", "integration": "qqbot" } } ],
  "features": ["qr-login","qr-pin","pair-code","allowlist","sessions","logs","push","media-in","media-out","approvals","integrations","wechat-window","approval-buttons","proxy","qqbot-config"],
  "integrations": { "qqbot": { "state": "not-installed", "installed": false, "enabled": false, "version": null } },
  "approvals": { "mode": "im", "timeoutMs": 600000, "pending": 0 },
  "instance": { "state": "active | standby | starting", "pid": 1234, "profile": "mobile", "holder": { "pid": 999, "profile": "web", "startedAt": 0 } },
  "registration": { "state": "installed | linked | no-runtime | link-failed | pending", "profile": "mobile", "ownProfile": "mobile" }
}
```

判定：外层 `code:"service-unknown"` = 移动端插件在它自己所在 profile 的 node_modules 里没找到本插件（没装、装进了别的 profile、或装了没重启 DSH；见 README「排错」）；`status:404` = 插件在但路径不在（旧版/守护进程没跑）；`apiVersion` 大于 App 支持 → 只读。
`kinds[].external` 存在时（QQ）不能「添加通道」，跳到 `/integrations/qqbot` 的安装引导。

0.2.0 起 `kinds` 里多了 `dingtalk`（钉钉，`login:"credentials"`）和 `telegram`（`login:"credentials"`），`features` 多了 `approval-buttons`、`proxy`（均为新增字段，`apiVersion` 仍为 1）。
0.2.1 起（嵌入模式）多了 `instance`（单实例锁：`standby` 时除 `/info` 外所有接口回 `503 {code:"standby"}`，`holder` 是正在运行通道的进程）和 `registration`（自登记状态：`profile` = 移动端插件扫描的 profile，`ownProfile` = 本插件所在 profile）；新增字段，`apiVersion` 仍为 1。
`capabilities.approvalButtons`：`true`（Telegram 内联按钮）/ `"p2p"`（钉钉仅单聊卡片按钮）/ 缺省；`capabilities.proxy: true` 表示该通道支持 `config.proxy`（目前只有 Telegram）。

### 各通道的 config / secrets（POST / PATCH `/channels`）

| kind | secrets（只写不读） | config（GET 可读） | 推送 target |
| --- | --- | --- | --- |
| `wecom` | `botId` `secret` | `welcome`… | `{userId}` / `{chatId}` |
| `feishu` | `appId` `appSecret` | `domain: feishu\|lark` | `{chatId}` / `{openId}` |
| `wechat` | 扫码写入 | — | 省略 = 主人 |
| `dingtalk` | `appKey` `appSecret` | `robotCode`（默认 = appKey） | `{userId}`（员工 userId，单聊）/ `{chatId}`（群 openConversationId，即群消息的 `cid…`） |
| `telegram` | `botToken` | `proxy`、`parseMode: html\|plain`；`offset` 由插件自己维护 | `{chatId}`（私聊 = 用户数字 id，群为负数）/ `{userId}` |

`config.proxy`（Telegram）：`http://` `https://` `socks5://` `socks5h://`，可带 `user:pass@`。带账号密码时插件把原文移进 secrets（`hasSecrets` 里出现 `proxy`），
config 里只留 `proxy: "http://***@host:port"` 和 `proxyHasAuth: true`；改成不带密码的地址或 `""` 会同时清掉 secrets 里的旧值。格式不对 → 400 `bad-proxy`。
未设置 `proxy` 时用环境变量 `DSH_CHANNELS_TELEGRAM_PROXY`；显式 `""` = 直连。

## 通道

| 方法 路径 | 用途 | 请求 / 响应 |
| --- | --- | --- |
| GET `/channels` | 列表 | `channels[]`（见下方 summary） |
| POST `/channels` | 新建 | `{kind, id?, label?, config?, secrets?, access?, enable?}` → 201 `{channel}`；`kind:"qq"` → 400 `use-official-plugin` |
| GET `/channels/:id` | 详情 | `{channel, config, hasSecrets:[字段名]}`（不回明文凭据） |
| PATCH `/channels/:id` | 改名/配置/凭据/准入 | `{label?, config?, secrets?, access?}`；改配置或凭据会自动重连 |
| DELETE `/channels/:id` | 删除 | 同时删其凭据与会话映射 |
| POST `/channels/:id/enable` · `/disable` | 启停 | `{channel}` |
| POST `/channels/:id/test` | 测试推送 | `{target, text}` |

channel summary：

```json
{ "id": "wx1", "kind": "wechat", "label": "微信 ClawBot", "enabled": true,
  "status": { "state": "online", "since": 0, "hint": "…", "error": "…", "window": { "open": true, "expiresAt": 0 } },
  "capabilities": { … },
  "access": { "mode": "pairing", "groupMode": "mention", "owners": 1, "allowed": 0, "pairCodeActive": false },
  "counters": { "in": 0, "out": 0, "err": 0 }, "sessions": 1, "pendingApprovals": 0 }
```

`status.state`：`stopped | connecting | online | reconnecting | paused | needs_login | kicked | error | external`。
Telegram 的 `status` 另有 `username` `botId` `privacyMode`（群里只收 @/命令/回复）和 `proxy`（打码后的代理地址）；`hint` 会提示「token 在别处也在轮询」等。
`status.window` 只有微信：主人最近一次发消息后 24 小时内 `open:true`，过窗后回复/推送会失败，App 提示「先在微信里给 ClawBot 发一条」。

## 扫码登录（微信 ClawBot / 飞书 / 企微）

| 方法 路径 | 用途 |
| --- | --- |
| POST `/channels/:id/login` | 开始（或重新开始）扫码 → `{login}` |
| GET `/channels/:id/login` | 轮询（建议 2 秒一次） |
| POST `/channels/:id/login/pin` | 提交手机微信上显示的数字 `{pin:"1234"}`（4–8 位） |
| DELETE `/channels/:id/login` | 取消 |

```json
{ "login": { "state": "waiting", "qrContent": "https://liteapp.weixin.qq.com/q/…", "url": "…", "expiresAt": 0, "refreshes": 0, "hint": "用手机微信扫码，并在微信里确认" } }
```

- App 把 `qrContent`（等同 `url`）**本地渲染成二维码**；`refreshes` 变化或 `qrContent` 变了就重画（服务端过期会自动换码，最多 3 次）。
- 微信 `state`：`waiting → scanned → needs_pin → pin_submitted → (needs_pin 「数字不对」) → scanned → confirmed`；
  终止态 `expired`（多次过期/数字错太多）、`already_bound`（该微信已绑定在别的宿主）、`error`、`cancelled`。
- `confirmed` 后：凭据落库、扫码人自动成为主人、通道自动启用并上线（无需再调 enable）。
- 飞书：`waiting → confirmed`（官方 registerApp 设备码）；企微扫码沿用原型流程。

## 准入与配对

| 方法 路径 | 用途 |
| --- | --- |
| POST `/channels/:id/pair-code` | `{ttlMs?}` → `{pair:{code, expiresAt}}`（8 位数字，一次性） |
| GET / PUT `/channels/:id/access` | `{mode: pairing|allowlist|open|disabled, groupMode: mention|off, allow[], ownerIds[], names{}}` |
| DELETE `/channels/:id/access/:senderId` | 移出名单 |

## 待审批

| 方法 路径 | 用途 |
| --- | --- |
| GET `/approvals?channel=` | `{approvals:[…待审批], recent:[…最近 20 条已决]}` |
| POST `/approvals/:id` | `{decision:"approve"|"reject"}` → `{approval}`；也可 POST `/approvals/:id/approve` · `/reject` |

```json
{ "id": "a1b2", "channelId": "wx1", "routeKey": "wx1:p2p:…", "sessionId": "ch-…", "toolName": "bash", "reason": "…",
  "createdAt": 0, "expiresAt": 0, "outcome": "allowed-once|rejected|cancelled", "decidedBy": "im:<id>|app|timeout|dsh-cancelled|shutdown" }
```

已超时/已处理的再 POST → 404 `no-approval`。
Telegram 的审批提示带内联按钮（callback_data `dshap:approve|reject:<id>`），审批无论在哪里决定（按钮 / 文字 / App / 超时）都会把按钮收起；钉钉单聊是 ActionCard（按钮 = 用户发送「同意 <id>」），群里仍需 @机器人 文字回复。轮询建议 3 秒；`/info.approvals.pending` 和 channel summary 的 `pendingApprovals` 可做角标。

## 会话 / 日志 / 推送 / 集成

| 方法 路径 | 用途 |
| --- | --- |
| GET `/sessions?channel=` | `sessions[] = {routeKey, sessionId, title, createdAt, lastAt}`（点开跳 App 现有聊天页） |
| DELETE `/sessions/:routeKey` | 解绑（下一条消息开新会话） |
| GET `/logs?after=&channel=&limit=` | 增量日志 `logs[] = {seq, ts, level, channel, event, …}`（凭据字段打码） |
| POST `/push` | `{channel, target:{userId|chatId|openId}, text}`；微信 target 可省略（= 主人）；钉钉 / Telegram 见上表 |
| GET `/integrations` · `/integrations/qqbot` | QQ 官方插件状态与安装命令 |

### QQ 官方插件配置（0.2.2+，嵌入 / bridge 模式；0.2.3 起 `features` 含 `qqbot-config`，status 带 `channelsVersion`）

经官方插件 `@tencent-connect/dsh-qqbot` 自己注册在 DSH 上的 RPC（`/api/dsh-qqbot/{bind,config,account}`），请求带调用方的 DSH 会话 cookie 原样转发；官方插件写入它自己所在 profile 的 `cordis.patch.yml` 并热重载，无需重启。任何返回都剔除 secret/token/password 字段。

| 方法 · 路径 | 说明 |
|---|---|
| GET `/integrations/qqbot/status` | `{integration, configurable, bind:{phase: starting\|waiting\|saving\|failed\|bound, url?(扫码地址), appId?, connection?:{state,since,ping,reason}}, config?(无凭据，含 access、accessRevision), restartHint?, setupDocs, platform}`。`configurable:false`（没装 / 没加载 / 禁用 / 失败）时只有 `integration` 与 `restartHint` |
| POST `/integrations/qqbot/credentials` | `{appId, appSecret}` → 官方 `bind.manual`；回 `{ok, reload:true}` |
| POST `/integrations/qqbot/qr` | 重新生成扫码二维码（`bind.refresh`），之后轮询 status |
| POST `/integrations/qqbot/unbind` | 解绑（`bind.unbind`） |
| PATCH `/integrations/qqbot/config` | 白名单字段 `requireMention streaming showToolResults debug provider model preset groupPrompt directPrompt messageHandlingMode(queue\|interrupt) access{c2cMode,groupMode,commandMode: open\|allowlist\|disabled, c2cAllow, groupAllow} cwd sessionIdleTimeout`；自动带 `expectedAppId` / `accessRevision`；`appId/appSecret` 拒绝（400） |
| GET / POST `/integrations/qqbot/pair` | 配对码与名单；POST `{action: issue\|end\|manual\|rename\|revoke, purpose: owner\|allow-c2c\|allow-group, …}` |

错误码：`qqbot/not-loaded`（409，当前 DSH 没加载官方插件或版本过旧）、`qqbot/unauthorized`（502）、`qqbot/unreachable`、`config/conflict` / `config/account-changed`（409，刷新后重试）、`bind/invalid-credentials` 等官方码原样透传。

`/integrations/qqbot`：

```json
{ "integration": { "id": "qqbot", "package": "@tencent-connect/dsh-qqbot", "state": "not-installed|installed-not-loaded|disabled|failed|needs-config|active",
  "installed": false, "version": null, "profile": "web", "loaded": false, "enabled": false, "phase": null, "configured": null, "runtimeChecked": true,
  "install": { "command": "dsh plugin --profile web add @tencent-connect/dsh-qqbot", "commandMirror": "… --registry https://registry.npmmirror.com",
               "script": "curl -fsSL https://raw.githubusercontent.com/tencent-connect/dsh-qqbot/main/install.sh | sh", "then": "…", "docs": "…", "platform": "https://q.qq.com" },
  "hint": "未安装官方 QQ 插件，复制下方命令在电脑端执行后重启 DSH" } }
```

## 错误码

| HTTP | code |
| --- | --- |
| 400 | `bad-json` `bad-proxy` `unknown-kind` `channel-exists` `proactive-unsupported` `login-unsupported` `use-official-plugin` `bad-pin` `bad-decision` `no-target` |
| 401 | `unauthorized`（守护进程管理口令牌） |
| 404 | `not-found` `no-channel` `no-approval` |
| 409 | `window-expired`（微信 24h 窗口）`no-pending-login` `channel-offline` `paused` |
| 500 | `internal` `sdk-missing`（飞书可选依赖没装）等 |

## 会话桥（守护进程形态内部用，App 不调）

`/api/dsh-channels/bridge/v1/`：`sessions/ensure`、`sessions/:id/prompt`（SSE：`delta` / `approval` / `done`）、`sessions/:id/cancel`、`approvals/:id`。
只接受回环来源 + `Authorization: Bearer <bridgeToken>`。
