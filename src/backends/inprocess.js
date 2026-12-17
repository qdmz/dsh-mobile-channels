// InProcessDshBackend：插件模式下直接用 DSH 的 cordis 服务（不走网络、不需要配对凭据）。
// 契约（DSH 0.2.3-alpha.3 源码 + 真 DSH 冒烟）：
//   - ctx.agents.get / create / resume；agent.followup(message)；ctx.on('session/event', (session, event))
//   - 用户消息必须带 id / role:'user' / source.kind / content 数组，否则落盘后会话判 corrupt；
//     source.kind 用 'user' 才在电脑端显示成正常用户气泡。
//   - 附件（@deepseek-ai/dsh-attachment，ctx.attachments）：
//       图片 {type:'image', data:<base64>, mediaType} → admitPromptContent() 换成 {type:'image', attachment}
//       文件 saveFile({data, name}) → {type:'file', attachment}；模型侧看到「只读副本路径」提示，按需用文件工具读。
//     与 Web 端 prompt 同一路径（dsh-api-session-controller 的 admitPromptContent）。
//   - 回复里的文件：present 工具交付物落 session 事件 deliverables/presented {files:[{path}]}；
//     assistant 的 image 块经 ctx.attachments.imageHostPath(ref) 拿到本机路径。
//   - 审批：'approval/request'(this: Scoped<Agent>, req, next) 是 waterfall；本网关会话交给 onApproval
//     （IM 内回复同意/拒绝 + App 待审批，超时拒绝），其他会话一律 next() 不干预。
import { randomUUID, createHash } from 'node:crypto'
import path from 'node:path'
import { localRefsFromMarkdown } from '../core/outbound.js'
import { sniffMime, isImageMime, extFor } from '../core/media.js'

export class InProcessDshBackend {
  constructor (ctx, { log } = {}) {
    this.ctx = ctx
    this.log = log
    this.waiters = new Map() // sessionId → waiter
    this.own = new Set()     // 本网关创建/接管的会话
    this.onApproval = null   // (sessionId, req) => Promise<ApprovalOutcome>；Gateway 构造时注入
    ctx.effect?.(() => ctx.on('session/event', (session, event) => this.onEvent(session?.id, event)), 'dsh-mobile-channels.session-events')
    const self = this
    ctx.effect?.(() => ctx.on('approval/request', function (req, next) { return self.answerApproval(this, req, next) }), 'dsh-mobile-channels.approval')
  }

  /** 审批 waterfall。非本网关会话原样 next()；本网关会话：有 onApproval 走 IM/App，否则 fail-closed 拒绝。 */
  async answerApproval (scope, req, next) {
    const sid = req?.agent?.id ?? req?.agent?.session?.id ?? scope?.id ?? req?.sessionId ?? req?.session?.id
    if (!sid || !this.own.has(sid)) return typeof next === 'function' ? next() : undefined
    if (!this.onApproval) return 'rejected'
    try {
      const outcome = await this.onApproval(sid, { toolName: req.toolName, reason: textOf(req.displayReason) || textOf(req.reason), callId: req.callId, signal: req.signal })
      return ['allowed-once', 'rejected', 'cancelled'].includes(outcome) ? outcome : 'rejected'
    } catch (e) {
      this.log?.warn(null, 'approval-failed', { error: e })
      return 'rejected'
    }
  }

  /** 可选服务：插件只 inject agents/webServer，其余用 ctx.get 取（没有就返回 undefined）。 */
  svc (name) {
    if (typeof this.ctx.get === 'function') { try { const v = this.ctx.get(name); if (v) return v } catch {} }
    try { return this.ctx[name] } catch { return undefined }
  }

  agentDefaults () {
    const presets = this.ctx.get?.('agentPresets')
    const model = this.ctx.get?.('agentDefaultModel')?.currentSelection?.()
    const presetId = presets?.defaultId
    return {
      agentOptions: model ? { provider: model.provider, model: model.model } : undefined,
      presetId,
      setup: presetId ? async (agentCtx) => { await presets.mount(agentCtx, presetId) } : undefined,
    }
  }

