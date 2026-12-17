// 管理接口：腾讯官方 QQ 插件的配置（经官方插件自己的 RPC，见 core/qqbot-rpc.js）。
//   GET   /v1/integrations/qqbot/status       安装/加载状态 + 绑定状态（含扫码二维码地址）+ 当前配置（无凭据）
//   POST  /v1/integrations/qqbot/credentials  { appId, appSecret }  手动填凭据（只写；保存后官方插件自动热重载）
//   POST  /v1/integrations/qqbot/qr           重新生成扫码绑定二维码（未绑定时）
//   POST  /v1/integrations/qqbot/unbind       解绑（删除官方插件 profile 里的凭据）
//   PATCH /v1/integrations/qqbot/config       { requireMention, streaming, messageHandlingMode, access:{…}, … }（官方白名单字段）
//   GET   /v1/integrations/qqbot/pair         配对码与名单（pair.status）
//   POST  /v1/integrations/qqbot/pair         { action: issue|end|manual|rename|revoke, …官方参数 }
// 只在插件跑在 DSH 进程里（embedded / bridge）时可用：请求带着 App 经移动端插件换来的会话 cookie，
// 原样转给同一个 DSH 端口上的官方端点。
import { BASE, send, readJson } from './api.js'
import { callQqbot, stripSecrets } from '../core/qqbot-rpc.js'

const PREFIX = `${BASE}/v1/integrations/qqbot/`
const SETTABLE = new Set(['requireMention', 'streaming', 'showToolResults', 'debug', 'provider', 'model', 'preset', 'groupPrompt', 'directPrompt', 'messageHandlingMode', 'access', 'cwd', 'sessionIdleTimeout'])
const PAIR_ACTIONS = { issue: 'pair.issue', end: 'pair.end', manual: 'pair.manual', rename: 'pair.rename', revoke: 'pair.revoke' }
export const QQ_SETUP_DOCS = 'https://bot.q.qq.com/wiki/'

const err = (code, message) => ({ ok: false, error: { code, message } })

export function createQqbotHandler ({ detect, call = callQqbot, version = null }) {
  return async function handle (req, res) {
    const url = new URL(req.url, 'http://x')
    if (!url.pathname.startsWith(PREFIX)) return false
    const sub = url.pathname.slice(PREFIX.length).replace(/\/+$/, '')
    const method = req.method
    const port = req.socket?.localPort
    const cookie = req.headers.cookie || ''
    const rpc = (endpoint, m, payload) => call({ port, cookie, endpoint, method: m, payload })
    const reply = (r, extra = {}) => r.ok
      ? send(res, 200, { ok: true, ...extra, result: stripSecrets(r.value) })
      : send(res, statusOf(r), { ok: false, error: r.error })
    try {
      const body = ['POST', 'PUT', 'PATCH'].includes(method) ? await readJson(req) : {}
      if (sub === 'status' && method === 'GET') {
        const integ = detect()
        const out = { ok: true, channelsVersion: version, integration: integ, setupDocs: QQ_SETUP_DOCS, platform: 'https://q.qq.com' }
        if (integ.loaded && integ.enabled !== false) {
          const [bind, config] = await Promise.all([rpc('bind', 'bind.state', {}), rpc('config', 'config.get', {})])
          out.bind = bind.ok ? stripSecrets(bind.value) : null
          out.config = config.ok ? stripSecrets(config.value?.config ?? null) : null
          if (!bind.ok) out.bindError = bind.error
          if (!config.ok) out.configError = config.error
          out.configurable = bind.ok
        } else {
          out.configurable = false
          out.restartHint = integ.state === 'installed-not-loaded'
            ? `官方 QQ 插件装在 profile「${integ.profile || '?'}」，但当前 DSH 没加载它。` + (integ.runningProfile && integ.profile !== integ.runningProfile ? `请装进当前 DSH 用的 profile：${integ.install?.command}，然后重启 DSH。` : '重启 DSH 后再试。')
            : integ.hint
        }
        return send(res, 200, out)
      }
      if (sub === 'credentials' && method === 'POST') {
        const appId = typeof body.appId === 'string' ? body.appId.trim() : ''
        const appSecret = typeof body.appSecret === 'string' ? body.appSecret.trim() : ''
        if (!appId || !appSecret) return send(res, 400, err('bad-request', 'AppID 和 AppSecret 都要填'))
        return reply(await rpc('bind', 'bind.manual', { appId, appSecret }), { reload: true })
      }
      if (sub === 'qr' && method === 'POST') return reply(await rpc('bind', 'bind.refresh', {}))
      if (sub === 'unbind' && method === 'POST') return reply(await rpc('bind', 'bind.unbind', {}), { reload: true })
      if (sub === 'config' && method === 'PATCH') {
        const patch = {}
        for (const [k, v] of Object.entries(body || {})) {
          if (k === 'appId' || k === 'appSecret') return send(res, 400, err('bad-request', '凭据请用 POST /credentials'))
          if (!SETTABLE.has(k)) return send(res, 400, err('bad-request', `不支持的字段 ${k}`))
          patch[k] = v
        }
        if (!Object.keys(patch).length) return send(res, 400, err('bad-request', '没有要修改的字段'))
        // 官方 config.set 要求带上「预期账号」（防跨账号写入）与改 access 时的 accessRevision：先读一次当前配置。
        const cur = await rpc('config', 'config.get', {})
        if (!cur.ok) return reply(cur)
        const c = cur.value?.config || {}
        const payload = { ...patch, expectedAppId: c.appId ? String(c.appId) : null }
        if (patch.access !== undefined) {
          payload.access = { ...(c.access || {}), ...patch.access }
          payload.accessRevision = c.accessRevision
        }
        return reply(await rpc('config', 'config.set', payload), { reload: true })
      }
      if (sub === 'pair' && method === 'GET') return reply(await rpc('account', 'pair.status', {}))
      if (sub === 'pair' && method === 'POST') {
        const m = PAIR_ACTIONS[body?.action]
        if (!m) return send(res, 400, err('bad-request', 'action 必须是 issue / end / manual / rename / revoke'))
        const { action: _a, ...payload } = body
        return reply(await rpc('account', m, payload))
      }
      return send(res, 404, err('not-found', `未知路径 ${url.pathname}`))
    } catch (e) {
      return send(res, e.status || 500, err(e.code || 'internal', e.message))
    }
  }
}

function statusOf (r) {
  const c = r.error?.code || ''
  if (c === 'qqbot/not-loaded') return 409
  if (c === 'qqbot/unauthorized') return 502
  if (c === 'qqbot/unreachable' || c === 'qqbot/bad-response') return 502
  if (c === 'qqbot/method-not-allowed') return 400
  if (c.startsWith('config/conflict') || c === 'config/account-changed') return 409
  if (c.endsWith('invalid') || c.endsWith('invalid-credentials') || c === 'pair/rejected' || c === 'bind/not-bound') return 400
  return 422
}
