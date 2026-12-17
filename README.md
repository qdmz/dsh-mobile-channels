# dsh-mobile-channels

[English](README.en.md) · MIT · DSH 插件 · Node.js ≥ 22 · 无需 root

把 **企业微信智能机器人 / 飞书 / 微信 ClawBot** 的消息接进 DeepSeek Harness（DSH）会话，回复（含图片、文件）推回 IM；
DSH 要执行需要审批的工具时，在 IM 里回复「同意 / 拒绝」即可。QQ 交给腾讯官方插件 `@tencent-connect/dsh-qqbot`，本插件只做探测和展示。
手机 DSH App 通过移动端插件现成的加密通道管理通道（扫码、配对码、白名单、会话、日志、待审批）。

> 只使用各平台**官方**接入方式（企微智能机器人长连接、飞书自建应用长连接、腾讯官方微信 ClawBot 插件 / iLink），
> 不做任何非官方个人微信方案。全部是出站连接，**不需要公网 IP、域名或证书**。

## 功能

| 通道 | 状态 | 接入方式 | 收 | 发 |
| --- | --- | --- | --- | --- |
| 企业微信 · 智能机器人 | 稳定 | 官方长连接 `wss://openws.work.weixin.qq.com`（Bot ID + Secret，或扫码创建） | 文本 / 图片 / 图文 / 语音转文字 / 文件 / 视频 | 原生流式气泡、Markdown、图片、文件 |
| 飞书 / Lark | 稳定 | 企业自建应用 + 官方 SDK 长连接（App ID + Secret，或扫码一键创建） | 文本 / 富文本 / 图片 / 文件 / 语音 / 视频 | 富文本 Markdown、图片、文件 |
| 微信 ClawBot（iLink） | Beta | 腾讯官方 ClawBot 插件，扫码绑定，HTTP 长轮询 | 私聊文本 / 图片 / 语音（带转写）/ 文件 / 视频 | 文本、图片、文件；24 小时窗口内 |
| QQ 机器人 | 外部 | 用腾讯官方 DSH 插件 `@tencent-connect/dsh-qqbot`；本插件只检测安装/加载状态并给安装命令 | — | — |
| 腾讯元宝 Bot | 骨架 | 协议未公开，只有凭据录入与状态占位，不收发消息 | — | — |

共同能力：

- **会话映射**：私聊一人一个 DSH 会话，群聊一群一个会话；`/new` 开新会话、`/stop` 停止本轮、`/status` `/whoami` `/help`，其余 `/xxx` 交给 DSH。
- **准入（默认拒绝陌生人）**：`pairing`（默认）/ `allowlist` / `open` / `disabled`；群里默认只响应 @ 机器人的名单内成员。
  能拿到扫码人身份的通道（飞书扫码、微信 ClawBot）扫码人自动成为主人；其余用 App 生成的 8 位一次性**配对码**私聊发给机器人。
- **IM 内审批**：DSH 要执行需审批的工具时，机器人在原对话里发提示，回复 **「同意」** 或 **「拒绝」**（多条待审批时带编号，如「同意 ab12」）；
  也可以在 App「消息通道 → 待审批」里处理。**默认 10 分钟无回复按拒绝处理**（`approvalTimeoutMs`）；可设 `approvalMode: reject` 一律拒绝。
- **媒体**：入站图片/文件下载后交给会话；回复 Markdown 里引用的本地文件（会话工作目录、系统临时目录内）作为图片/文件回传。
- **主动推送**：管理接口 `POST /push`，以及给其他插件用的 `ctx.reflect` 服务 `dshMobileChannels.push(channel, target, text)`（遵守各平台窗口与频控）。
- **两种运行形态**：默认在 DSH 进程内运行（embedded）；可选 `--daemon` 把通道长连接放进 systemd --user 守护进程，DSH 重启不掉线。

## 安装

要求：Node.js ≥ 22、DSH ≥ 0.2（`dsh` 命令在 PATH 里）、`pnpm`（`dsh plugin` 用它装包）。以**运行 DSH 的那个用户**执行，不要 sudo。

```sh
# 方式一：直接用 DSH 自带的插件命令（桌面版把 web 换成 desktop）
dsh plugin --profile web add https://github.com/qdmz/dsh-mobile-channels/releases/download/v0.1.0/dsh-mobile-channels-0.1.0.tgz --config.strict-dep-builds=false

# 方式二：一键脚本（做同样的事，并检查环境）
curl -fsSL https://raw.githubusercontent.com/qdmz/dsh-mobile-channels/v0.1.0/install.sh | bash

# 可选：守护进程形态（通道跑在 systemd --user 服务里，只绑 127.0.0.1:18790）
curl -fsSL https://raw.githubusercontent.com/qdmz/dsh-mobile-channels/v0.1.0/install.sh | bash -s -- --daemon
```