  async ensureSession (routeKey, { existing, cwd }) {
    const agents = this.ctx.agents
    const d = this.agentDefaults()
    if (existing) {
      if (agents.get(existing)) { this.own.add(existing); return existing }
      try {
        await agents.resume({ resumeSessionId: existing, agentOptions: d.agentOptions, setup: d.setup })
        this.own.add(existing)
        return existing
      } catch (e) {
        const m = String(e?.message || e)
        if (/corrupt|failed validation|lacks an identified|invalid event/i.test(m)) throw Object.assign(new Error(m), { code: 'session-corrupt' })
        this.log?.warn(null, 'resume-failed-new-session', { routeKey, error: m })
      }
    }
    const sessionId = `ch-${createHash('sha256').update(routeKey).digest('hex').slice(0, 10)}-${randomUUID().slice(0, 8)}`
    await agents.create({ sessionId, agentOptions: d.agentOptions, meta: { cwd: cwd || process.cwd(), ...(d.presetId ? { agentPreset: d.presetId } : {}) }, setup: d.setup })
    this.own.add(sessionId)
    return sessionId
  }

  /** 入站附件 → DSH 内容块。图片优先 image 块（模型不收图或被拒时降级为文件），其余存为文件。 */
  async buildContent (agent, input) {
    const parts = []
    const warnings = []
    const att = this.svc('attachments')
    let imagesOk = !!att
    if (imagesOk && input.attachments?.some((a) => a.kind === 'image')) imagesOk = await this.modelTakesImages(agent)
    const files = []
    for (const a of input.attachments || []) {
      let buf
      try {
        buf = a.data ? a.data : a.dataBase64 ? Buffer.from(a.dataBase64, 'base64') : a.fetch ? await a.fetch() : null
      } catch (e) { warnings.push(`附件 ${a.name || a.kind} 下载失败：${e.message}`); continue }
      if (!buf) { if (a.error) warnings.push(`附件 ${a.name || a.kind} 不可用：${a.error}`); continue }
      if (a.maxBytes && buf.length > a.maxBytes) { warnings.push(`附件 ${a.name || a.kind} 超过 ${Math.round(a.maxBytes / 1048576)} MB，已忽略`); continue }
      const mime = a.mime || sniffMime(buf, a.name) || 'application/octet-stream'
      const name = a.name && a.name !== 'image' ? a.name : `${a.kind || 'file'}-${Date.now()}${extFor(mime)}`
      files.push({ kind: a.kind, buf, mime, name })
    }
    if (!att) {
      if (files.length) warnings.push('当前 DSH 没有附件服务（ctx.attachments），附件未送入会话')
      return { content: [{ type: 'text', text: input.text || '' }], warnings }
    }
    if (input.text) parts.push({ type: 'text', text: input.text })
    for (const f of files) {
      if (f.kind === 'image' && isImageMime(f.mime) && imagesOk && (att.imageLimits?.mediaTypes || ['image/png', 'image/jpeg', 'image/gif', 'image/webp']).includes(f.mime)) {
        parts.push({ type: 'image', data: f.buf.toString('base64'), mediaType: f.mime, name: f.name, _buf: f.buf })
        continue
      }
      parts.push(await this.saveAsFile(att, f))
    }
    // 图片过审（数量/大小/像素）失败时整批降级为文件，不让一张图卡住整轮。
    let content
    try {
      content = await att.admitPromptContent(parts.map(stripPrivate))
    } catch (e) {
      warnings.push(`图片未能作为图片送入（${e.code || e.message}），已改为文件`)
      const alt = []
      for (const p of parts) alt.push(p.type === 'image' ? await this.saveAsFile(att, { buf: p._buf, name: p.name, mime: p.mediaType }) : p)
      content = await att.admitPromptContent(alt.map(stripPrivate))
    }
    if (!content.length) content = [{ type: 'text', text: '' }]
    return { content, warnings }
  }

  async saveAsFile (att, f) {
    const ref = typeof att.saveFile === 'function'
      ? await att.saveFile({ data: new Uint8Array(f.buf), name: f.name })
      : await att.admitEncodedFile({ data: f.buf.toString('base64'), name: f.name })
    return { type: 'file', attachment: ref }
  }

