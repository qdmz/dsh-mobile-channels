# Changelog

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
