// 模拟 DSH 会话桥（与 backends/http.js 顶部协议一致）。回复 = 「DSH:」+ 用户原文，分两段流式推送。
import http from 'node:http'

export async function startMockDsh ({ token = 'bridge-secret', delayMs = 5, replyFn } = {}) {
  const sessions = new Map()
  const prompts = []
  const approvalWaiters = new Map() // id → resolve(outcome)
  const approvals = []
  let seq = 0
  const server = http.createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: { code: 'unauthorized', message: 'no' } })); return }
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}
    const seg = new URL(req.url, 'http://x').pathname.replace(/^\/bridge\/v1\//, '').split('/')
    if (seg[0] === 'sessions' && seg[1] === 'ensure') {
      let id = body.existing && sessions.has(body.existing) ? body.existing : null
      if (!id) { id = `mock-${++seq}`; sessions.set(id, { routeKey: body.routeKey, title: body.title, turns: 0 }) }
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, sessionId: id }))
      return
    }
    if (seg[0] === 'sessions' && seg[2] === 'prompt') {
      const id = decodeURIComponent(seg[1])
      const s = sessions.get(id)
      if (!s) { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: { code: 'no-session', message: id } })); return }
      s.turns++
      prompts.push({ sessionId: id, ...body })
      let r = replyFn ? await replyFn(body, s) : `DSH: ${body.text}`
      if (typeof r === 'string') r = { text: r }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (r.askApproval) {
        const aid = `ap-${++seq}`
        const outcome = new Promise((resolve) => approvalWaiters.set(aid, resolve))
        res.write(`data: ${JSON.stringify({ type: 'approval', id: aid, ...r.askApproval })}\n\n`)
        const o = await outcome
        approvals.push({ id: aid, outcome: o })
        r = { ...r, text: `${r.text}（审批结果：${o}）` }
      }
      const full = r.text
      const half = full.slice(0, Math.ceil(full.length / 2))
      res.write(`data: ${JSON.stringify({ type: 'delta', text: half })}\n\n`)
      await new Promise((r) => setTimeout(r, delayMs))
      res.write(`data: ${JSON.stringify({ type: 'delta', text: full })}\n\n`)
      res.write(`data: ${JSON.stringify({ type: 'done', text: full, reason: 'completed', files: r.files || [] })}\n\n`)
      res.end()
      return
    }
    if (seg[0] === 'sessions' && seg[2] === 'cancel') { res.writeHead(200); res.end('{"ok":true}'); return }
    if (seg[0] === 'approvals' && seg[1]) {
      const w = approvalWaiters.get(seg[1])
      approvalWaiters.delete(seg[1])
      w?.(body.outcome)
      res.writeHead(w ? 200 : 404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: !!w }))
      return
    }
    res.writeHead(404); res.end()
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${server.address().port}/bridge/v1`
  return { url, token, sessions, prompts, approvals, close: () => new Promise((r) => server.close(r)) }
}
