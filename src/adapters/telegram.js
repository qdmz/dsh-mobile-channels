// Telegram Bot API · 长轮询（getUpdates），不需要公网 IP / webhook。
// 一手文档：https://core.telegram.org/bots/api
//   getUpdates  offset = 最后一个 update_id + 1；timeout 秒级长轮询；与 webhook 互斥（有 webhook 时 409）
//               同一 token 两处同时 getUpdates → 409 Conflict: terminated by other getUpdates request
//   getFile     机器人最多下载 20 MB；file_path 有效期至少 1 小时；下载 https://api.telegram.org/file/bot<token>/<file_path>
//   sendPhoto   照片最大 10 MB；sendDocument 等其他文件最大 50 MB（multipart 上传）
//   sendMessage 文本 1–4096 字符（实体解析后）；parse_mode HTML 只需转义 < > &
//   InlineKeyboardButton.callback_data 1–64 字节；收到 callback_query 后必须 answerCallbackQuery
//   隐私模式（默认开）：群里只收到 /命令、@机器人、回复机器人的消息（@BotFather → /setprivacy 可关）
// 中国大陆服务器访问不到 api.telegram.org：配置 proxy（http/https/socks5/socks5h），见 core/net.js。
import { ChannelAdapter } from './base.js'
import { createFetch, describeProxy } from '../core/net.js'

export const TELEGRAM_API = 'https://api.telegram.org'
export const TG_DOWNLOAD_LIMIT = 20 * 1024 * 1024
export const TG_PHOTO_LIMIT = 10 * 1024 * 1024
export const TG_UPLOAD_LIMIT = 50 * 1024 * 1024
const APPROVAL_CB = 'dshap'

export class TelegramAdapter extends ChannelAdapter {
  static kind = 'telegram'
  static label = 'Telegram'
  static maturity = 'beta'
  static textLimit = 3500           // 4096 是转 HTML 实体后的上限；Markdown→HTML 会变长，留余量
  static login = 'credentials'
  static capabilities = { text: true, image: true, file: true, voice: true, video: true, stream: false, typing: true, proactive: true, group: true, approvalButtons: true, proxy: true }

  constructor (o) {
    super(o)
    const c = this.config
    this.apiBase = (c.apiBase || TELEGRAM_API).replace(/\/$/, '')
    this.proxy = this.secrets.proxy || c.proxy || (c.proxy === undefined ? process.env.DSH_CHANNELS_TELEGRAM_PROXY : '') || ''
    this.fetch = c.fetch || createFetch(this.proxy)
    this.pollTimeoutSec = c.pollTimeoutSec ?? 30
    this.pollGraceMs = c.pollGraceMs ?? 15_000
    this.backoffMin = c.backoffMinMs ?? 1000
    this.backoffMax = c.backoffMaxMs ?? 60_000
    this.offset = Number(c.offset) || 0
    this.parseMode = c.parseMode === 'plain' ? 'plain' : 'html'
    this.me = null
    this.running = false
    this.typingTimers = new Map()
    this.approvalMsgs = new Map() // approvalId → [{chatId, messageId}]
  }

  get token () { return this.secrets.botToken }

