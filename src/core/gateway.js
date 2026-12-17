// 网关核心：通道生命周期 + 入站路由（去重 → 命令 → 准入 → 会话映射 → 串行队列 → DSH）+ 回推。
// 与运行形态无关：插件模式用 InProcessDshBackend，独立守护进程/测试用 HttpDshBackend。
import { EventEmitter } from 'node:events'
import { LogRing, Dedup, chunkText } from './util.js'
import { decide, acceptPair, issuePairCode } from './access.js'
import { ApprovalCenter, parseDecision, approvalPrompt } from './approvals.js'
import { readOutboundFile } from './outbound.js'
import { parseProxy, proxyHasAuth, describeProxy } from './net.js'

export const GATEWAY_API_VERSION = 1

export class Gateway extends EventEmitter {
  /**
   * @param {object} o
   * @param {import('./store.js').Store} o.store
   * @param {object} o.backend  DshBackend：ensureSession / prompt / cancel
   * @param {Record<string, Function>} o.kinds  kind → 适配器类
   * @param {LogRing} [o.log]
   * @param {object} [o.options] { maxQueue, turnTimeoutMs, ackText }
   */
  constructor ({ store, backend, kinds, log, options = {} }) {
    super()
    this.store = store
    this.backend = backend
    this.kinds = kinds
    this.log = log || new LogRing()
    this.options = {
      maxQueue: 20,
      turnTimeoutMs: 30 * 60 * 1000,
      ackText: null,
      approvalMode: 'im',              // im：IM 内回复「同意/拒绝」+ App 待审批；reject：一律拒绝（旧行为）
      approvalTimeoutMs: 10 * 60_000,  // 超时默认拒绝
      maxInboundBytes: 50 * 1024 * 1024,
      maxOutboundBytes: 20 * 1024 * 1024,
      outboundRoots: null,             // 回复里 Markdown 引用的本地文件允许的目录（null = 会话 cwd + 系统临时目录）
      ...options,
    }
    this.adapters = new Map()   // channelId → adapter 实例
    this.loginAdapters = new Map() // channelId → 未启用通道的扫码实例
    this.dedup = new Dedup()
    this.queues = new Map()     // routeKey → { running, items: [], abort }
    this.counters = new Map()   // channelId → { in, out, err }
    this.lastMsg = new Map()    // routeKey → 最近一条入站（审批提示要回到同一对话）
    this.approvals = new ApprovalCenter({ log: this.log, timeoutMs: this.options.approvalTimeoutMs })
    // 审批已决（IM / App / 超时 / 取消）：让有按钮的通道把按钮收掉。
    this.approvals.onChange = (ev, e) => {
      if (ev !== 'decided' || !e.channelId) return
      const a = this.adapters.get(e.channelId)
      if (a?.approvalClosed) Promise.resolve().then(() => a.approvalClosed(e)).catch(() => {})
    }
    // 后端（InProcess / Http）遇到本网关会话的审批时回调这里。
    if (backend) backend.onApproval = (sessionId, req) => this.requestApproval(sessionId, req)
  }

  // ── 通道生命周期 ──────────────────────────────────────────────────────────
  kindInfo () {
    return Object.values(this.kinds).filter((K) => !K.hidden).map((K) => ({
      kind: K.kind, label: K.label, maturity: K.maturity, capabilities: K.capabilities, login: K.login,
      ...(K.external ? { external: K.external } : {}),
    }))
  }

  async startAll () {
    for (const [id, ch] of Object.entries(this.store.state.channels)) {
      if (ch.enabled) await this.startChannel(id).catch((e) => this.log.error(id, 'start-failed', { error: e }))
    }
  }

  async stopAll () {
    // 进程退出 / 插件卸载：只断连接，不改「已启用」标记，下次启动自动恢复。
    this.approvals.rejectAll('shutdown')
    for (const a of this.loginAdapters.values()) a.cancelLogin?.()
    this.loginAdapters.clear()
    for (const id of [...this.adapters.keys()]) await this.stopChannel(id, { keepEnabled: true })
  }

