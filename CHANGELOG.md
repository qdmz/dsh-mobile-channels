# Changelog

## 0.2.3 — 2026-12-17

移动宿主在 profile 外（/opt/dsh-mobile）的安装支持；App 能可靠判断是否需要升级 / Install support for a mobile host living outside a profile; reliable upgrade detection for the app.

- `install.sh`：检测移动宿主进程（`host.js` 所在包为 dsh-mobile-plugin，不再要求路径里带 `dsh-mobile-plugin`，`/opt/dsh-mobile/host.js` 也能认出），读它的 `DSH_MOBILE_PROFILE_NODE_MODULES` / `DSH_MOBILE_PROFILE` / `DSH_HOME`（进程环境读不到时取 systemd 单元的 `Environment=` / `EnvironmentFile=`），装进宿主真正加载、移动端插件也会扫描的 profile；宿主的 `DSH_HOME` 与当前 shell 不同时跟随宿主；变量指向非 profile 目录时在那里放链接；没设变量时打印 systemd drop-in 修复命令（不改系统服务）；重启提示用检测到的单元名（如 `sudo systemctl restart dsh-host`）；宿主以 root 运行时允许 root 执行。重复执行幂等。
  `install.sh` detects the mobile host by package name (works for `/opt/dsh-mobile/host.js`), honours its `DSH_MOBILE_PROFILE_NODE_MODULES` / `DSH_MOBILE_PROFILE` / `DSH_HOME` (process env or systemd unit), links into custom scan dirs, prints a systemd drop-in fix when the variable is missing, names the unit to restart; idempotent.
- `/v1/info.features` 增加 `qqbot-config`（App 据此判断 QQ 配置接口是否可用；早于 0.2.2 的宿主没有该接口，App 1.0.12 显示升级提示）；`/v1/integrations/qqbot/status` 增加 `channelsVersion`；没有 QQ 处理器的形态对 `/v1/integrations/<id>/<子路径>` 回 404，不再落到通用集成详情。
  `features` gains `qqbot-config`; QQ status reports `channelsVersion`; integration sub-paths 404 instead of falling through.
- README 中英：「移动宿主在 profile 外」与「QQ 页没有二维码 / 填写框」两条排错；安装命令统一用 `releases/latest/download/install.sh`。
- 测试 72 项通过（新增 install.sh 检测 4 项：假 /proc + 假 systemctl 模拟 /opt/dsh-mobile 布局）。

## 0.2.2 — 2026-12-17

QQ 官方插件可在 App 里配置 / Configure the official QQ plugin from the app.

- 新增 `/v1/integrations/qqbot/{status,credentials,qr,unbind,config,pair}`：调用腾讯官方 `@tencent-connect/dsh-qqbot` 自己注册在 DSH 上的配置 RPC（`/api/dsh-qqbot/bind|config|account`，带调用方会话 cookie 转发），不自己写它的配置文件。支持**扫码绑定**（官方插件生成二维码地址，App 本地渲染、轮询状态）、手动 AppID / AppSecret（只写，所有返回剔除凭据字段）、解绑、白名单字段设置（自动带 expectedAppId / accessRevision）、配对码。官方插件写入它自己所在 profile 并热重载，无需重启，web / mobile profile 都可用；没被当前 DSH 加载时给出装进当前 profile 的命令。
  New QQ config endpoints proxying the official plugin's own RPC: QR binding, write-only AppID/AppSecret, unbind, settings, pair codes; hot reload, any profile.
- QQ 探测：优先看当前 DSH 用的 profile；安装命令指向当前 profile。
- 升级幂等：已手工修过的宿主（移动端插件 profile 里有指向别处的链接、或 `cordis.patch.yml` 里手写了 insert）可直接重跑安装脚本——链接换成正式安装，手写 insert 只提示不改；单实例锁新增同进程检测，插件被挂两次也只有一个实例运行通道。
  Idempotent upgrade over hand-fixed hosts; in-process single-instance guard.
- 测试 68 项通过；隔离 DSH 0.2.3-alpha.3（仅 127.0.0.1）+ 官方 dsh-qqbot 0.5.6 实测：扫码二维码地址、手动凭据写入与热重载（假凭据如实报「机器人不存在」）、设置保存、配对码、解绑全部经 App 协议跑通。

## 0.2.1 — 2026-12-17

修复「App 报 404 service-unknown」/ Fixes the app's `404 service-unknown` when DSH runs a non-`web` profile.

- 根因：DSH 移动端插件只在**它自己所在 profile** 的 `node_modules` 里登记第三方插件声明的数据服务；0.2.0 的说明和安装脚本固定装进 `web`，DSH 跑 `mobile`（无头移动宿主）/ `desktop` 等 profile 时插件既没被加载、也没被登记。
  Root cause: the mobile plugin registers third-party data services only from its own profile's `node_modules`; 0.2.0's docs and script always installed into `web`.
- `install.sh`：`--profile` 默认 `auto`——自动找出装了 dsh-mobile-plugin 的 profile 和正在运行的 DSH 用的 profile，全部装上并逐个校验（node_modules + profile bundles）；支持逗号多选、`--dry-run`；提示装在别处的旧副本；发现移动端插件以源码树方式运行时给出说明；`--uninstall` 默认从所有 profile 卸载并清理自登记链接；守护进程形态把 bridge 补丁写进每个目标 profile。
  `install.sh`: `--profile auto` (default) detects every profile with dsh-mobile-plugin plus the running profile, installs and verifies each; comma lists, `--dry-run`, stale-copy hints, source-tree warning; `--uninstall` cleans all profiles and links.