  /** Bot API 调用：返回 result；ok:false 抛错（带 error_code / retry_after）。 */
  async call (method, params = {}, { timeoutMs = 20_000, signal, form = null } = {}) {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(Object.assign(new Error('timeout'), { code: 'timeout' })), timeoutMs)
    const onAbort = () => ac.abort(signal.reason)
    signal?.addEventListener('abort', onAbort, { once: true })
    let res
    let text
    try {
      res = await this.fetch(`${this.apiBase}/bot${this.token}/${method}`, form
        ? { method: 'POST', body: form, signal: ac.signal }
        : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params), signal: ac.signal })
      text = await res.text()
    } catch (e) {
      if (ac.signal.aborted && !signal?.aborted) throw Object.assign(new Error(`Telegram ${method} 超时`), { code: 'timeout' })
      // 网络错误信息里可能带 URL（含 token）：只留错误码/简述。
      throw Object.assign(new Error(`Telegram ${method} 网络错误：${scrub(/^(proxy|tls)-/.test(e.code || '') ? e.message : (e.code || e.cause?.code || e.message), this.token)}${this.proxy ? `（代理 ${describeProxy(this.proxy)}）` : '（中国大陆服务器需要配置代理）'}`), { code: e.code || 'network' })
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort) }
    let j = null
    try { j = JSON.parse(text) } catch {}
    if (!j || !j.ok) {
      const code = j?.error_code || res.status
      const e = new Error(`Telegram ${method} 失败 ${code} ${scrub(j?.description || text.slice(0, 120), this.token)}`)
      e.status = code
      e.description = j?.description || ''
      e.retryAfter = j?.parameters?.retry_after || null
      throw e
    }
    return j.result
  }

  // ── 生命周期 ──────────────────────────────────────────────────────────────
  async start () {
    if (!this.token) { this.setState('needs_login', { hint: '在 Telegram 找 @BotFather 用 /newbot 创建机器人，把 token 填进来' }); return }
    this.setState('connecting', this.proxy ? { proxy: describeProxy(this.proxy) } : {})
    try {
      this.me = await this.call('getMe', {}, { timeoutMs: 20_000 })
    } catch (e) {
      if (e.status === 401 || e.status === 404) throw new Error('Telegram token 无效（getMe 401），请到 @BotFather 核对')
      throw e
    }
    this.running = true
    this.abort = new AbortController()
    this.setState('online', { botId: String(this.me.id), username: this.me.username, privacyMode: this.me.can_read_all_group_messages === false, ...(this.proxy ? { proxy: describeProxy(this.proxy) } : {}) })
    this.loopDone = this.loop()
  }

  async stop () {
    this.running = false
    this.abort?.abort()
    for (const t of this.typingTimers.values()) clearInterval(t)
    this.typingTimers.clear()
    this.setState('stopped')
  }

  async loop () {
    let backoff = this.backoffMin
    let webhookCleared = false
    let timeoutStreak = 0
    while (this.running) {
      let updates
      try {
        updates = await this.call('getUpdates', { offset: this.offset || undefined, timeout: this.pollTimeoutSec, allowed_updates: ['message', 'callback_query'] }, { timeoutMs: this.pollTimeoutSec * 1000 + this.pollGraceMs, signal: this.abort.signal })
      } catch (e) {
        if (!this.running) break
        // 客户端超时当作空结果直接再轮询（与微信 iLink 同口径）：进程忙（例如 DSH 首轮加载）时计时器先到，不算断线。
        if (e.code === 'timeout' && !timeoutStreak++) continue
        if (e.status === 401 || e.status === 404) {
          this.running = false
          this.setState('needs_login', { hint: 'Telegram token 失效（可能在 @BotFather 里 revoke 了），请填新 token', error: e.message })
          break
        }
        if (e.status === 409 && /webhook/i.test(e.description) && !webhookCleared) {
          // 机器人之前配过 webhook：getUpdates 与 webhook 互斥。删掉 webhook（不丢待收消息）再轮询。
          webhookCleared = true
          this.log?.warn(this.id, 'telegram-webhook-deleted', {})
          await this.call('deleteWebhook', { drop_pending_updates: false }).catch((e2) => this.log?.warn(this.id, 'delete-webhook-failed', { error: e2 }))
          continue
        }
        const wait = e.retryAfter ? e.retryAfter * 1000 : backoff
        const hint = e.status === 409 ? '同一个机器人 token 在别处也在 getUpdates（另一台 DSH / OpenClaw？），两边会互相踢' : undefined
        this.setState('reconnecting', { error: e.message, retryInMs: wait, ...(hint ? { hint } : {}) })
        await this.sleep(wait)
        if (!e.retryAfter) backoff = Math.min(backoff * 2, this.backoffMax)
        continue
      }
      backoff = this.backoffMin
      timeoutStreak = 0
      if (this.state.state !== 'online') this.setState('online', { botId: String(this.me?.id || ''), username: this.me?.username })
      for (const u of updates || []) {
        this.offset = u.update_id + 1
        try { this.onUpdate(u) } catch (e) { this.log?.warn(this.id, 'parse-failed', { error: e }) }
      }
      if (updates?.length) this.store?.upsertChannel(this.id, { config: { offset: this.offset } })
    }
  }

  sleep (ms) {
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms)
      this.abort?.signal.addEventListener('abort', () => { clearTimeout(t); resolve() }, { once: true })
    })
  }

  // ── 入站 ──────────────────────────────────────────────────────────────────
  onUpdate (u) {
    if (u.callback_query) return this.onCallback(u.callback_query)
    const m = u.message
    if (!m || !m.from || m.from.is_bot) return
    const chatType = m.chat.type === 'private' ? 'p2p' : (m.chat.type === 'group' || m.chat.type === 'supergroup') ? 'group' : null
    if (!chatType) return
    const uname = this.me?.username ? `@${this.me.username}` : null
    let text = m.text ?? m.caption ?? ''
    const entities = m.entities || m.caption_entities || []
    let mentioned = chatType === 'p2p'
    for (const en of entities) {
      const frag = text.slice(en.offset, en.offset + en.length)
      if (en.type === 'mention' && uname && frag.toLowerCase() === uname.toLowerCase()) mentioned = true
      if (en.type === 'text_mention' && en.user?.id === this.me?.id) mentioned = true
      if (en.type === 'bot_command' && uname && frag.toLowerCase().endsWith(uname.toLowerCase())) mentioned = true
    }
    if (m.reply_to_message?.from?.id && m.reply_to_message.from.id === this.me?.id) mentioned = true
    if (uname) text = text.replace(new RegExp(`(^|\\s)${escapeRe(uname)}\\b`, 'ig'), '$1').replace(new RegExp(`^(/\\w+)${escapeRe(uname)}`, 'i'), '$1')

    // 深链 t.me/<bot>?start=<配对码> 发来的是「/start 12345678」：当成配对码。
    const deep = /^\/start\s+(\d{8})$/.exec(text.trim())
    if (deep) text = deep[1]
    const attachments = []
    const notes = []
    const add = (kind, f, name, mime) => {
      if (!f?.file_id) return
      if (f.file_size && f.file_size > TG_DOWNLOAD_LIMIT) { notes.push(`[${name || kind} ${Math.round(f.file_size / 1048576)} MB，超过 Telegram 机器人 20 MB 下载上限，未能读取]`); return }
      attachments.push({ kind, name, mime, size: f.file_size || null, fetch: () => this.download(f.file_id) })
    }
    if (m.photo?.length) add('image', m.photo[m.photo.length - 1], 'photo.jpg', 'image/jpeg')
    if (m.document) add(m.document.mime_type?.startsWith('image/') ? 'image' : 'file', m.document, m.document.file_name || 'file', m.document.mime_type)
    if (m.voice) add('voice', m.voice, 'voice.ogg', m.voice.mime_type || 'audio/ogg')
    if (m.audio) add('file', m.audio, m.audio.file_name || 'audio', m.audio.mime_type)
    if (m.video) add('video', m.video, m.video.file_name || 'video.mp4', m.video.mime_type || 'video/mp4')
    if (m.video_note) add('video', m.video_note, 'video_note.mp4', 'video/mp4')
    if (m.sticker && !text) text = m.sticker.emoji || '[贴纸]'
    if (!text.trim() && attachments.length) text = attachments.map((a) => a.kind === 'image' ? '[图片]' : a.kind === 'voice' ? '[语音]' : a.kind === 'video' ? '[视频]' : `[文件] ${a.name}`).join(' ')
    if (notes.length) text = [text, ...notes].filter(Boolean).join('\n')
    if (!text.trim() && !attachments.length) return
    const name = [m.from.first_name, m.from.last_name].filter(Boolean).join(' ') || m.from.username || null
    this.emit('message', {
      id: `${m.chat.id}:${m.message_id}`,
      chatType,
      chatId: String(m.chat.id),
      chatName: m.chat.title || null,
      senderId: String(m.from.id),
      senderName: name,
      text: text.trim(),
      mentioned,
      attachments,
      replyCtx: { chatId: m.chat.id, messageId: m.message_id, threadId: m.is_topic_message ? m.message_thread_id : undefined },
      raw: m,
    })
  }

  /** 审批按钮：callback_data = dshap:<approve|reject>:<编号>。翻译成「同意 编号」交给网关的审批逻辑（群里只认主人）。 */
  onCallback (cq) {
    const [tag, decision, ref] = String(cq.data || '').split(':')
    this.call('answerCallbackQuery', { callback_query_id: cq.id, ...(tag === APPROVAL_CB ? { text: decision === 'approve' ? '已提交：同意' : '已提交：拒绝' } : {}) }).catch(() => {})
    if (tag !== APPROVAL_CB || !cq.message || cq.from?.is_bot) return
    const chat = cq.message.chat
    const chatType = chat.type === 'private' ? 'p2p' : 'group'
    this.emit('message', {
      id: `cb:${cq.id}`,
      chatType,
      chatId: String(chat.id),
      senderId: String(cq.from.id),
      senderName: [cq.from.first_name, cq.from.last_name].filter(Boolean).join(' ') || cq.from.username || null,
      text: `${decision === 'approve' ? '同意' : '拒绝'} ${ref}`,
      mentioned: true,
      attachments: [],
      replyCtx: { chatId: chat.id, messageId: cq.message.message_id, threadId: cq.message.is_topic_message ? cq.message.message_thread_id : undefined },
      raw: cq,
    })
  }

  async download (fileId) {
    const f = await this.call('getFile', { file_id: fileId })
    if (!f?.file_path) throw new Error('Telegram getFile 没有返回 file_path（文件可能超过 20 MB）')
    const res = await this.fetch(`${this.apiBase}/file/bot${this.token}/${f.file_path}`)
    if (!res.ok) throw new Error(`Telegram 文件下载失败 HTTP ${res.status}`)
    return Buffer.from(await res.arrayBuffer())
  }

  // ── 出站 ──────────────────────────────────────────────────────────────────
  base (msg) {
    const c = msg.replyCtx || {}
    return {
      chat_id: c.chatId ?? msg.chatId,
      ...(c.threadId ? { message_thread_id: c.threadId } : {}),
      ...(c.messageId ? { reply_parameters: { message_id: c.messageId, allow_sending_without_reply: true } } : {}),
    }
  }

  async sendText (params, text, extra = {}) {
    if (this.parseMode === 'html') {
      try {
        return await this.call('sendMessage', { ...params, text: mdToTelegramHtml(text), parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...extra })
      } catch (e) {
        if (e.status !== 400 || !/parse|entit|tag/i.test(e.description)) throw e
        this.log?.warn(this.id, 'telegram-html-fallback', { error: e })
      }
    }
    return this.call('sendMessage', { ...params, text, link_preview_options: { is_disabled: true }, ...extra })
  }

  async reply (msg, { text }) { return this.sendText(this.base(msg), text) }

  /** target: { chatId } 或 { userId }（私聊 chat_id = 用户 id；需要对方先私聊过机器人）。 */
  async send (target, { text }) {
    const chatId = target.chatId ?? target.userId
    if (chatId === undefined || chatId === null || chatId === '') throw Object.assign(new Error('Telegram 推送需要 target.chatId 或 target.userId'), { code: 'no-target' })
    return this.sendText({ chat_id: chatId }, text)
  }

  async typing (msg, on) {
    const key = String(msg.replyCtx?.chatId ?? msg.chatId)
    clearInterval(this.typingTimers.get(key))
    this.typingTimers.delete(key)
    if (!on) return
    const ping = () => this.call('sendChatAction', { chat_id: msg.replyCtx?.chatId ?? msg.chatId, action: 'typing', ...(msg.replyCtx?.threadId ? { message_thread_id: msg.replyCtx.threadId } : {}) }).catch(() => {})
    ping()
    this.typingTimers.set(key, setInterval(ping, 4500)) // 「正在输入」只持续 5 秒
  }

  /** 图片 ≤10 MB 用 sendPhoto，其余（或更大的图）用 sendDocument（≤50 MB）。 */
  async sendMedia (msg, media) {
    const size = media.buffer.length
    if (size > TG_UPLOAD_LIMIT) throw new Error(`文件 ${Math.round(size / 1048576)} MB，超过 Telegram 机器人 50 MB 上传上限`)
    const asPhoto = media.kind === 'image' && size <= TG_PHOTO_LIMIT && !/\.(svg|bmp|tiff?)$/i.test(media.name || '')
    const form = new FormData()
    for (const [k, v] of Object.entries(this.base(msg))) form.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v))
    form.append(asPhoto ? 'photo' : 'document', new Blob([media.buffer], { type: media.mime || 'application/octet-stream' }), media.name || (asPhoto ? 'image.png' : 'file'))
    return this.call(asPhoto ? 'sendPhoto' : 'sendDocument', null, { form, timeoutMs: 120_000 })
  }

  /** 审批提示 + 内联按钮「同意 / 拒绝」。文字里仍保留「回复 同意/拒绝」的说明（按钮不可用时兜底）。 */
  async sendApproval (msg, entry, text) {
    const r = await this.sendText(this.base(msg), text, {
      reply_markup: { inline_keyboard: [[{ text: '✅ 同意', callback_data: `${APPROVAL_CB}:approve:${entry.id}` }, { text: '⛔ 拒绝', callback_data: `${APPROVAL_CB}:reject:${entry.id}` }]] },
    })
    if (r?.message_id) this.approvalMsgs.set(entry.id, { chatId: r.chat?.id ?? msg.replyCtx?.chatId, messageId: r.message_id })
    return r
  }

  /** 审批已决（IM / App / 超时）：把按钮收掉，避免再点。 */
  async approvalClosed (entry) {
    const m = this.approvalMsgs.get(entry.id)
    if (!m) return
    this.approvalMsgs.delete(entry.id)
    await this.call('editMessageReplyMarkup', { chat_id: m.chatId, message_id: m.messageId, reply_markup: { inline_keyboard: [] } }).catch(() => {})
  }
}