  createChannel ({ id, kind, label, config = {}, secrets = {}, access }) {
    const K = this.kinds[kind]
    if (!K) throw codeError('unknown-kind', `不支持的通道类型 ${kind}`)
    if (K.external) throw codeError('use-official-plugin', `${K.label} 请直接安装官方插件 ${K.external.package}（见 GET /v1/integrations/qqbot）`)
    id = id || `${kind}-${Object.keys(this.store.state.channels).filter((k) => k.startsWith(kind)).length + 1}`
    if (this.store.channel(id)) throw codeError('channel-exists', `通道 ${id} 已存在`)
    const split = splitSensitiveConfig(config)
    this.store.upsertChannel(id, { kind, label: label || K.label, config: split.config, enabled: false, ...(access ? { access } : {}) })
    const sec = { ...secrets, ...split.secrets }
    if (Object.keys(sec).length) this.store.setSecret(id, sec)
    this.log.info(id, 'created', { kind })
    return id
  }

  async startChannel (id) {
    const ch = this.store.channel(id)
    if (!ch) throw codeError('no-channel', `没有通道 ${id}`)
    if (this.adapters.has(id)) return this.adapters.get(id)
    const K = this.kinds[ch.kind]
    if (!K) throw codeError('unknown-kind', `不支持的通道类型 ${ch.kind}`)
    if (K.external) throw codeError('use-official-plugin', `${K.label} 由官方插件 ${K.external.package} 负责`)
    const pendingLogin = this.loginAdapters.get(id)
    if (pendingLogin) { pendingLogin.cancelLogin?.(); this.loginAdapters.delete(id) }
    const adapter = new K({ id, config: ch.config, secrets: this.store.secretOf(id), log: this.log, store: this.store })
    adapter.on('message', (msg) => { this.handleInbound(id, msg).catch((e) => this.log.error(id, 'inbound-crash', { error: e })) })
    adapter.on('status', (s) => this.emit('status', id, s))
    this.wireCredentials(id, adapter)
    this.adapters.set(id, adapter)
    this.store.upsertChannel(id, { enabled: true })
    try {
      await adapter.start()
    } catch (e) {
      // 起不来就保持「已启用 + error」状态让 App 看见原因；实例摘掉，下次 enable 重建。
      adapter.setState('error', { error: e.message })
      this.adapters.delete(id)
      this.lastErrors = { ...(this.lastErrors || {}), [id]: { state: 'error', error: e.message, at: Date.now() } }
      this.log.error(id, 'start-failed', { error: e })
      throw e
    }
    if (this.lastErrors) delete this.lastErrors[id]
    this.log.info(id, 'started', {})
    return adapter
  }

  async stopChannel (id, { keepEnabled = false } = {}) {
    const a = this.adapters.get(id)
    if (a) { await a.stop().catch(() => {}); this.adapters.delete(id) }
    if (!keepEnabled && this.store.channel(id)) this.store.upsertChannel(id, { enabled: false })
    this.log.info(id, 'stopped', {})
  }

  channelSummary (id) {
    const ch = this.store.channel(id)
    const a = this.adapters.get(id)
    const K = this.kinds[ch.kind]
    return {
      id, kind: ch.kind, label: ch.label, enabled: !!ch.enabled,
      status: a ? a.status() : (this.lastErrors?.[id] || { state: 'stopped' }),
      capabilities: K?.capabilities || {},
      access: { mode: ch.access.mode, groupMode: ch.access.groupMode, owners: (ch.access.ownerIds || []).length, allowed: (ch.access.allow || []).length, pairCodeActive: !!(ch.pair && ch.pair.expiresAt > Date.now()) },
      counters: this.counters.get(id) || { in: 0, out: 0, err: 0 },
      sessions: Object.keys(this.store.state.sessions).filter((k) => k.startsWith(`${id}:`)).length,
      pendingApprovals: this.approvals.list({ channelId: id }).length,
    }
  }

  // ── 扫码登录（App「扫码」页）──────────────────────────────────────────────
  /** 拿一个能扫码的实例：通道在跑就用它，否则建一个临时实例（未启用也能扫码拿凭据）。 */
  loginAdapter (id) {
    const ch = this.store.channel(id)
    if (!ch) throw codeError('no-channel', `没有通道 ${id}`)
    const running = this.adapters.get(id)
    if (running) return running
    let a = this.loginAdapters.get(id)
    if (!a) {
      const K = this.kinds[ch.kind]
      a = new K({ id, config: ch.config, secrets: { ...this.store.secretOf(id) }, log: this.log, store: this.store })
      this.wireCredentials(id, a)
      this.loginAdapters.set(id, a)
    }
    return a
  }