  async modelTakesImages (agent) {
    try {
      const cur = agent?.model?.current?.()
      const llm = this.svc('llm')
      if (!cur || !llm?.resolveModelInfo) return true
      const info = await llm.resolveModelInfo(cur.provider, cur.model)
      return !info?.inputModalities || info.inputModalities.includes('image')
    } catch { return true }
  }

  async prompt (sessionId, input, { signal, onDelta } = {}) {
    const agent = this.ctx.agents.get(sessionId)
    if (!agent) throw new Error(`会话 ${sessionId} 不在线`)
    const { content, warnings } = await this.buildContent(agent, input)
    return new Promise((resolve, reject) => {
      const w = { chunks: [], files: [], imageRefs: [], warnings, onDelta, resolve, reject, cwd: input.cwd || null }
      this.waiters.set(sessionId, w)
      signal?.addEventListener('abort', () => { this.cancel(sessionId); this.finish(sessionId, 'aborted') }, { once: true })
      const send = () => agent.followup({
        id: randomUUID(),
        role: 'user',
        content,
        // 会话事件只收 JSON 可序列化的数据：undefined 字段一律不带。
        source: dropUndefined({ kind: 'user', via: 'dsh-mobile-channels', channel: input.channel, senderId: input.sender?.id }),
      })
      try {
        const hasImage = content.some((p) => p.type === 'image')
        const ser = hasImage && this.ctx.agents.serializeImageAdmission
        if (ser) Promise.resolve(this.ctx.agents.serializeImageAdmission(agent, async () => { send(); return { accepted: true } })).catch((e) => { this.waiters.delete(sessionId); reject(e) })
        else send()
      } catch (e) { this.waiters.delete(sessionId); reject(e) }
    })
  }

  onEvent (sessionId, event) {
    const w = this.waiters.get(sessionId)
    if (!w) return
    if (event?.type === 'assistant/message') {
      const content = event.data?.message?.content
      if (Array.isArray(content)) {
        for (const b of content) {
          if (b?.type === 'text' && b.text?.trim()) w.chunks.push(b.text)
          if (b?.type === 'image' && b.attachment) w.imageRefs.push(b.attachment)
        }
      }
      w.onDelta?.(w.chunks.join('\n'))
    } else if (event?.type === 'deliverables/presented') {
      for (const f of event.data?.files || []) if (f?.path) w.files.push({ path: f.path, name: path.basename(f.path), description: f.description, trusted: true })
    } else if (event?.type === 'turn/end') {
      const r = event.data?.reason
      if (r?.kind === 'error') { this.waiters.delete(sessionId); w.reject(new Error(r.error?.message || 'DSH 处理失败')); return }
      this.finish(sessionId, r?.kind === 'aborted' ? 'aborted' : 'completed')
    }
  }

  finish (sessionId, reason) {
    const w = this.waiters.get(sessionId)
    if (!w) return
    this.waiters.delete(sessionId)
    const text = w.chunks.join('\n').trim()
    const files = [...w.files]
    const att = this.svc('attachments')
    for (const ref of w.imageRefs) {
      try { const p = att?.imageHostPath?.(ref); if (p) files.push({ path: p, name: path.basename(p), kind: 'image', trusted: true }) } catch {}
    }
    files.push(...localRefsFromMarkdown(text))
    w.resolve({ text, files, images: [], reason, warnings: w.warnings, cwd: w.cwd })
  }

  async cancel (sessionId) {
    const agent = this.ctx.agents.get(sessionId)
    try { await (agent?.cancel?.() ?? agent?.abort?.()) } catch {}
  }
}

function dropUndefined (o) {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null))
}

function stripPrivate (p) {
  if (p.type !== 'image' || !('_buf' in p)) return p
  const { _buf, name, ...rest } = p
  return name ? { ...rest, name } : rest
}

function textOf (r) {
  if (r == null) return null
  if (typeof r === 'string') return r
  if (typeof r === 'object') return r.text || r.zh || r.en || r.message || r.key || JSON.stringify(r).slice(0, 300)
  return String(r)
}
