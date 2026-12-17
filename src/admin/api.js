// 管理接口（App 管理页用）。挂载点：
//   插件模式：DSH webServer 的前缀路由 /api/dsh-channels/ ；App 经移动端插件已有的
//            POST /api/mobile/v1/extension/data（service = "dsh-mobile-channels"）走 v2 加密信封转进来。
//   守护进程：127.0.0.1:<port>/api/dsh-channels/ ，Authorization: Bearer <admin token>。
// 所有响应都是 JSON：成功 {ok:true,...}；失败 {ok:false,error:{code,message}}（HTTP 4xx/5xx）。
import { GATEWAY_API_VERSION, splitSensitiveConfig } from '../core/gateway.js'

export const BASE = '/api/dsh-channels'

export const FEATURES = ['qr-login', 'qr-pin', 'pair-code', 'allowlist', 'sessions', 'logs', 'push', 'media-in', 'media-out', 'approvals', 'integrations', 'wechat-window', 'approval-buttons', 'proxy', 'qqbot-config']

export function createAdminHandler ({ gateway, mode, version, name = 'dsh-mobile-channels', token = null, integrations = () => ({}), runtime = () => ({}) }) {
  return async function handle (req, res) {
    const url = new URL(req.url, 'http://x')
    if (!url.pathname.startsWith(BASE)) return false
    if (token && req.headers.authorization !== `Bearer ${token}`) return send(res, 401, { ok: false, error: { code: 'unauthorized', message: '缺少或错误的管理令牌' } })
    const p = url.pathname.slice(BASE.length).replace(/\/+$/, '') || '/'
    const seg = p.split('/').filter(Boolean) // ['v1','channels',':id','enable']
    const method = req.method
    try {
      if (seg[0] !== 'v1') return send(res, 404, err('not-found', `未知路径 ${p}`))
      const body = ['POST', 'PUT', 'PATCH'].includes(method) ? await readJson(req) : {}

      const rt = runtime() || {}
      // ── 能力探测 ──
      if (seg[1] === 'info' && method === 'GET') {
        const integ = integrations()
        return send(res, 200, {
          ok: true, name, version, apiVersion: GATEWAY_API_VERSION, mode, kinds: gateway.kindInfo(), features: FEATURES,
          ...(rt.instance ? { instance: rt.instance } : {}),
          ...(rt.registration ? { registration: rt.registration } : {}),
          integrations: Object.fromEntries(Object.entries(integ).map(([k, v]) => [k, { state: v.state, installed: v.installed, enabled: v.enabled, version: v.version }])),
          approvals: { mode: gateway.options.approvalMode, timeoutMs: gateway.options.approvalTimeoutMs, pending: gateway.approvals.list().length },
        })
      }

      // 另一个 DSH 进程持有通道锁：本进程只回能力探测，其余一律 503，免得两边同时改状态。
      if (rt.instance && rt.instance.state === 'standby') {
        const h = rt.instance.holder || {}
        return send(res, 503, err('standby', `消息通道正由另一个 DSH 进程运行（pid ${h.pid ?? '?'}${h.profile ? `，profile ${h.profile}` : ''}）。请在那个 DSH 上管理，或停掉它后本进程会在 30 秒内自动接管。`))
      }

      if (seg[1] === 'integrations' && method === 'GET') {
        const integ = integrations()
        if (!seg[2]) return send(res, 200, { ok: true, integrations: integ })
        // 子路径（如 qqbot/status）由集成自己的处理器负责（插件模式下先于本处理器）；走到这里说明当前形态没有它。
        if (seg[3]) return send(res, 404, err('not-found', `未知接口 ${method} ${p}`))
        if (!integ[seg[2]]) return send(res, 404, err('not-found', `未知集成 ${seg[2]}`))
        return send(res, 200, { ok: true, integration: integ[seg[2]] })
      }

      if (seg[1] === 'approvals') {
        if (!seg[2] && method === 'GET') {
          return send(res, 200, { ok: true, approvals: gateway.approvals.list({ channelId: url.searchParams.get('channel') || undefined }), recent: gateway.approvals.history.slice(-20).reverse() })
        }
        if (seg[2] && method === 'POST') {
          const decision = seg[3] === 'approve' || seg[3] === 'reject' ? seg[3] : body.decision
          if (!['approve', 'reject'].includes(decision)) return send(res, 400, err('bad-decision', 'decision 必须是 approve 或 reject'))
          return send(res, 200, { ok: true, approval: gateway.decideApproval(decodeURIComponent(seg[2]), decision, 'app') })
        }
      }

      if (seg[1] === 'channels') {
        const id = seg[2] ? decodeURIComponent(seg[2]) : null
        const action = seg[3]
        if (!id && method === 'GET') return send(res, 200, { ok: true, channels: Object.keys(gateway.store.state.channels).map((cid) => gateway.channelSummary(cid)) })
        if (!id && method === 'POST') {
          const cid = gateway.createChannel(body)
          if (body.enable) await gateway.startChannel(cid)
          return send(res, 201, { ok: true, channel: gateway.channelSummary(cid) })
        }
        if (!gateway.store.channel(id)) return send(res, 404, err('no-channel', `没有通道 ${id}`))
        if (!action) {
          if (method === 'GET') return send(res, 200, { ok: true, channel: gateway.channelSummary(id), config: gateway.store.channel(id).config, hasSecrets: Object.entries(gateway.store.secretOf(id)).filter(([, v]) => v !== null && v !== '' && v !== undefined).map(([k]) => k) })
          if (method === 'PATCH') {
            const { label, access } = body
            const split = body.config ? splitSensitiveConfig(body.config) : { config: null, secrets: {} }
            const config = split.config
            const secrets = body.secrets || Object.keys(split.secrets).length ? { ...(body.secrets || {}), ...split.secrets } : null
            gateway.store.upsertChannel(id, { ...(label ? { label } : {}), ...(config ? { config } : {}), ...(access ? { access: pickAccess(access) } : {}) })
            if (secrets) gateway.store.setSecret(id, secrets)
            if (gateway.adapters.has(id) && (config || secrets)) { await gateway.stopChannel(id, { keepEnabled: true }); await gateway.startChannel(id) }
            return send(res, 200, { ok: true, channel: gateway.channelSummary(id) })
          }
          if (method === 'DELETE') { await gateway.stopChannel(id); gateway.store.removeChannel(id); return send(res, 200, { ok: true }) }
        }
        if (action === 'enable' && method === 'POST') { await gateway.startChannel(id); return send(res, 200, { ok: true, channel: gateway.channelSummary(id) }) }
        if (action === 'disable' && method === 'POST') { await gateway.stopChannel(id); return send(res, 200, { ok: true, channel: gateway.channelSummary(id) }) }
        if (action === 'login') {
          // 扫码：POST 开始（或重新开始）/ GET 轮询 / DELETE 取消；POST login/pin {pin} 提交手机上显示的数字。
          if (seg[4] === 'pin' && method === 'POST') return send(res, 200, { ok: true, login: gateway.submitPin(id, body.pin) })
          if (method === 'POST') return send(res, 200, { ok: true, login: await gateway.login(id) })
          if (method === 'GET') return send(res, 200, { ok: true, login: gateway.loginStatus(id) })
          if (method === 'DELETE') return send(res, 200, { ok: true, login: gateway.cancelLogin(id) })
        }
        if (action === 'pair-code' && method === 'POST') return send(res, 200, { ok: true, pair: gateway.issuePairCode(id, body.ttlMs) })
        if (action === 'access') {
          if (method === 'GET') { const a = gateway.store.channel(id).access; return send(res, 200, { ok: true, access: a }) }
          if (method === 'PUT') { gateway.store.upsertChannel(id, { access: pickAccess(body) }); return send(res, 200, { ok: true, access: gateway.store.channel(id).access }) }
          if (method === 'DELETE' && seg[4]) {
            const sid = decodeURIComponent(seg[4])
            const a = gateway.store.channel(id).access
            gateway.store.upsertChannel(id, { access: { allow: (a.allow || []).filter((x) => x !== sid), ownerIds: (a.ownerIds || []).filter((x) => x !== sid) } })
            return send(res, 200, { ok: true, access: gateway.store.channel(id).access })
          }
        }
        if (action === 'test' && method === 'POST') { await gateway.push(id, body.target || {}, body.text || 'DSH 通道测试消息'); return send(res, 200, { ok: true }) }
      }

      if (seg[1] === 'sessions') {
        if (method === 'GET') {
          const ch = url.searchParams.get('channel')
          const rows = Object.entries(gateway.store.state.sessions).filter(([k]) => !ch || k.startsWith(`${ch}:`)).map(([routeKey, s]) => ({ routeKey, ...s }))
          return send(res, 200, { ok: true, sessions: rows })
        }
        if (method === 'DELETE' && seg[2]) { gateway.store.unbindSession(decodeURIComponent(seg[2])); return send(res, 200, { ok: true }) }
      }

      if (seg[1] === 'logs' && method === 'GET') {
        const after = Number(url.searchParams.get('after') || 0)
        return send(res, 200, { ok: true, logs: gateway.log.since(after, url.searchParams.get('channel'), Number(url.searchParams.get('limit') || 200)) })
      }

      if (seg[1] === 'push' && method === 'POST') { await gateway.push(body.channel, body.target || {}, body.text); return send(res, 200, { ok: true }) }

      return send(res, 404, err('not-found', `未知接口 ${method} ${p}`))
    } catch (e) {
      const status = e.code === 'bad-json' ? 400
        : ['unknown-kind', 'bad-proxy', 'channel-exists', 'proactive-unsupported', 'login-unsupported', 'use-official-plugin', 'bad-pin', 'no-target'].includes(e.code) ? 400
          : ['no-channel', 'no-approval'].includes(e.code) ? 404
            : ['window-expired', 'no-pending-login', 'channel-offline', 'paused'].includes(e.code) ? 409 : 500
      return send(res, status, err(e.code || 'internal', e.message))
    }
  }
}

function pickAccess (a) {
  const out = {}
  if (['pairing', 'allowlist', 'open', 'disabled'].includes(a.mode)) out.mode = a.mode
  if (['mention', 'off'].includes(a.groupMode)) out.groupMode = a.groupMode
  if (Array.isArray(a.allow)) out.allow = a.allow.map(String)
  if (Array.isArray(a.ownerIds)) out.ownerIds = a.ownerIds.map(String)
  return out
}

const err = (code, message) => ({ ok: false, error: { code, message } })

export function send (res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(obj))
  return true
}

export async function readJson (req, limit = 1024 * 1024) {
  let size = 0
  const chunks = []
  for await (const c of req) { size += c.length; if (size > limit) throw Object.assign(new Error('请求体过大'), { code: 'bad-json' }); chunks.push(c) }
  if (!chunks.length) return {}
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw Object.assign(new Error('请求体不是合法 JSON'), { code: 'bad-json' }) }
}