  wireCredentials (id, a) {
    a.on('credentials', (sec) => { this.store.setSecret(id, sec); this.log.info(id, 'credentials-updated', {}) })
    a.on('owner', (senderId) => this.bindOwner(id, senderId))
    a.on('login-confirmed', () => {
      // 扫码成功：用新凭据（重）启通道。
      this.loginAdapters.delete(id)
      setTimeout(async () => {
        try { await this.stopChannel(id, { keepEnabled: true }); await this.startChannel(id) } catch (e) { this.log.error(id, 'restart-after-login-failed', { error: e }) }
      }, 0)
    })
  }

  bindOwner (id, senderId) {
    // 扫码类通道（飞书 registerApp / 微信 iLink）能拿到扫码人身份：直接成为 owner。
    const c = this.store.channel(id)
    if (!c) return
    const ownerIds = Array.from(new Set([...(c.access.ownerIds || []), senderId]))
    this.store.upsertChannel(id, { access: { ownerIds } })
    this.log.info(id, 'owner-bound', { senderId })
  }

  async login (id) {
    const a = this.loginAdapter(id)
    if (typeof a.login !== 'function') throw codeError('login-unsupported', '该通道不支持扫码')
    return a.login()
  }

  loginStatus (id) {
    const a = this.adapters.get(id) || this.loginAdapters.get(id)
    return a ? a.loginStatus() : { state: 'idle' }
  }

  submitPin (id, pin) {
    const a = this.adapters.get(id) || this.loginAdapters.get(id)
    if (!a?.submitPin) throw codeError('no-pending-login', '当前没有等待 PIN 的扫码')
    return a.submitPin(pin)
  }

  cancelLogin (id) {
    const a = this.adapters.get(id) || this.loginAdapters.get(id)
    a?.cancelLogin?.()
    this.loginAdapters.delete(id)
    return { state: 'cancelled' }
  }

  bump (id, key) {
    const c = this.counters.get(id) || { in: 0, out: 0, err: 0 }
    c[key]++
    this.counters.set(id, c)
  }

  // ── 入站 ──────────────────────────────────────────────────────────────────
  routeKey (channelId, msg) {
    return `${channelId}:${msg.chatType}:${msg.chatType === 'group' ? msg.chatId : msg.senderId}`
  }

  async handleInbound (channelId, msg) {
    const adapter = this.adapters.get(channelId)
    const ch = this.store.channel(channelId)
    if (!adapter || !ch) return
    if (this.dedup.seen(`${channelId}:${msg.id}`)) { this.log.info(channelId, 'dup-dropped', { msgId: msg.id }); return }
    this.bump(channelId, 'in')

    const verdict = decide(ch, msg)
    if (verdict.pair) {
      acceptPair(this.store, channelId, msg.senderId, msg.senderName)
      this.log.info(channelId, 'paired', { senderId: msg.senderId })
      await this.safeReply(adapter, msg, '✅ 配对成功，现在可以直接给我发消息了（发 /help 看命令）。')
      return
    }
    if (!verdict.allow) {
      this.log.warn(channelId, 'blocked', { senderId: msg.senderId, chatType: msg.chatType, reason: verdict.reason })
      if (!verdict.silent && msg.chatType === 'p2p') {
        await this.safeReply(adapter, msg, `🔒 这个机器人还没有授权你使用。请向主人要配对码，直接发给我即可。\n（你的 ID：${msg.senderId}）`)
      }
      return
    }

    const key = this.routeKey(channelId, msg)
    const text = String(msg.text || '').trim()
    if (await this.maybeApprovalReply(channelId, adapter, msg, key, text)) return
    if (text.startsWith('/')) {
      const handled = await this.command(channelId, adapter, msg, key, text)
      if (handled) return
    }
    this.enqueue(channelId, adapter, msg, key)
  }

