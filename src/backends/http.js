// HttpDshBackend：独立守护进程（systemd）经回环 HTTP 调「DSH 侧会话桥」。
// 桥协议 v1（由本包在 DSH 里以 bridge 模式挂出，路径 /api/dsh-channels/bridge/v1/；测试里由 mock DSH 实现）：
//   POST sessions/ensure            {routeKey, existing, title, cwd, source}      → {sessionId}
//   POST sessions/:id/prompt        {text, attachments, sender, channel}         → text/event-stream
//        data: {"type":"delta","text":"<到目前为止的全文>"}
//        data: {"type":"approval","id":"…","toolName":"…","reason":"…"}   → 守护进程决定后 POST approvals/:id {outcome}
//        data: {"type":"done","text":"<全文>","reason":"completed|aborted|error","files":[{path,name,kind,trusted}],"warnings":[…],"error":"..."}
//   POST sessions/:id/cancel                                                       → {ok}
//   POST approvals/:id              {outcome: allowed-once|rejected|cancelled}   → {ok}
// 鉴权：Authorization: Bearer <bridgeToken>（DSH 侧只接受回环来源）。
export class HttpDshBackend {
  constructor ({ baseUrl, token, fetch = globalThis.fetch }) {
    this.base = baseUrl.replace(/\/$/, '')
    this.token = token
    this.fetch = fetch
    this.onApproval = null // Gateway 注入
  }

  headers () { return { 'content-type': 'application/json', ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) } }

  async ensureSession (routeKey, meta) {
    const res = await this.fetch(`${this.base}/sessions/ensure`, { method: 'POST', headers: this.headers(), body: JSON.stringify({ routeKey, ...meta }) })
    const j = await res.json().catch(() => ({}))
    if (!res.ok) throw Object.assign(new Error(j.error?.message || `ensure HTTP ${res.status}`), { code: j.error?.code })
    return j.sessionId
  }

  async prompt (sessionId, input, { signal, onDelta } = {}) {
    const attachments = []
    for (const a of input.attachments || []) {
      try {
        const buf = a.fetch ? await a.fetch() : null
        if (buf && a.maxBytes && buf.length > a.maxBytes) { attachments.push({ kind: a.kind, name: a.name || null, error: `超过 ${Math.round(a.maxBytes / 1048576)} MB` }); continue }
        attachments.push({ kind: a.kind, name: a.name || null, mime: a.mime || null, dataBase64: buf ? buf.toString('base64') : null })
      } catch (e) { attachments.push({ kind: a.kind, name: a.name || null, error: e.message }) }
    }
    const res = await this.fetch(`${this.base}/sessions/${encodeURIComponent(sessionId)}/prompt`, {
      method: 'POST', headers: { ...this.headers(), accept: 'text/event-stream' }, signal,
      body: JSON.stringify({ text: input.text, attachments, sender: input.sender, channel: input.channel, cwd: input.cwd || null }),
    })
    if (!res.ok) {
      const j = await res.json().catch(() => ({}))
      throw Object.assign(new Error(j.error?.message || `prompt HTTP ${res.status}`), { code: j.error?.code })
    }
    const decoder = new TextDecoder()
    let buf = ''
    let done = null
    try {
      for await (const chunk of res.body) {
        buf += decoder.decode(chunk, { stream: true })
        let i
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, i); buf = buf.slice(i + 2)
          const line = frame.split('\n').find((l) => l.startsWith('data:'))
          if (!line) continue
          const ev = JSON.parse(line.slice(5).trim())
          if (ev.type === 'delta') onDelta?.(ev.text)
          else if (ev.type === 'approval') this.relayApproval(sessionId, ev)
          else if (ev.type === 'done') done = ev
        }
      }
    } catch (e) {
      if (signal?.aborted) return { text: '', reason: 'aborted', images: [] }
      throw e
    }
    if (!done) return { text: '', reason: signal?.aborted ? 'aborted' : 'error', images: [] }
    if (done.reason === 'error') throw Object.assign(new Error(done.error || 'DSH 处理失败'), { code: done.code })
    return { text: done.text || '', reason: done.reason, images: [], files: done.files || [], warnings: done.warnings || [], cwd: done.cwd || null }
  }

  async relayApproval (sessionId, ev) {
    let outcome = 'rejected'
    try { outcome = this.onApproval ? await this.onApproval(sessionId, { toolName: ev.toolName, reason: ev.reason, callId: ev.callId }) : 'rejected' } catch {}
    await this.fetch(`${this.base}/approvals/${encodeURIComponent(ev.id)}`, { method: 'POST', headers: this.headers(), body: JSON.stringify({ outcome }) }).catch(() => {})
  }

  async cancel (sessionId) {
    await this.fetch(`${this.base}/sessions/${encodeURIComponent(sessionId)}/cancel`, { method: 'POST', headers: this.headers(), body: '{}' })
  }
}
