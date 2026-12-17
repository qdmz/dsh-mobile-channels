// DSH 插件入口（推荐形态：纯 Node、无需 root，装进 profile 即可）。
//   装进「DSH 移动端插件所在的 profile」（install.sh 自动识别）→ 重启 DSH
// 两种模式（配置 mode）：
//   embedded（默认）：各通道长连接跑在 DSH 进程里，消息经 ctx.agents 直进会话；管理接口挂 /api/dsh-channels/v1/*。
//   bridge：只挂会话桥 /api/dsh-channels/bridge/v1/*，通道跑在外部 systemd 守护进程里（dsh-mobile-companion --channels）。
// App 侧经移动端插件 /api/mobile/v1/extension/data（service=dsh-mobile-channels，见 package.json dshMobileDataServices）访问管理接口。
// 可选配置（profile cordis.patch.yml 里本插件 config，或环境变量）：
//   approvalMode: im | reject（默认 im：IM 里回复同意/拒绝 + App 待审批；超时拒绝）
//   approvalTimeoutMs: 600000      maxInboundMB: 50      maxOutboundMB: 20
//   outboundRoots: [目录…]         回复 Markdown 里引用的本地文件允许回传的目录（默认会话 cwd + 系统临时目录）
//   stateDir: 状态目录（默认 $DSH_HOME/dsh-mobile-channels）
import path from 'node:path'
import os from 'node:os'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import { Gateway } from './core/gateway.js'
import { Store } from './core/store.js'
import { LogRing } from './core/util.js'
import { KINDS } from './adapters/index.js'
import { InProcessDshBackend } from './backends/inprocess.js'
import { createAdminHandler, BASE } from './admin/api.js'
import { createBridgeHandler, BRIDGE_BASE } from './admin/bridge.js'
import { createQqbotHandler } from './admin/qqbot.js'
import { detectQqbot } from './core/integrations.js'
import { startRegistration, profileNameOf } from './core/registration.js'
import { InstanceLock } from './core/instance-lock.js'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-mobile-channels'
export const inject = ['agents', 'webServer']

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
const PKG_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const STANDBY_RETRY_MS = 30_000

