# dsh-mobile-channels

[English](README.en.md) · MIT · DSH 插件 · Node.js ≥ 22 · 无需 root

把 **企业微信智能机器人 / 飞书 / 微信 ClawBot / 钉钉 / Telegram** 的消息接进 DeepSeek Harness（DSH）会话，回复（含图片、文件）推回 IM；
DSH 要执行需要审批的工具时，在 IM 里回复「同意 / 拒绝」（Telegram 直接点按钮）即可。QQ 交给腾讯官方插件 `@tencent-connect/dsh-qqbot`，本插件只做探测和展示。
手机 DSH App 通过移动端插件现成的加密通道管理通道（扫码、配对码、白名单、会话、日志、待审批）。

> 只使用各平台**官方**接入方式（企微智能机器人长连接、飞书自建应用长连接、腾讯官方微信 ClawBot 插件 / iLink、钉钉 Stream 模式、Telegram Bot API 长轮询），
> 不做任何非官方个人微信方案。全部是出站连接，**不需要公网 IP、域名或证书**。Telegram 在中国大陆服务器上需要配置出站代理（见下文）。

## 功能

| 通道 | 状态 | 接入方式 | 收 | 发 |
| --- | --- | --- | --- | --- |
| 企业微信 · 智能机器人 | 稳定 | 官方长连接 `wss://openws.work.weixin.qq.com`（Bot ID + Secret，或扫码创建） | 文本 / 图片 / 图文 / 语音转文字 / 文件 / 视频 | 原生流式气泡、Markdown、图片、文件 |
| 飞书 / Lark | 稳定 | 企业自建应用 + 官方 SDK 长连接（App ID + Secret，或扫码一键创建） | 文本 / 富文本 / 图片 / 文件 / 语音 / 视频 | 富文本 Markdown、图片、文件 |
| 微信 ClawBot（iLink） | Beta | 腾讯官方 ClawBot 插件，扫码绑定，HTTP 长轮询 | 私聊文本 / 图片 / 语音（带转写）/ 文件 / 视频 | 文本、图片、文件；24 小时窗口内 |
| 钉钉 · 企业内部应用机器人 | Beta | 官方 Stream 模式长连接（AppKey + AppSecret） | 单聊 / 群 @：文本 / 富文本 / 图片；单聊另有文件 / 语音（带识别文字）/ 视频 | Markdown（sessionWebhook，过期改走机器人 OpenAPI）、图片、文件 |
| Telegram | Beta | Bot API 长轮询 `getUpdates`（@BotFather token），支持 HTTP / SOCKS5 出站代理 | 私聊 / 群：文本 / 照片 / 文件 / 语音 / 视频（≤20 MB） | Markdown→HTML、照片（≤10 MB）、文件（≤50 MB）、审批按钮 |
| QQ 机器人 | 外部 | 用腾讯官方 DSH 插件 `@tencent-connect/dsh-qqbot`；本插件只检测安装/加载状态并给安装命令 | — | — |
| 腾讯元宝 Bot | 骨架 | 协议未公开，只有凭据录入与状态占位，不收发消息 | — | — |

共同能力：

- **会话映射**：私聊一人一个 DSH 会话，群聊一群一个会话；`/new` 开新会话、`/stop` 停止本轮、`/status` `/whoami` `/help`，其余 `/xxx` 交给 DSH。
- **准入（默认拒绝陌生人）**：`pairing`（默认）/ `allowlist` / `open` / `disabled`；群里默认只响应 @ 机器人的名单内成员。
  能拿到扫码人身份的通道（飞书扫码、微信 ClawBot）扫码人自动成为主人；其余用 App 生成的 8 位一次性**配对码**私聊发给机器人。
- **IM 内审批**：DSH 要执行需审批的工具时，机器人在原对话里发提示，回复 **「同意」** 或 **「拒绝」**（多条待审批时带编号，如「同意 ab12」）；
  Telegram 提示下方带「✅ 同意 / ⛔ 拒绝」内联按钮，钉钉单聊是带两个按钮的卡片（按钮不可用时照样可以打字回复）；
  也可以在 App「消息通道 → 待审批」里处理。**默认 10 分钟无回复按拒绝处理**（`approvalTimeoutMs`）；可设 `approvalMode: reject` 一律拒绝。