  async command (channelId, adapter, msg, key, text) {
    const [cmd] = text.split(/\s+/)
    switch (cmd.toLowerCase()) {
      case '/help': case '/start':
        await this.safeReply(adapter, msg, '命令：\n/new 开新会话\n/stop 停止当前回复\n/status 查看状态\n/whoami 查看我的 ID\n有待审批时回复「同意」或「拒绝」（可带编号）')
        return true
      case '/new': case '/reset':
        this.cancel(key)
        this.store.unbindSession(key)
        await this.safeReply(adapter, msg, '🆕 已开新会话，下一条消息开始全新上下文。')
        return true
      case '/stop':
        await this.safeReply(adapter, msg, this.cancel(key) ? '⏹ 已停止。' : '当前没有进行中的回复。')
        return true
      case '/status': {
        const s = this.store.sessionFor(key)
        const q = this.queues.get(key)
        await this.safeReply(adapter, msg, `会话：${s ? s.sessionId : '（下一条消息时创建）'}\n进行中：${q?.running ? '是' : '否'}，排队：${q?.items.length || 0}`)
        return true
      }
      case '/whoami':
        await this.safeReply(adapter, msg, `你的 ID：${msg.senderId}\n会话类型：${msg.chatType}${msg.chatType === 'group' ? `\n群 ID：${msg.chatId}` : ''}`)
        return true
      default:
        return false // 交给 DSH（DSH 自己也有 /compact 等 slash 命令）
    }
  }

  enqueue (channelId, adapter, msg, key) {
    let q = this.queues.get(key)
    if (!q) { q = { running: false, items: [], abort: null }; this.queues.set(key, q) }
    if (q.items.length >= this.options.maxQueue) {
      this.log.warn(channelId, 'queue-full', { key })
      this.safeReply(adapter, msg, '⚠️ 排队消息太多了，请稍后再发。')
      return
    }
    q.items.push(msg)
    if (!q.running) this.drain(channelId, adapter, key, q)
  }

  cancel (key) {
    const q = this.queues.get(key)
    if (!q?.running) return false
    q.items.length = 0
    q.abort?.abort()
    const s = this.store.sessionFor(key)
    if (s) this.backend.cancel?.(s.sessionId).catch(() => {})
    return true
  }

  async drain (channelId, adapter, key, q) {
    q.running = true
    try {
      while (q.items.length) {
        // 排队期间来的多条合并成一轮（与官方 dsh-qqbot 的 queue 模式同口径）。
        const batch = q.items.splice(0, q.items.length)
        await this.runTurn(channelId, adapter, key, batch, q)
      }
    } finally {
      q.running = false
      q.abort = null
    }
  }

  async runTurn (channelId, adapter, key, batch, q) {
    const last = batch[batch.length - 1]
    const ch = this.store.channel(channelId)
    const ac = new AbortController()
    q.abort = ac
    const timer = setTimeout(() => ac.abort(new Error('turn-timeout')), this.options.turnTimeoutMs)
    let stream = null
    try {
      const bound = this.store.sessionFor(key)
      const sessionId = await this.backend.ensureSession(key, {
        existing: bound?.sessionId || null,
        title: `${ch.label} · ${last.chatType === 'group' ? (last.chatName || '群聊') : (last.senderName || last.senderId)}`,
        cwd: ch.config.cwd || null,
        source: { kind: 'user', via: 'dsh-mobile-channels', channel: channelId, senderId: last.senderId },
      })
      if (!bound || bound.sessionId !== sessionId) this.store.bindSession(key, sessionId)
      else this.store.touchSession(key)

      this.lastMsg.set(key, last)
      const text = batch.map((m) => m.text).filter(Boolean).join('\n')
      const attachments = batch.flatMap((m) => m.attachments || []).map((a) => ({ ...a, maxBytes: this.options.maxInboundBytes }))
      stream = adapter.constructor.capabilities?.stream ? await adapter.openStream?.(last) : null
      if (!stream && this.options.ackText) await this.safeReply(adapter, last, this.options.ackText)
      if (adapter.typing) adapter.typing(last, true).catch?.(() => {})

      let result
      try {
        result = await this.backend.prompt(sessionId, { text, attachments, sender: { id: last.senderId, name: last.senderName }, channel: channelId, cwd: ch.config.cwd || null }, {
          signal: ac.signal,
          onDelta: stream ? (soFar) => stream.update(soFar).catch(() => {}) : null,
        })
      } finally {
        if (adapter.typing) adapter.typing(last, false).catch?.(() => {})
      }
      const files = await this.collectOutbound(result, ch)
      let reply = result.text?.trim() || (files.length ? '' : (result.reason === 'aborted' ? '（已停止）' : '（DSH 这一轮没有产生回复）'))
      for (const w of result.warnings || []) reply += `\n\n⚠️ ${w}`
      if (reply.trim()) {
        if (stream) await stream.finish(reply)
        else await this.deliver(adapter, last, reply)
      } else if (stream) await stream.finish('📎 见下方文件')
      await this.deliverFiles(channelId, adapter, last, files)
      this.bump(channelId, 'out')
      this.log.info(channelId, 'turn-done', { key, chars: reply.length, files: files.length, sessionId })
    } catch (e) {
      this.bump(channelId, 'err')
      this.log.error(channelId, 'turn-failed', { key, error: e })
      const human = e?.code === 'session-corrupt' ? '会话日志损坏，已解除绑定，下条消息会开新会话。' : `处理失败：${e?.message || e}`
      if (e?.code === 'session-corrupt') this.store.unbindSession(key)
      if (stream) await stream.finish(`⚠️ ${human}`).catch(() => {})
      else await this.safeReply(adapter, last, `⚠️ ${human}`)
    } finally {
      clearTimeout(timer)
    }
  }

