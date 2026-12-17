// DSH 侧「会话桥」路由（插件 bridge 模式）：给跑在 DSH 进程外的 dsh-mobile-channels 守护进程用。
// 协议见 backends/http.js 顶部注释；这里把它映射到 InProcessDshBackend。只接受回环 + Bearer bridgeToken。
import { randomUUID } from 'node:crypto'
import { send, readJson } from './api.js'

export const BRIDGE_BASE = '/api/dsh-channels/bridge/v1'

export function createBridgeHandler ({ backend, token, approvalTimeoutMs = 10 * 60_000 }) {
  // 守护进程形态的审批：DSH 侧的审批请求经正在进行的 prompt SSE 推给守护进程（{type:'approval'}），
  // 守护进程在 IM/App 拿到决定后 POST approvals/:id {outcome}；没有在途 SSE 或超时 → rejected。
  const streams = new Map()   // sessionId → res（正在进行的 prompt SSE）
  const asks = new Map()      // approvalId → {resolve, timer}
  const prior = backend.onApproval
  backend.onApproval = (sessionId, req) => {
    const res = streams.get(sessionId)
    if (!res) return prior ? prior(sessionId, req) : Promise.resolve('rejected')
    const id = randomUUID()
    return new Promise((resolve) => {
      const timer = setTimeout(() => { asks.delete(id); resolve('rejected') }, approvalTimeoutMs)
      asks.set(id, { resolve: (o) => { clearTimeout(timer); asks.delete(id); resolve(o) } })
      req.signal?.addEventListener?.('abort', () => asks.get(id)?.resolve('cancelled'), { once: true })
      res.write(`data: ${JSON.stringify({ type: 'approval', id, toolName: req.toolName || null, reason: req.reason || null, callId: req.callId || null })}\n\n`)
    })
  }
  return async function handle (req, res) {
    const url = new URL(req.url, 'http://x')
    if (!url.pathname.startsWith(BRIDGE_BASE)) return false
    const ra = req.socket?.remoteAddress || ''
    if (!/^(127\.|::1$|::ffff:127\.)/.test(ra)) return send(res, 403, { ok: false, error: { code: 'loopback-only', message: '会话桥只接受本机回环' } })
    if (!token || req.headers.authorization !== `Bearer ${token}`) return send(res, 401, { ok: false, error: { code: 'unauthorized', message: 'bridge token 不对' } })
    const seg = url.pathname.slice(BRIDGE_BASE.length).split('/').filter(Boolean)
    const body = req.method === 'POST' ? await readJson(req, 32 * 1024 * 1024) : {}
    try {
      if (seg[0] === 'sessions' && seg[1] === 'ensure') return send(res, 200, { ok: true, sessionId: await backend.ensureSession(body.routeKey, body) })
      if (seg[0] === 'approvals' && seg[1] && req.method === 'POST') {
        const a = asks.get(decodeURIComponent(seg[1]))
        if (!a) return send(res, 404, { ok: false, error: { code: 'no-approval', message: '没有这条审批（已超时或已处理）' } })
        a.resolve(body.outcome === 'allowed-once' ? 'allowed-once' : body.outcome === 'cancelled' ? 'cancelled' : 'rejected')
        return send(res, 200, { ok: true })
      }
      if (seg[0] === 'sessions' && seg[2] === 'cancel') { await backend.cancel(decodeURIComponent(seg[1])); return send(res, 200, { ok: true }) }
      if (seg[0] === 'sessions' && seg[2] === 'prompt') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
        const ac = new AbortController()
        const sid = decodeURIComponent(seg[1])
        streams.set(sid, res)
        res.on('close', () => { if (streams.get(sid) === res) streams.delete(sid); if (!res.writableEnded) ac.abort() })
        const attachments = (body.attachments || []).map((a) => ({ ...a, fetch: a.dataBase64 ? async () => Buffer.from(a.dataBase64, 'base64') : null }))
        try {
          const r = await backend.prompt(decodeURIComponent(seg[1]), { ...body, attachments }, { signal: ac.signal, onDelta: (t) => res.write(`data: ${JSON.stringify({ type: 'delta', text: t })}\n\n`) })
          res.write(`data: ${JSON.stringify({ type: 'done', ...r })}\n\n`)
        } catch (e) {
          res.write(`data: ${JSON.stringify({ type: 'done', reason: 'error', error: e.message, code: e.code })}\n\n`)
        }
        if (streams.get(sid) === res) streams.delete(sid)
        res.end()
        return true
      }
      return send(res, 404, { ok: false, error: { code: 'not-found', message: url.pathname } })
    } catch (e) {
      return send(res, 500, { ok: false, error: { code: e.code || 'internal', message: e.message } })
    }
  }
}