- **媒体**：入站图片/文件下载后交给会话；回复 Markdown 里引用的本地文件（会话工作目录、系统临时目录内）作为图片/文件回传。
- **主动推送**：管理接口 `POST /push`，以及给其他插件用的 `ctx.reflect` 服务 `dshMobileChannels.push(channel, target, text)`（遵守各平台窗口与频控）。
- **两种运行形态**：默认在 DSH 进程内运行（embedded）；可选 `--daemon` 把通道长连接放进 systemd --user 守护进程，DSH 重启不掉线。

## 安装

要求：Node.js ≥ 22、DSH ≥ 0.2（`dsh` 命令在 PATH 里）、`pnpm`（`dsh plugin` 用它装包）。以**运行 DSH 的那个用户**执行，不要 sudo。

**本插件必须和 DSH 移动端插件（dsh-mobile-plugin）装在同一个 DSH profile 里**——移动端插件只在它自己所在 profile 的 `node_modules` 里找第三方插件声明的服务，装错 profile 时 App 会报 `404 service-unknown`（见下面「排错」）。这个 profile 不一定是 `web`：无头移动宿主默认用 `mobile`，桌面版用 `desktop`。

```sh
# 推荐：一键脚本（自动找出装了移动端插件的 profile 和正在运行的 DSH 用的 profile，全部装上）
curl -fsSL https://github.com/qdmz/dsh-mobile-channels/releases/latest/download/install.sh | bash

# 手动：先查移动端插件在哪个 profile（profiles/ 后面那一段就是名字），再装进去
ls -d ~/.dsh/profiles/*/node_modules/dsh-mobile-plugin
dsh plugin --profile <名字> add https://github.com/qdmz/dsh-mobile-channels/releases/download/v0.2.3/dsh-mobile-channels-0.2.3.tgz --config.strict-dep-builds=false

# 可选：守护进程形态（通道跑在 systemd --user 服务里，只绑 127.0.0.1:18790）
curl -fsSL https://github.com/qdmz/dsh-mobile-channels/releases/latest/download/install.sh | bash -s -- --daemon
```

GitHub Release 下载慢时，脚本也可以从 `https://cdn.jsdelivr.net/gh/qdmz/dsh-mobile-channels@v0.2.3/install.sh` 或 `https://raw.githubusercontent.com/qdmz/dsh-mobile-channels/v0.2.3/install.sh` 取（插件包本身仍从 Release 下载，可用 `--from <本地tgz>` 指定）。

`--config.strict-dep-builds=false`：较新的 pnpm（实测 12.x）会因飞书 SDK 依赖 protobufjs 的构建脚本被忽略而报 `ERR_PNPM_IGNORED_BUILDS`，DSH 随后不会把插件登记进 profile；这个参数关掉该严格检查（protobufjs 的脚本不是必需的）。

装完**重启 DSH**（用你平时启动它的那条命令：`dsh web`、`dsh mobile`、移动宿主服务等）。脚本选项：`--profile <名[,名]>`（默认 `auto`）、`--from <本地tgz|URL>`、`--dry-run`（只看检测结果）、`--daemon`、`--port`、`--dsh-port`、`--telegram-proxy`、`--uninstall`，见 `install.sh --help`。

> 本包**没有发布到 npm**（npm 上的 `dsh-channels`、`dsh-mobile-companion` 是别人的包，与本项目无关），请用上面的 Release 地址安装。

**从 0.1.x / 0.2.0 升级**：重新执行一键脚本（守护进程形态带 `--daemon`），然后重启 DSH。通道、名单、会话和凭据都在状态目录里，升级不受影响。按 0.2.0 旧说明装进了 `web`、而 DSH 实际跑的是别的 profile 的，脚本会补装到正确的 profile，并提示 `web` 里那份可以删掉（留着也无害）。已经**手工修过**的宿主（移动端插件 profile 里建了指向别处的链接、或在 `cordis.patch.yml` 里手写了 insert）也可以直接重跑：链接会换成正式安装，手写的 insert 只提示不改；即使插件被挂了两次，单实例锁也保证只有一个实例运行通道。

**0.2.1 起的两层保护**：
- 自登记：插件被加载后，若发现移动端插件扫描的 `node_modules` 里没有自己（例如经 `--patch` 从别处挂进来），会在那里建一个指向自己的符号链接，移动端插件下次请求就能看到，不用重启。
- 单实例：同一台机器上多个 DSH 进程都装了本插件时，只有一个进程连 IM（锁文件 `~/.dsh/dsh-mobile-channels/instance.lock`），其余进程的管理接口回 `503 standby` 并说明是哪个进程在跑；那个进程退出后 30 秒内自动接管。