  // ── 回复里的图片/文件 → IM ────────────────────────────────────────────────
  /** result.files = [{path, name?, kind?}]（present 交付物、assistant 图片、Markdown 本地引用），读成 Buffer。 */
  async collectOutbound (result, ch) {
    const out = []
    const seen = new Set()
    const roots = this.options.outboundRoots || null
    for (const f of result.files || []) {
      if (!f?.path || seen.has(f.path)) continue
      seen.add(f.path)
      try {
        const media = await readOutboundFile(f, { maxBytes: this.options.maxOutboundBytes, roots: f.trusted ? null : (roots || [ch.config.cwd, ...(result.cwd ? [result.cwd] : [])]) })
        if (media) out.push(media)
      } catch (e) { this.log.warn(null, 'outbound-file-skipped', { path: f.path, error: e }) ; out.push({ error: e.message, name: f.name || f.path }) }
    }
    for (const img of result.images || []) {
      if (img?.buffer) out.push({ kind: 'image', buffer: img.buffer, name: img.name || 'image.png', mime: img.mime || 'image/png' })
    }
    return out
  }

  async deliverFiles (channelId, adapter, msg, files) {
    const caps = adapter.constructor.capabilities || {}
    const notes = []
    for (const f of files) {
      if (f.error) { notes.push(`📎 ${f.name}：${f.error}`); continue }
      const can = f.kind === 'image' ? caps.image : caps.file
      if (!can || typeof adapter.sendMedia !== 'function') { notes.push(`📎 ${f.name}（${adapter.constructor.label} 暂不支持回传文件，请在 DSH App/电脑端查看：${f.path || ''}）`); continue }
      try {
        await adapter.sendMedia(msg, f)
        this.log.info(channelId, 'media-sent', { name: f.name, kind: f.kind, bytes: f.buffer.length })
      } catch (e) {
        this.log.warn(channelId, 'media-send-failed', { name: f.name, error: e })
        notes.push(`📎 ${f.name} 发送失败：${e.message}`)
      }
    }
    if (notes.length) await this.safeReply(adapter, msg, notes.join('\n'))
  }

  // ── 审批 ────────────────────────────────────────────────────────────────────
  sessionRoute (sessionId) {
    for (const [routeKey, s] of Object.entries(this.store.state.sessions)) if (s.sessionId === sessionId) return routeKey
    return null
  }

  /** 后端回调：本网关会话里的审批请求。返回 DSH ApprovalOutcome。 */
  async requestApproval (sessionId, req = {}) {
    const routeKey = this.sessionRoute(sessionId)
    const channelId = routeKey ? routeKey.split(':')[0] : null
    if (this.options.approvalMode === 'reject') {
      this.log.info(channelId, 'approval-auto-rejected', { sessionId, toolName: req.toolName })
      return 'rejected'
    }
    const { entry, promise } = this.approvals.open({ channelId, routeKey, sessionId, toolName: req.toolName, reason: req.reason, callId: req.callId, signal: req.signal })
    const adapter = channelId ? this.adapters.get(channelId) : null
    const msg = routeKey ? this.lastMsg.get(routeKey) : null
    if (adapter && msg) {
      const ttlMin = Math.max(1, Math.round((entry.expiresAt - entry.createdAt) / 60_000))
      const text = approvalPrompt(entry, { ttlMin })
      try {
        // 有原生按钮的通道（Telegram 内联键盘、钉钉单聊 ActionCard）用按钮；文字说明照样带上，按钮不可用时可直接回复。
        if (typeof adapter.sendApproval === 'function' && text.length <= (adapter.constructor.textLimit || 4000)) await adapter.sendApproval(msg, entry, text)
        else await this.deliver(adapter, msg, text)
      } catch (e) {
        // 发不出去（例如微信 24 小时窗口已过）：仍留在待审批列表里，App 可处理，超时拒绝。
        this.log.warn(channelId, 'approval-prompt-failed', { approvalId: entry.id, error: e })
      }
    }
    return promise
  }

