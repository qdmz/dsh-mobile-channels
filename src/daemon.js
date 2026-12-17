#!/usr/bin/env node
// 独立守护进程形态（dsh-mobile-companion --channels，systemd，127.0.0.1）。
// 通道长连接跑在这里，会话经 HttpDshBackend 调 DSH 插件的 bridge 路由。
// 环境变量：
//   DSH_CHANNELS_HOME     状态目录（默认 /var/lib/dsh-mobile-channels 或 ~/.dsh/dsh-mobile-channels）
//   DSH_CHANNELS_PORT     管理口（默认 18790，只绑 127.0.0.1）
//   DSH_CHANNELS_ADMIN_TOKEN   管理口令牌（必填；companion 安装时生成，写 /etc/dsh-mobile-channels/env 0600）
//   DSH_BRIDGE_URL        DSH 会话桥（默认 http://127.0.0.1:3080/api/dsh-channels/bridge/v1）
//   DSH_CHANNELS_BRIDGE_TOKEN  与 DSH 插件 bridgeToken 一致
import http from 'node:http'
import path from 'node:path'
import os from 'node:os'
import { readFileSync } from 'node:fs'
import { Gateway } from './core/gateway.js'
import { Store } from './core/store.js'
import { KINDS } from './adapters/index.js'
import { HttpDshBackend } from './backends/http.js'
import { createAdminHandler } from './admin/api.js'
import { detectQqbot } from './core/integrations.js'

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

export async function startDaemon (env = process.env) {
  const home = env.DSH_CHANNELS_HOME || path.join(os.homedir(), '.dsh', 'dsh-mobile-channels')
  const token = env.DSH_CHANNELS_ADMIN_TOKEN
  if (!token) throw new Error('DSH_CHANNELS_ADMIN_TOKEN 未设置（管理口不允许无令牌）')
  const store = new Store(home)
  const backend = new HttpDshBackend({ baseUrl: env.DSH_BRIDGE_URL || 'http://127.0.0.1:3080/api/dsh-channels/bridge/v1', token: env.DSH_CHANNELS_BRIDGE_TOKEN })
  const gateway = new Gateway({
    store, backend, kinds: KINDS,
    options: {
      approvalMode: env.DSH_CHANNELS_APPROVAL_MODE === 'reject' ? 'reject' : 'im',
      approvalTimeoutMs: Number(env.DSH_CHANNELS_APPROVAL_TIMEOUT_MS) || 10 * 60_000,
    },
  })
  const admin = createAdminHandler({ gateway, mode: 'daemon', version: VERSION, token, integrations: () => ({ qqbot: detectQqbot({ env }) }) })
  const server = http.createServer(async (req, res) => {
    if (!(await admin(req, res))) { res.writeHead(404); res.end() }
  })
  const port = Number(env.DSH_CHANNELS_PORT || 18790)
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve))
  await gateway.startAll()
  const stop = async () => { await gateway.stopAll(); server.close() }
  return { gateway, server, port: server.address().port, stop }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  startDaemon().then(({ port }) => console.log(`dsh-mobile-channels ${VERSION} listening 127.0.0.1:${port}`), (e) => { console.error(e.message); process.exit(1) })
  process.on('SIGTERM', () => process.exit(0))
}