卸载：`curl -fsSL https://github.com/qdmz/dsh-mobile-channels/releases/latest/download/install.sh | bash -s -- --uninstall`（从所有装过的 profile 卸掉，并删自登记链接），或 `dsh plugin --profile <名字> remove dsh-mobile-channels`。状态目录 `~/.dsh/dsh-mobile-channels` 保留，不需要可手动删除。

## 排错

**App「消息通道」页显示 `HTTP 404 · service-unknown 没有登记这个服务：dsh-mobile-channels`**

意思是：移动端插件在**它自己所在 profile** 的 `node_modules` 里没找到声明 `dsh-mobile-channels` 服务的包。常见原因：

1. 插件装进了 DSH 没在用的 profile（最常见：按旧说明装进了 `web`，而 DSH 跑的是 `mobile` / `desktop` / 其它 profile）。App 1.0.11 起会区分「没加载」和「已加载但没登记」。
2. 装好后没重启 DSH。
3. 移动端插件放在 profile 外运行（例如 `/opt/dsh-mobile/host.js`，systemd 服务 `dsh-host`）：它默认只扫自己包外面的目录，看不到 profile 里装的第三方插件。见下面「移动宿主在 profile 外（/opt/dsh-mobile）」。

检查：

```sh
ls -d ~/.dsh/profiles/*/node_modules/dsh-mobile-plugin     # 移动端插件在哪个 profile
ls -d ~/.dsh/profiles/*/node_modules/dsh-mobile-channels   # 本插件在哪个 profile（两者要有交集）
ps -eo args | grep -E 'dsh|host\.js' | grep -v grep       # DSH 实际用哪个 profile 启动
curl -fsSL https://github.com/qdmz/dsh-mobile-channels/releases/latest/download/install.sh | bash -s -- --dry-run   # 看脚本的检测结果
```

修复：执行一键脚本（或手动 `dsh plugin --profile <移动端插件所在 profile> add …tgz`），重启 DSH，在 App 里点「重新检测」。

**移动宿主在 profile 外（例如 `/opt/dsh-mobile`，服务 `dsh-host`）**

这种布局里 DSH 加载的是 `$DSH_HOME/profiles/<DSH_MOBILE_PROFILE，默认 mobile>` 里的插件，但移动端插件找第三方服务的目录由环境变量 `DSH_MOBILE_PROFILE_NODE_MODULES` 决定，没设时是它自己包外面的目录。做法：

1. 给服务加一次环境变量（之后升级不用再做）：
   ```sh
   sudo mkdir -p /etc/systemd/system/dsh-host.service.d
   printf '[Service]\nEnvironment=DSH_MOBILE_PROFILE_NODE_MODULES=/home/<用户>/.dsh/profiles/mobile/node_modules\n' | sudo tee /etc/systemd/system/dsh-host.service.d/dsh-channels.conf
   sudo systemctl daemon-reload
   ```
2. 以服务的运行用户执行一键脚本。0.2.3 起脚本会读宿主进程（或 systemd 单元 `Environment=` / `EnvironmentFile=`）里的 `DSH_MOBILE_PROFILE_NODE_MODULES`、`DSH_MOBILE_PROFILE`、`DSH_HOME`，直接装进那个 profile；变量没设时打印上面这条修复命令；变量指向的不是 profile 目录时，装进 profile 后再在那个目录放一个链接。已经手工设过变量的宿主重跑脚本也不会重复改动。
3. `sudo systemctl restart dsh-host`，App 里点「重新检测」。

**QQ 机器人页只显示「已加载，但还没配置 AppID / AppSecret」，没有二维码和填写框**：服务器上的本插件早于 0.2.2（或升级后还没重启 DSH），没有 QQ 配置接口。执行一键脚本升级到最新版并重启 DSH。App 1.0.12 起会直接显示「需升级」和升级命令。

**`HTTP 404 · not-found` / `upstream-unreachable`**：服务登记上了，但插件路由不在——多半是装好后没重启 DSH，或守护进程形态的服务没在跑（`systemctl --user status dsh-mobile-channels`）。

**`503 standby`**：这台机器上另一个 DSH 进程正在运行消息通道（错误信息里有 pid 和 profile）。连到那个 DSH 管理，或停掉它。

**`ERR_PNPM_IGNORED_BUILDS`**：加 `--config.strict-dep-builds=false`（一键脚本已自带）。

## 各通道设置