function escapeRe (s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }

function scrub (s, token) { return token ? String(s).split(token).join('<token>') : String(s) }

/** HTML 模式只需转义这三个字符（Bot API「HTML style」）。 */
export function escapeHtml (s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') }

/** MarkdownV2 需要转义的字符（Bot API「MarkdownV2 style」）；纯文本想用 MarkdownV2 发时用它。 */
export function escapeMarkdownV2 (s) { return String(s).replace(/[_*[\]()~`>#+\-=|{}.!\\]/g, '\\$&') }

/**
 * DSH 回复的常见 Markdown → Telegram HTML（b/i/s/code/pre/a/blockquote）。
 * 先把代码块/行内代码抠出来原样转义，再转义其余文本并替换强调和链接；标题变粗体，列表符号变「•」。
 * 解析失败时 sendText 会退回纯文本，所以这里求稳不求全。
 */
export function mdToTelegramHtml (md) {
  const slots = []
  const keep = (html) => `\u0000${slots.push(html) - 1}\u0000`
  let s = String(md ?? '')
  s = s.replace(/```([\w+#.-]*)[^\n]*\n([\s\S]*?)```/g, (_, lang, code) => keep(lang ? `<pre><code class="language-${escapeHtml(lang)}">${escapeHtml(code.replace(/\n$/, ''))}</code></pre>` : `<pre>${escapeHtml(code.replace(/\n$/, ''))}</pre>`))
  s = s.replace(/`([^`\n]+)`/g, (_, code) => keep(`<code>${escapeHtml(code)}</code>`))
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, (_, t, href) => keep(`<a href="${escapeHtml(href).replace(/"/g, '&quot;')}">${escapeHtml(t)}</a>`))
  s = escapeHtml(s)
  s = s.replace(/^#{1,6}\s+(.+)$/gm, '<b>$1</b>')
  s = s.replace(/^(\s*)[-*+]\s+/gm, '$1• ')
  s = s.replace(/^&gt;\s?(.*)$/gm, '<blockquote>$1</blockquote>').replace(/<\/blockquote>\n<blockquote>/g, '\n')
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>').replace(/__([^_\n]+)__/g, '<b>$1</b>')
  s = s.replace(/(^|[^\w*])\*([^*\n]+)\*(?!\w)/g, '$1<i>$2</i>').replace(/(^|[^\w_])_([^_\n]+)_(?!\w)/g, '$1<i>$2</i>')
  s = s.replace(/~~([^~\n]+)~~/g, '<s>$1</s>')
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => slots[Number(i)])
}