`--config.strict-dep-builds=false`：较新的 pnpm（实测 12.x）会因飞书 SDK 依赖 protobufjs 的构建脚本被忽略而报 `ERR_PNPM_IGNORED_BUILDS`，DSH 随后不会把插件登记进 profile；这个参数关掉该严格检查（protobufjs 的脚本不是必需的）。

装完**重启 DSH**（重新运行 `dsh web`）。脚本其他选项：`--profile <名>`、`--from <本地tgz|URL>`、`--port`、`--dsh-port`、`--uninstall`，见 `install.sh --help`。

> 本包**没有发布到 npm**（npm 上的 `dsh-channels`、`dsh-mobile-companion` 是别人的包，与本项目无关），请用上面的 Release 地址安装。

卸载：`dsh plugin --profile web remove dsh-mobile-channels`，或 `bash install.sh --uninstall`。状态目录 `~/.dsh/dsh-mobile-channels` 保留，不需要可手动删除。

## 各通道设置

> ⚠️ **一个机器人只能有一个接入方。** 企微「新连接踢掉旧连接」，飞书「同一应用多处连接只有随机一处收到消息」，微信「重新扫码让旧宿主失效」。
> 不要把本插件和 OpenClaw、社区 IM 插件、其他桥接程序接到**同一个**机器人 / 应用 / 微信号上。

### 企业微信 · 智能机器人

1. **新建一个智能机器人**，不要复用别的程序（例如服务器上已在跑的 muse 企微桥）正在用的机器人或应用——两边会互相踢下线，谁都收不到消息。
2. 两种方式任选：
   - App「消息通道 → 添加 → 企业微信 → 扫码创建」，用手机企业微信扫码确认（扫码创建用的是企业微信 CLI 同款接口，未写进开发者文档，可能变动）；
   - 或在企业微信管理后台「智能机器人 → 创建 → API 模式 → **长连接**」，拿到 **Bot ID** 和 **Secret** 填进 App。
3. 在 App 里生成配对码，用你的企业微信私聊机器人发送这串数字，成为主人。
4. 限制：同一会话 30 条/分钟、1000 条/小时；图片/语音/文件仅单聊；群里只有 @ 机器人才会收到；主动推送要求对方先给机器人发过消息。

### 飞书 / Lark