  /** IM 里的「同意 / 拒绝」：有待审批时拦下来，不进 DSH。 */
  async maybeApprovalReply (channelId, adapter, msg, key, text) {
    const pend = this.approvals.forRoute(key)
    if (!pend.length) return false
    const d = parseDecision(text)
    if (!d) return false
    const ch = this.store.channel(channelId)
    // 群聊里只有主人能审批；私聊里能走到这里的人已过准入。
    if (msg.chatType === 'group' && !(ch.access.ownerIds || []).includes(String(msg.senderId))) {
      await this.safeReply(adapter, msg, '只有主人可以审批。')
      return true
    }
    let target = null
    if (d.ref) target = pend.find((e) => e.id === d.ref)
    else if (pend.length === 1) target = pend[0]
    if (!target) {
      await this.safeReply(adapter, msg, `有 ${pend.length} 条待审批，请带编号回复，例如「同意 ${pend[0].id}」。\n` + pend.map((e) => `· ${e.id} ${e.toolName || ''}`).join('\n'))
      return true
    }
    const done = this.approvals.decide(target.id, d.decision, `im:${msg.senderId}`)
    if (done) await this.safeReply(adapter, msg, done.outcome === 'allowed-once' ? `✅ 已同意（${target.id}），继续执行。` : `⛔ 已拒绝（${target.id}）。`)
    return true
  }

  decideApproval (id, decision, by = 'app') {
    const done = this.approvals.decide(id, decision, by)
    if (!done) throw codeError('no-approval', `没有待审批 ${id}（可能已超时或已处理）`)
    const adapter = done.channelId ? this.adapters.get(done.channelId) : null
    const msg = done.routeKey ? this.lastMsg.get(done.routeKey) : null
    if (adapter && msg) this.safeReply(adapter, msg, done.outcome === 'allowed-once' ? `✅ 已在 App 同意（${id}）。` : `⛔ 已在 App 拒绝（${id}）。`)
    return done
  }

  async deliver (adapter, msg, text) {
    const limit = adapter.constructor.textLimit || 4000
    for (const part of chunkText(text, limit)) await adapter.reply(msg, { text: part })
  }

  async safeReply (adapter, msg, text) {
    try { await this.deliver(adapter, msg, text) } catch (e) { this.log.warn(adapter.id, 'reply-failed', { error: e }) }
  }

  // ── 主动推送（定时任务 / DSH 工具调用） ─────────────────────────────────────
  async push (channelId, target, text) {
    const a = this.adapters.get(channelId)
    if (!a) throw codeError('channel-offline', `通道 ${channelId} 未运行`)
    if (!a.constructor.capabilities?.proactive) throw codeError('proactive-unsupported', `${a.constructor.label} 不支持主动推送`)
    for (const part of chunkText(text, a.constructor.textLimit || 4000)) await a.send(target, { text: part })
    this.bump(channelId, 'out')
  }

  issuePairCode (channelId, ttlMs) { return issuePairCode(this.store, channelId, ttlMs) }
}

/**
 * 通道配置里的敏感项挪进凭据：目前是带账号密码的代理地址（config.proxy）。
 * state.json 里只留不含密码的展示形式；改成不带密码的代理或清空时，把凭据里的旧值一并清掉。
 * @returns {{config: object, secrets: object}}
 */
export function splitSensitiveConfig (config = {}) {
  if (!config || !('proxy' in config)) return { config, secrets: {} }
  const raw = config.proxy ? String(config.proxy).trim() : ''
  if (raw) parseProxy(raw) // 不合法直接 400 bad-proxy
  if (raw && proxyHasAuth(raw)) return { config: { ...config, proxy: describeProxy(raw), proxyHasAuth: true }, secrets: { proxy: raw } }
  return { config: { ...config, proxy: raw, proxyHasAuth: false }, secrets: { proxy: null } }
}

export function codeError (code, message) {
  const e = new Error(message)
  e.code = code
  return e
}
