# Changelog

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