- 插件自登记：加载后若移动端插件扫描的 `node_modules` 里没有本包，就建一个指向自己的符号链接（Windows 用 junction），即时生效；`/v1/info` 新增 `registration`（state / profile / ownProfile）。
  Self-registration via a symlink in the mobile plugin's scan root; `/v1/info.registration`.
- 单实例锁：同机多个 DSH 进程都装了本插件时只有一个连 IM（`instance.lock`，识别 pid 复用），其余 `standby`：管理接口回 `503 standby`，`/v1/info.instance` 说明持有者，持有者退出后 30 秒内接管（接管前重读状态）。
  Single-instance lock; standby processes answer `503 standby` and take over within 30 s.
- README 中英文新增「排错」一节（service-unknown / not-found / standby / pnpm）。Bilingual troubleshooting section.
- 测试 65 项全部通过；隔离 DSH 0.2.3-alpha.3（仅 127.0.0.1、未连中转）上复现并验证：mobile profile + 插件装在 web → service-unknown；脚本 auto 装进 mobile 后 App 全流程通过；经 --patch 挂载时自登记生效；双进程 standby/接管。

## 0.2.0 — 2026-12-17

新增钉钉、Telegram 两个通道 / Adds DingTalk and Telegram channels.

- 钉钉（beta）：企业内部应用机器人 · 官方 Stream 模式（长连接，无需公网 IP）。按官方协议文档用 Node 自带 WebSocket 实现（不引入 `dingtalk-stream` SDK 及其 ws/axios 依赖）：一次性 ticket、ping/disconnect 处理、断线重新注册重连、空闲看门狗。
  单聊 + 群 @机器人；文本 / 富文本 / 图片 / 文件 / 语音（识别文字）/ 视频入站（`messageFiles/download`）；回复走 sessionWebhook Markdown，过期自动改走机器人 OpenAPI（`oToMessages/batchSend` / `groupMessages/send`）；
  图片 / 文件出站先 `media/upload` 换 media_id；单聊审批是带「同意 / 拒绝」按钮的 ActionCard。
- Telegram（beta）：Bot API 长轮询 `getUpdates`（无需 webhook / 公网 IP），offset 持久化；私聊 + 群（@ / 回复机器人 / `/命令@机器人`，隐私模式说明）；Markdown → Telegram HTML，被拒时退回纯文本；
  照片 / 文件 / 语音 / 视频入站（getFile，20 MB 上限提示）、sendPhoto（10 MB）/ sendDocument（50 MB）出站；「正在输入」；审批用内联键盘按钮，决定后自动收起；`t.me/<bot>?start=<配对码>` 深链配对；
  自动处理 webhook 冲突（deleteWebhook）与多处轮询 409。
- **出站代理**（Telegram）：`http` / `https` / `socks5` / `socks5h`，可带账号密码，纯 Node 实现（`src/core/net.js`），可复用服务器浏览器扩展的 tinyproxy；
  通道 `config.proxy` 或环境变量 `DSH_CHANNELS_TELEGRAM_PROXY`；`install.sh --daemon --telegram-proxy <url>`。带密码的代理地址只存进 secrets，接口与日志只显示打码形式。
- 网关：适配器可提供 `sendApproval`（原生审批按钮）与 `approvalClosed`（审批已决收起按钮）；`/start` 等同 `/help`；`/info.features` 新增 `approval-buttons`、`proxy`；新错误码 `bad-proxy`。
- 测试：新增钉钉 / Telegram 模拟服务器测试和代理（HTTP CONNECT / SOCKS5 / SOCKS5h）测试，共 57 项全部通过。

## 0.1.0 — 2026-12-17

首个公开版本 / First public release.

- 企业微信智能机器人：官方长连接、原生流式回复、扫码创建或 Bot ID/Secret、被踢下线进入 `kicked` 不自动重连。
- 飞书 / Lark：企业自建应用长连接（可选依赖 `@larksuiteoapi/node-sdk`）、`registerApp` 扫码一键创建、富文本 Markdown 回复。
- 微信 ClawBot（iLink，beta）：扫码绑定、PIN、游标持久化、24 小时窗口状态、私聊媒体收发。
- QQ：仅探测腾讯官方插件 `@tencent-connect/dsh-qqbot` 并给出安装命令；元宝：骨架。
- 准入：配对码 / 白名单 / 开放 / 禁用，默认 fail-closed；会话映射与 `/new` `/stop` `/status` 等命令。
- IM 内审批：回复「同意 / 拒绝」，App 待审批列表，默认 10 分钟超时按拒绝。
- 媒体收发、主动推送、日志（凭据打码）。
- 管理接口 v1 `/api/dsh-channels/v1/*`（`apiVersion: 1`），App 经移动端插件 `extension/data` 访问（`dshMobileDataServices`）。
- 可选 systemd --user 守护进程形态（`install.sh --daemon`，仅 127.0.0.1）。
- `install.sh` 一键安装 / 卸载。