1. **新建一个企业自建应用**（不要复用别的程序正在用的应用）。
2. 两种方式任选：
   - App「添加 → 飞书 → 扫码创建」（官方 SDK `registerApp`，自动开好机器人能力、权限和事件，扫码人自动成为主人）；
   - 或在 [飞书开放平台](https://open.feishu.cn/app) 手动创建：添加「机器人」能力；权限 `im:message.p2p_msg:readonly`、`im:message.group_at_msg:readonly`、`im:message:send_as_bot`、`im:resource`；
     「事件与回调 → 事件配置」选择 **使用长连接接收事件**，订阅 `im.message.receive_v1`；发布版本（需租户管理员审核）；把 **App ID / App Secret** 填进 App，再用配对码绑定主人。
3. Lark 国际版在通道配置里设 `domain: lark`（扫码时会自动切换）。
4. 飞书长连接依赖可选依赖 `@larksuiteoapi/node-sdk`，安装失败时飞书通道显示 `sdk-missing`，其他通道不受影响。

### 微信 ClawBot（个人微信）

1. 确认手机微信 **「我 → 设置 → 插件」里有 ClawBot**（腾讯灰度放量，需较新版本客户端；没有就暂时用不了）。
2. App「添加 → 微信 ClawBot」显示二维码，**建议用一个非主力的微信号**扫码，并在微信里确认。
3. 手机上如果显示一串数字（PIN），把它输入 App。
4. 绑定成功后，**先用这个微信给 ClawBot 发一条消息**——之后机器人才能回复。
5. **24 小时窗口**：只能在你最近一次发消息后的 24 小时内回复/推送；过窗后 App 显示「窗口已关闭」，再发一条即可重新打开。
6. **一个微信号同时只能绑定一个宿主**，在别处重新扫码会让这里失效（状态 `already_bound` / 需重新登录）。
7. 只支持私聊，不支持群聊。腾讯保留限制、拦截和终止该通道的权利，请勿用于营销、客服或群发。

### QQ 机器人

用腾讯官方插件（MIT）：

```sh
dsh plugin --profile web add @tencent-connect/dsh-qqbot
```

装完重启 DSH，按其文档在 [QQ 开放平台](https://q.qq.com) 配置 AppID/AppSecret。本插件的 `/integrations/qqbot` 会显示它是否已安装、已加载、已启用。

### 腾讯元宝

目前只是骨架：可录入 AppID/AppSecret，状态显示「暂未支持」。等官方公开 Bot 协议后再实现。

## 手机 App 对接

App 不直连本插件，而是走 DSH 移动端插件现成的加密转发接口（需已配对设备）：

```http
POST /api/mobile/v1/extension/data
{ "service": "dsh-mobile-channels", "method": "GET", "path": "/api/dsh-channels/v1/info" }
```

能力探测判定：

| 返回 | 含义 |
| --- | --- |
| `ok:true, status:200`，`body` 里 `apiVersion ≥ 1` | 已安装可用；用 `features[]` 做功能开关，`version` 为包版本 |
| 外层 `code:"service-unknown"` | 没装，或装了还没重启 DSH |
| `ok:true, status:404` | 插件在但路由不在（旧版 / 守护进程没跑） |
| 外层 `code:"permission-denied"`（非 GET） | 该设备没有 `files.write` 权限，App 只读 |

`body` 是上游 JSON 的字符串，以 `{` 开头再 `JSON.parse`。

## 管理接口（`/api/dsh-channels/v1`）

完整说明见 [docs/API.md](docs/API.md)。

| 方法 路径 | 用途 |
| --- | --- |
| GET `/info` | 能力探测：版本、apiVersion、模式、通道种类与能力、features、QQ 集成、待审批数 |
| GET / POST `/channels` | 列表 / 新建 |
| GET / PATCH / DELETE `/channels/:id` | 详情 / 修改 / 删除 |
| POST `/channels/:id/enable` · `/disable` · `/test` | 启停、测试推送 |
| POST / GET / DELETE `/channels/:id/login`，POST `/channels/:id/login/pin` | 扫码登录、轮询、提交 PIN、取消 |
| POST `/channels/:id/pair-code` | 生成 8 位一次性配对码 |
| GET / PUT `/channels/:id/access`，DELETE `/channels/:id/access/:senderId` | 准入模式与名单 |
| GET `/approvals`，POST `/approvals/:id` | 待审批列表、同意/拒绝 |
| GET / DELETE `/sessions` | 会话映射、解绑 |
| GET `/logs` | 增量日志（凭据打码） |
| POST `/push` | 主动推送 |
| GET `/integrations`、`/integrations/qqbot` | QQ 官方插件状态与安装命令 |

## 配置

profile 的 `cordis.patch.yml` 里本插件的 `config`（或环境变量 `DSH_CHANNELS_*`）：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `approvalMode` | `im` | `im`：IM 里回复同意/拒绝；`reject`：一律拒绝 |
| `approvalTimeoutMs` | `600000` | 审批超时（按拒绝处理） |
| `maxInboundMB` / `maxOutboundMB` | `50` / `20` | 媒体大小上限 |
| `outboundRoots` | 会话 cwd + 临时目录 | 允许回传的本地文件目录 |
| `stateDir` | `$DSH_HOME/dsh-mobile-channels` | 状态目录 |
| `mode` | `embedded` | `bridge` 由 `install.sh --daemon` 自动写入 |

## 安全说明

- 管理接口挂在 DSH 自己的 web 端口上，**沿用 DSH 登录态**；App 经移动端插件的加密信封访问，不额外开端口。
- 守护进程形态的管理口和会话桥**只绑 127.0.0.1**，都要求随机生成的 Bearer 令牌（写在 `~/.config/dsh-mobile-channels/env`，权限 0600）；会话桥还拒绝非回环来源。
  不要把 18790 端口或 `/api/dsh-channels/bridge/*` 暴露到公网或局域网。
- 凭据存 `$DSH_HOME/dsh-mobile-channels/secrets.json`（0600），`state.json` 不含任何密钥；管理接口不回传明文凭据；日志里像凭据的字段一律打码。
- 默认 fail-closed：陌生人私聊只收到「未授权」提示，群里静默；审批超时按拒绝。
- 回复里的本地文件只在允许目录内才会回传，防止把任意文件发到 IM。
- 不需要、也不建议用 root 运行。

## 开发

```sh
npm test        # node --test test/*.test.js
```

## 许可

MIT © qdmz。设计参考了腾讯官方 `dsh-qqbot`、`openclaw-weixin` 协议文档及若干 MIT 社区 DSH 插件，未复制其代码。