> ⚠️ **一个机器人只能有一个接入方。** 企微「新连接踢掉旧连接」，飞书、钉钉「同一应用多处连接只有随机一处收到消息」，微信「重新扫码让旧宿主失效」，Telegram「两处同时轮询互相踢（409）」。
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

### 钉钉 · 企业内部应用机器人（Stream 模式）

需要企业管理员或有「开发者权限」的成员操作。

1. 打开 [钉钉开发者后台](https://open-dev.dingtalk.com) → 应用开发 → **企业内部应用** → 创建应用（**新建一个**，不要复用别的程序正在用的应用）。
2. 应用详情 → 应用能力 → 添加应用能力 → **机器人** → 填写机器人名称、简介、头像；**消息接收模式选「Stream 模式」**（不用填回调地址）→ 保存。
3. 「凭证与基础信息」里复制 **Client ID（原 AppKey）** 和 **Client Secret（原 AppSecret）**。机器人页面的 **RobotCode** 一般就等于 AppKey；不一样时在通道配置里填 `robotCode`。
4. 「权限管理」里开通 **企业内机器人发消息权限**（`qyapi_robot_sendmsg`；主动发消息、下载用户发来的图片/文件都靠它）。
5. 「版本管理与发布」→ 创建版本 → 选择可见范围（谁能搜到并使用这个机器人）→ **发布**。不发布的话只有开发者自己能在测试群里用。
6. App「消息通道 → 添加 → 钉钉」填 AppKey / AppSecret（可选 robotCode）并启用，状态变为「在线」。
7. 在钉钉里搜索机器人名字发起单聊（或把机器人加进内部群），把 App 生成的 8 位配对码发给它，成为主人。

说明：

- 单聊直接收；群里只收 **@机器人** 的消息，且群里收不到文件 / 语音 / 视频（钉钉限制）。
- 回复优先用消息自带的 `sessionWebhook`（Markdown），过期后自动改走机器人 OpenAPI；图片、文件一律走 OpenAPI（先上传换 media_id）。
  钉钉文件消息官方只列出 doc/docx/xls/xlsx/ppt/pptx/zip/pdf/rar 等类型，其他类型可能发送失败（失败会在对话里提示）。
- 审批：单聊里是带「同意 / 拒绝」两个按钮的卡片（按钮等于替你发送「同意 编号」）；群里请 **@机器人 同意**。
- 钉钉允许同一应用建多条 Stream 连接，但每条消息只随机推给其中一条——务必一个应用只接一处。

### Telegram

1. 在 Telegram 里找 **@BotFather** → `/newbot` → 起名 → 得到 **token**（形如 `123456789:AA…`）。
2. 群聊：把机器人拉进群。默认开启的 **隐私模式**下机器人只收到 `/命令`、**@机器人** 和**回复机器人**的消息——本插件在群里本来也只响应这些，保持默认即可；
   想让它看到所有消息再用 @BotFather → `/setprivacy` → Disable（改完要把机器人移出群再拉回来才生效）。
3. **中国大陆服务器连不上 `api.telegram.org`，必须配出站代理**（见下）。
4. App「消息通道 → 添加 → Telegram」填 token（和代理）并启用；状态里能看到机器人用户名。
5. 私聊机器人发送 App 生成的配对码；也可以直接打开 `https://t.me/<机器人用户名>?start=<配对码>`，点「开始」即完成配对。

**出站代理**（通道配置 `proxy`，或全局环境变量 `DSH_CHANNELS_TELEGRAM_PROXY`）：

| 写法 | 说明 |
| --- | --- |
| `http://127.0.0.1:8888` | HTTP 代理（CONNECT 隧道）。例如服务器浏览器扩展 `--with-proxy` 装的本机 tinyproxy、squid，或你自己的代理 |
| `http://user:pass@host:port` / `https://…` | 带认证的 HTTP 代理 / 到代理这一跳也走 TLS |
| `socks5h://127.0.0.1:1080` | SOCKS5，**域名交给代理解析**（推荐：本机 DNS 可能被污染） |
| `socks5://user:pass@host:port` | SOCKS5，域名在本机解析 |

- 代理本身必须能访问 `api.telegram.org:443`（例如在境外机器上，或本机代理再转发出去）。本机 tinyproxy 自己没有境外出口是不够的。
- 带账号密码的代理地址会被当作凭据存进 `secrets.json`；`state.json`、管理接口和日志里只显示 `http://***@host:port`。
- 留空 `proxy` = 直连；`DSH_CHANNELS_TELEGRAM_PROXY` 只在通道没写 `proxy` 时生效。代理只用于 Telegram，其他通道直连。
- 连不上时状态是 `reconnecting`，错误里会写「中国大陆服务器需要配置代理」或代理的具体错误（不可达 / 认证失败 / 拒绝）。

限制：机器人只能下载 ≤20 MB 的文件（更大的会在消息里提示没能读取）；照片 ≤10 MB（更大的图改为文件发送）、其他文件 ≤50 MB。
同一个 token 只能有一处在轮询（另一处会被 409 踢）；之前配过 webhook 的机器人会被自动 `deleteWebhook`（不丢待收消息）。
长回复按 4096 字分段；DSH 的 Markdown 会转成 Telegram HTML（粗体、斜体、删除线、代码、链接、引用），转换后仍被拒时自动退回纯文本。

### QQ 机器人

用腾讯官方插件（MIT）：

```sh
dsh plugin --profile <移动端插件所在 profile，通常与本插件相同> add @tencent-connect/dsh-qqbot
```

装完重启 DSH。**0.2.2 起可以直接在手机 App「消息通道 → QQ 机器人」里配置**（需 App 1.0.11+，建议 1.0.12+）：

- **扫码绑定（推荐）**：官方插件向 QQ 申请绑定二维码，App 在手机上画出来，用手机 QQ 扫码确认即自动创建并绑定机器人，凭据由官方插件保存；
- **手动填写**：在 [QQ 开放平台](https://q.qq.com) 创建机器人，「开发设置」里复制 AppID / AppSecret 填进去（AppSecret 只写，任何接口都不回传）；上线前在「沙箱配置」里加入自己的 QQ 或测试群；
- 绑定后可改：群聊需 @、私聊流式、显示工具结果、忙时排队/插话、私聊/群聊/斜杠命令的访问模式（所有人/白名单/关闭），生成主人/私聊/群配对码（在 QQ 里把配对码发给机器人即加入白名单），解绑。

实现方式：本插件不自己写官方插件的配置，而是调用官方插件在 DSH 上注册的配置接口（`/api/dsh-qqbot/bind|config|account`，经 DSH 登录态）。官方插件把凭据写进**它自己所在 profile** 的 `cordis.patch.yml` 并自动热重载，**不需要重启 DSH**；所以它装在 web 还是 mobile 都行，只要被当前运行的 DSH 加载。装在了别的 profile、当前 DSH 没加载时，App 会给出装进当前 profile 的命令。接口见 [docs/API.md](docs/API.md)。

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

环境变量 `DSH_CHANNELS_TELEGRAM_PROXY`：Telegram 通道没写 `proxy` 时用的默认代理（守护进程形态写进 `~/.config/dsh-mobile-channels/env`；嵌入模式需在启动 DSH 的环境里设置）。

各通道自己的配置（App 里填，或 `POST/PATCH /channels` 的 `secrets` / `config`）：

| 通道 | secrets（只进 secrets.json） | config |
| --- | --- | --- |
| 钉钉 `dingtalk` | `appKey`、`appSecret` | `robotCode`（默认 = appKey） |
| Telegram `telegram` | `botToken` | `proxy`（带密码时自动转存 secrets）、`parseMode`（`html` 默认 / `plain`） |

## 安全说明

- 管理接口挂在 DSH 自己的 web 端口上，**沿用 DSH 登录态**；App 经移动端插件的加密信封访问，不额外开端口。
- 守护进程形态的管理口和会话桥**只绑 127.0.0.1**，都要求随机生成的 Bearer 令牌（写在 `~/.config/dsh-mobile-channels/env`，权限 0600）；会话桥还拒绝非回环来源。
  不要把 18790 端口或 `/api/dsh-channels/bridge/*` 暴露到公网或局域网。
- 凭据存 `$DSH_HOME/dsh-mobile-channels/secrets.json`（0600），`state.json` 不含任何密钥（带密码的代理地址也按凭据存）；管理接口不回传明文凭据；日志里像凭据的字段一律打码。
- 默认 fail-closed：陌生人私聊只收到「未授权」提示，群里静默；审批超时按拒绝。
- 回复里的本地文件只在允许目录内才会回传，防止把任意文件发到 IM。
- 不需要、也不建议用 root 运行。

## 开发

```sh
npm test        # node --test test/*.test.js
```

## 许可

MIT © qdmz。设计参考了腾讯官方 `dsh-qqbot`、`openclaw-weixin` 协议文档及若干 MIT 社区 DSH 插件，未复制其代码。