export function apply (ctx, config = {}) {
  const mode = config.mode === 'bridge' ? 'bridge' : 'embedded'
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const store = new Store(config.stateDir || path.join(home, 'dsh-mobile-channels'))
  const log = new LogRing()
  const backend = new InProcessDshBackend(ctx, { log })
  const env = process.env
  const options = {
    approvalMode: (config.approvalMode || env.DSH_CHANNELS_APPROVAL_MODE) === 'reject' ? 'reject' : 'im',
    approvalTimeoutMs: Number(config.approvalTimeoutMs || env.DSH_CHANNELS_APPROVAL_TIMEOUT_MS) || 10 * 60_000,
    maxInboundBytes: (Number(config.maxInboundMB) || 50) * 1048576,
    maxOutboundBytes: (Number(config.maxOutboundMB) || 20) * 1048576,
    outboundRoots: Array.isArray(config.outboundRoots) ? config.outboundRoots : null,
  }
  const gateway = new Gateway({ store, backend, kinds: KINDS, log, options })
  // 自登记：确保移动端插件扫描的那个 profile node_modules 里有本包（见 core/registration.js）。
  const getRuntime = () => (typeof ctx.get === 'function' ? ctx.get('dshMobilePluginRuntime') : null)
  const ownProfile = profileNameOf(path.dirname(PKG_DIR))
  let registration = null
  ctx.effect(() => {
    registration = startRegistration({ getRuntime, pkgDir: PKG_DIR, name, log })
    return () => registration.stop()
  }, `${name}: register with dsh-mobile-plugin`)
  // 单实例：多个 profile 同时跑时只有一个进程连 IM（见 core/instance-lock.js）。
  const lock = mode === 'embedded' ? new InstanceLock(store.dir, { profile: ownProfile }) : null
  let instance = mode === 'embedded' ? { state: 'starting', pid: process.pid, profile: ownProfile } : null
  // 「当前 DSH 用的 profile」：优先移动端插件所在的那个（自登记结果），其次本插件所在的。
  const runningProfile = () => registration?.current()?.profile || ownProfile || null
  const integrations = () => ({ qqbot: detectQqbot({ ctx, profileDir: config.profileDir || null, runningProfile: runningProfile() }) })
  const qqbot = createQqbotHandler({ detect: () => integrations().qqbot, version: VERSION })
  const runtime = () => {
    const r = registration?.current() || { state: 'pending' }
    return {
      instance,
      registration: { state: r.state, profile: r.profile ?? null, ownProfile, ...(r.error ? { error: r.error } : {}) },
    }
  }
  const admin = createAdminHandler({ gateway, mode, version: VERSION, name, integrations, runtime })
  const bridge = createBridgeHandler({ backend, token: config.bridgeToken || env.DSH_CHANNELS_BRIDGE_TOKEN || null, approvalTimeoutMs: options.approvalTimeoutMs })

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: BASE, // 前缀表按「path 或 path/…」匹配，不能带尾斜杠
    // 会话桥自己验回环 + token；管理接口沿用 DSH 的登录态（App 经 extension/data 用 launchToken 换的会话进来）。
    auth: (request) => (pathOf(request?.url).startsWith(BRIDGE_BASE) ? 'anonymous' : 'required'),
    handler: async (req, res) => {
      if (await bridge(req, res)) return
      if (await qqbot(req, res)) return
      if (mode === 'embedded' && await admin(req, res)) return
      // bridge 模式：App 仍然只认 DSH 端口上的 /api/dsh-channels/v1/*，这里原样转给本机守护进程。
      if (mode === 'bridge' && config.daemonUrl) return proxyToDaemon(req, res, config.daemonUrl, config.daemonToken)
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: { code: 'not-found', message: 'not found' } }))
    },
  }), `${name}: routes`)

  if (mode === 'embedded') {
    ctx.effect(() => {
      let timer = null
      let running = false
      let disposed = false
      const attempt = (first) => {
        timer = null
        if (disposed) return
        let r
        try { r = lock.tryAcquire() } catch (e) { r = { held: true }; log.warn(null, 'lock-unavailable', { error: e }) }
        if (r.held) {
          if (!first) { store.reload(); log.info(null, 'standby-takeover', {}) }
          instance = { state: 'active', pid: process.pid, profile: ownProfile }
          running = true
          gateway.startAll().catch((e) => log.error(null, 'start-all-failed', { error: e }))
          return
        }
        if (first || instance?.state !== 'standby') log.warn(null, 'standby', { holderPid: r.holder?.pid, holderProfile: r.holder?.profile })
        instance = { state: 'standby', pid: process.pid, profile: ownProfile, holder: r.holder ? { pid: r.holder.pid, profile: r.holder.profile ?? null, startedAt: r.holder.startedAt ?? null } : null }
        timer = setTimeout(() => attempt(false), STANDBY_RETRY_MS)
        timer.unref?.()
      }
      attempt(true)
      return async () => {
        disposed = true
        if (timer) clearTimeout(timer)
        if (running) await gateway.stopAll()
        lock.release()
      }
    }, `${name}: channels`)
  }
  // 给别的插件（定时任务等）用的主动推送服务。
  ctx.reflect?.provide?.('dshMobileChannels', { push: (channel, target, text) => gateway.push(channel, target, text), version: VERSION })
}

/** webServer 交给 auth 选择器的 url 可能是 URL 对象或请求目标字符串。 */
function pathOf (u) {
  if (!u) return ''
  if (typeof u === 'object' && 'pathname' in u) return u.pathname
  try { return new URL(String(u), 'http://x').pathname } catch { return String(u) }
}

/** 把管理请求转给 127.0.0.1 上的守护进程（带管理令牌），响应原样回给调用方。 */
function proxyToDaemon (req, res, daemonUrl, token) {
  const u = new URL(req.url, daemonUrl)
  const up = http.request(u, { method: req.method, headers: { 'content-type': req.headers['content-type'] || 'application/json', authorization: `Bearer ${token}` } }, (r) => {
    res.writeHead(r.statusCode, { 'content-type': r.headers['content-type'] || 'application/json', 'cache-control': 'no-store' })
    r.pipe(res)
  })
  up.on('error', (e) => { res.writeHead(502, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: { code: 'daemon-unreachable', message: e.message } })) })
  req.pipe(up)
}
