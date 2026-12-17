// 钉钉 · 企业内部应用机器人 · Stream 模式（长连接，不需要公网 IP）。
// 一手文档：
//   Stream 协议  https://opensource.dingtalk.com/developerpedia/docs/learn/stream/protocol
//     POST https://api.dingtalk.com/v1.0/gateway/connections/open {clientId, clientSecret, subscriptions, ua} → {endpoint, ticket}
//     （ticket 90 秒有效、只能建一条连接）→ WebSocket `${endpoint}?ticket=…`
//     帧 {specVersion, type: SYSTEM|EVENT|CALLBACK, headers:{topic, messageId, contentType, time}, data:"<json 字符串>"}
//     应答 {code:200, headers:{contentType:'application/json', messageId}, message:'OK', data}
//     SYSTEM ping → 原样回 opaque；SYSTEM disconnect → 服务端 10 秒后断开，客户端重连
//     机器人消息 topic /v1.0/im/bot/messages/get（单聊直接收；群里只收 @机器人 的消息）
//     同一应用可以有多条 Stream 连接，消息随机推给其中一条（别和 OpenClaw 等共用一个应用）
//   官方 SDK dingtalk-stream（MIT，依赖 ws + axios）实现的就是上面这套协议；本文件按协议文档直接用 Node 22 自带 WebSocket 实现，
//   不引入依赖（与企微适配器同口径），未复制 SDK 代码。
//   接收消息字段 https://open.dingtalk.com/document/orgapp/receive-message
//   消息类型     https://open.dingtalk.com/document/development/robot-message-type （接口方式支持图片/文件；Webhook 方式只支持文本/Markdown/卡片）
//   单聊批量发送 POST /v1.0/robot/oToMessages/batchSend {robotCode, userIds[], msgKey, msgParam}
//   群聊发送     POST /v1.0/robot/groupMessages/send {robotCode, openConversationId, msgKey, msgParam}（msgParam ≤ 15000 字节）
//   下载文件     POST /v1.0/robot/messageFiles/download {downloadCode, robotCode} → {downloadUrl}
//   上传媒体     POST https://oapi.dingtalk.com/media/upload?access_token=…&type=image|file|voice|video（multipart 字段 media）→ media_id
//   访问凭证     POST /v1.0/oauth2/accessToken {appKey, appSecret} → {accessToken, expireIn}
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import { ChannelAdapter } from './base.js'

export const DINGTALK_API = 'https://api.dingtalk.com'
export const DINGTALK_OAPI = 'https://oapi.dingtalk.com'
export const TOPIC_ROBOT = '/v1.0/im/bot/messages/get'
const FILE_TYPES = ['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'zip', 'pdf', 'rar']

export class DingtalkAdapter extends ChannelAdapter {
  static kind = 'dingtalk'
  static label = '钉钉'
  static maturity = 'beta'
  static textLimit = 4000          // msgParam ≤ 15000 字节；中文按 3 字节保守
  static login = 'credentials'
  static capabilities = { text: true, image: true, file: true, voice: true, video: true, stream: false, proactive: true, group: true, approvalButtons: 'p2p' }

  constructor (o) {
    super(o)
    const c = this.config
    this.apiBase = (c.apiBase || DINGTALK_API).replace(/\/$/, '')
    this.oapiBase = (c.oapiBase || DINGTALK_OAPI).replace(/\/$/, '')
    this.backoffMin = c.backoffMinMs ?? 1000
    this.backoffMax = c.backoffMaxMs ?? 60_000
    this.idleReconnectMs = c.idleReconnectMs ?? 300_000
    this.token = null
    this.ws = null
    this.stopped = true
    this.backoff = this.backoffMin
  }

  get appKey () { return this.secrets.appKey || this.secrets.clientId }
  get appSecret () { return this.secrets.appSecret || this.secrets.clientSecret }
  /** 企业内部应用机器人的 robotCode 默认就是 AppKey。 */
  get robotCode () { return this.config.robotCode || this.secrets.robotCode || this.appKey }

  // ── 生命周期 ──────────────────────────────────────────────────────────────
  async start () {
    if (!this.appKey || !this.appSecret) { this.setState('needs_login', { hint: '填应用的 AppKey(Client ID) / AppSecret(Client Secret)；机器人要选 Stream 模式并发布' }); return }
    this.stopped = false
    this.setState('connecting')
    await this.ensureToken() // 凭据错在这里就报出来，不进重连循环
    await this.connect()
  }

  async stop () {
    this.stopped = true
    clearTimeout(this.reconnectTimer)
    clearInterval(this.idleTimer)
    try { this.ws?.close() } catch {}
    this.ws = null
    this.setState('stopped')
  }

  async openConnection () {
    const r = await this.jsonFetch(`${this.apiBase}/v1.0/gateway/connections/open`, {
      method: 'POST',
      headers: { accept: 'application/json' },
      body: { clientId: this.appKey, clientSecret: this.appSecret, ua: 'dsh-mobile-channels/node', localIp: localIp(), subscriptions: [{ type: 'CALLBACK', topic: TOPIC_ROBOT }, { type: 'EVENT', topic: '*' }] },
    }).catch((e) => { throw new Error(`钉钉 Stream 注册失败：${dtError(e)}`) })
    if (!r?.endpoint || !r?.ticket) throw new Error('钉钉 Stream 注册没有返回 endpoint/ticket')
    return `${r.endpoint}${r.endpoint.includes('?') ? '&' : '?'}ticket=${encodeURIComponent(r.ticket)}`
  }

  /** 首次连接失败直接抛给调用方（App 看到 error）；之后断线走指数退避重连，每次重新注册拿新 ticket。 */
  async connect (first = true) {
    const url = await this.openConnection()
    if (this.stopped) return
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(url)
      this.ws = ws
      let opened = false
      ws.addEventListener('open', () => {
        opened = true
        this.backoff = this.backoffMin
        this.lastFrameAt = Date.now()
        clearInterval(this.idleTimer)
        if (this.idleReconnectMs > 0) {
          // 长时间一帧都没有（服务端会定期 ping）：多半是半开连接，主动断开重连。
          this.idleTimer = setInterval(() => {
            if (Date.now() - this.lastFrameAt > this.idleReconnectMs) { this.log?.warn(this.id, 'dingtalk-idle-reconnect', {}); try { ws.close() } catch {} }
          }, Math.min(this.idleReconnectMs, 30_000))
        }
        this.setState('online', { robotCode: this.robotCode })
        resolve()
      })
      ws.addEventListener('message', (ev) => this.onFrame(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'), ws))
      ws.addEventListener('close', () => {
        clearInterval(this.idleTimer)
        if (this.ws === ws) this.ws = null
        if (!opened) { if (first) reject(new Error('钉钉 Stream WebSocket 连接失败')); else { resolve(); this.scheduleReconnect() } return }
        if (!this.stopped) this.scheduleReconnect()
      })
      ws.addEventListener('error', () => {})
    })
  }

  scheduleReconnect () {
    if (this.stopped) return
    const wait = this.backoff
    this.setState('reconnecting', { retryInMs: wait })
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = setTimeout(() => {
      if (this.stopped) return
      this.connect(false).catch((e) => { this.log?.warn(this.id, 'dingtalk-reconnect-failed', { error: e }); this.scheduleReconnect() })
    }, wait)
    this.backoff = Math.max(this.backoffMin, Math.min(this.backoff * 2, this.backoffMax))
  }

  ack (ws, messageId, data) {
    if (!messageId) return
    try { ws.send(JSON.stringify({ code: 200, headers: { contentType: 'application/json', messageId }, message: 'OK', data: typeof data === 'string' ? data : JSON.stringify(data) })) } catch {}
  }

  onFrame (raw, ws) {
    this.lastFrameAt = Date.now()
    let f
    try { f = JSON.parse(raw) } catch { return }
    const h = f.headers || {}
    if (f.type === 'SYSTEM') {
      if (h.topic === 'ping') return this.ack(ws, h.messageId, f.data)
      if (h.topic === 'disconnect') {
        // 服务端定期轮换连接：马上建新的，不等它断（退避归零）。
        this.log?.info(this.id, 'dingtalk-server-disconnect', { reason: safeJson(f.data)?.reason })
        this.backoff = 0
        try { ws.close() } catch {}
      }
      return
    }
    if (f.type === 'EVENT') return this.ack(ws, h.messageId, { status: 'SUCCESS', message: 'ok' })
    if (f.type === 'CALLBACK') {
      this.ack(ws, h.messageId, { response: null })
      if (h.topic === TOPIC_ROBOT) {
        const data = safeJson(f.data)
        if (data) { try { this.onRobotMessage(data) } catch (e) { this.log?.warn(this.id, 'parse-failed', { error: e }) } }
      }
    }
  }

  // ── 入站 ──────────────────────────────────────────────────────────────────
  onRobotMessage (d) {
    const group = String(d.conversationType) === '2'
    const senderId = d.senderStaffId || d.senderId
    let text = ''
    const attachments = []
    const file = (kind, code, name, mime) => { if (code) attachments.push({ kind, name, mime, fetch: () => this.download(code) }) }
    const c = d.content || {}
    switch (d.msgtype) {
      case 'text': text = d.text?.content || ''; break
      case 'markdown': text = d.markdown?.text || d.text?.content || ''; break
      case 'picture': file('image', c.downloadCode || c.pictureDownloadCode, 'image.png', null); text = '[图片]'; break
      case 'richText':
        for (const it of c.richText || []) {
          if (it.text) text += it.text
          if (it.type === 'picture' || it.pictureDownloadCode) file('image', it.downloadCode || it.pictureDownloadCode, 'image.png', null)
        }
        break
      case 'file': file('file', c.downloadCode, c.fileName || 'file'); text = `[文件] ${c.fileName || ''}`; break
      case 'audio': text = c.recognition || '[语音]'; if (!c.recognition) file('voice', c.downloadCode, 'voice.amr', 'audio/amr'); break
      case 'video': file('video', c.downloadCode, 'video.mp4', 'video/mp4'); text = '[视频]'; break
      default: text = `[${d.msgtype} 消息暂不支持]`
    }
    if (group) text = text.replace(/^\s*@\S+\s*/, '') // 钉钉一般已去掉 @机器人，保险起见再剥一次开头的 @
    this.emit('message', {
      id: d.msgId || randomUUID(),
      chatType: group ? 'group' : 'p2p',
      chatId: group ? d.conversationId : senderId,
      chatName: d.conversationTitle || null,
      senderId,
      senderName: d.senderNick || null,
      text: text.trim(),
      mentioned: !group || d.isInAtList !== false,
      attachments,
      replyCtx: { webhook: d.sessionWebhook || null, webhookExpiresAt: Number(d.sessionWebhookExpiredTime) || 0, conversationId: d.conversationId, userId: senderId, group },
      raw: d,
    })
  }

  async download (downloadCode) {
    const r = await this.api('/v1.0/robot/messageFiles/download', { downloadCode, robotCode: this.robotCode })
    if (!r?.downloadUrl) throw new Error('钉钉文件下载接口没有返回 downloadUrl')
    const res = await this.fetch(r.downloadUrl)
    if (!res.ok) throw new Error(`钉钉文件下载失败 HTTP ${res.status}`)
    return Buffer.from(await res.arrayBuffer())
  }

  // ── 出站 ──────────────────────────────────────────────────────────────────
  webhookUsable (msg) {
    const c = msg.replyCtx || {}
    return !!c.webhook && (!c.webhookExpiresAt || c.webhookExpiresAt - 5000 > Date.now())
  }

  async postWebhook (msg, body) {
    const r = await this.jsonFetch(msg.replyCtx.webhook, { method: 'POST', body })
    if (r && r.errcode && r.errcode !== 0) throw new Error(`钉钉 sessionWebhook 失败 errcode=${r.errcode} ${r.errmsg || ''}`)
    return r
  }

  /** 被动回复：sessionWebhook 有效就用它（Markdown）；过期了走机器人 OpenAPI。 */
  async reply (msg, { text }) {
    const md = { title: mdTitle(text), text: dtMarkdown(text) }
    if (this.webhookUsable(msg)) {
      try { return await this.postWebhook(msg, { msgtype: 'markdown', markdown: md }) } catch (e) { this.log?.warn(this.id, 'webhook-failed-fallback-openapi', { error: e }) }
    }
    return this.sendTo(this.targetOf(msg), 'sampleMarkdown', md)
  }

  targetOf (msg) {
    const c = msg.replyCtx || {}
    return c.group ? { chatId: c.conversationId || msg.chatId } : { userId: c.userId || msg.senderId }
  }

  /** target: { userId }（员工 userId/staffId，单聊）或 { chatId }（openConversationId，群聊）。 */
  async send (target, { text }) {
    return this.sendTo(target, 'sampleMarkdown', { title: mdTitle(text), text: dtMarkdown(text) })
  }

  async sendTo (target, msgKey, param) {
    const msgParam = JSON.stringify(param)
    if (target.chatId) return this.api('/v1.0/robot/groupMessages/send', { robotCode: this.robotCode, openConversationId: target.chatId, msgKey, msgParam })
    if (target.userId) {
      const r = await this.api('/v1.0/robot/oToMessages/batchSend', { robotCode: this.robotCode, userIds: [String(target.userId)], msgKey, msgParam })
      if (r?.invalidStaffIdList?.length) throw new Error(`钉钉单聊发送失败：userId 无效（${r.invalidStaffIdList.join(',')}）`)
      if (r?.flowControlledStaffIdList?.length) throw new Error('钉钉单聊发送被限流，请稍后再试')
      return r
    }
    throw Object.assign(new Error('钉钉推送需要 target.userId（单聊）或 target.chatId（群 openConversationId）'), { code: 'no-target' })
  }

  /** 图片/文件：先上传拿 media_id，再经 OpenAPI 发到原会话（sessionWebhook 不支持图片/文件）。 */
  async sendMedia (msg, media) {
    const isImage = media.kind === 'image'
    const ext = String(media.name || '').toLowerCase().split('.').pop()
    const mediaId = await this.upload(media, isImage ? 'image' : 'file')
    const target = this.targetOf(msg)
    if (isImage) return this.sendTo(target, 'sampleImageMsg', { photoURL: mediaId })
    return this.sendTo(target, 'sampleFile', { mediaId, fileName: media.name || 'file', fileType: FILE_TYPES.includes(ext) ? ext : (ext || 'file') })
  }

  async upload (media, type) {
    await this.ensureToken()
    const form = new FormData()
    form.append('media', new Blob([media.buffer], { type: media.mime || 'application/octet-stream' }), media.name || (type === 'image' ? 'image.png' : 'file'))
    const res = await this.fetch(`${this.oapiBase}/media/upload?access_token=${encodeURIComponent(this.token.value)}&type=${type}`, { method: 'POST', body: form })
    const j = await res.json().catch(() => null)
    if (!res.ok || !j || (j.errcode && j.errcode !== 0) || !j.media_id) throw new Error(`钉钉媒体上传失败 HTTP ${res.status} errcode=${j?.errcode} ${j?.errmsg || ''}`.trim())
    return j.media_id
  }

  /**
   * 审批提示。单聊用 ActionCard 两个按钮（dtmd 链接：点了等于用户发「同意 编号」）；
   * 群里机器人只收 @ 它的消息，按钮发出的话不带 @ 收不到，所以群里只发文字，让主人「@机器人 同意」。
   */
  async sendApproval (msg, entry, text) {
    const c = msg.replyCtx || {}
    if (c.group) return this.reply(msg, { text: text + '\n\n群里请 @机器人 回复「同意」或「拒绝」。' })
    const btn = (title, word) => ({ title, actionURL: `dtmd://dingtalkclient/sendMessage?content=${encodeURIComponent(`${word} ${entry.id}`)}` })
    const card = { title: 'DSH 请求审批', text: dtMarkdown(text), btnOrientation: '1', btns: [btn('✅ 同意', '同意'), btn('⛔ 拒绝', '拒绝')] }
    if (this.webhookUsable(msg)) {
      try { return await this.postWebhook(msg, { msgtype: 'actionCard', actionCard: card }) } catch (e) { this.log?.warn(this.id, 'approval-card-failed', { error: e }) }
    }
    return this.sendTo(this.targetOf(msg), 'sampleActionCard2', { title: card.title, text: card.text, actionTitle1: card.btns[0].title, actionURL1: card.btns[0].actionURL, actionTitle2: card.btns[1].title, actionURL2: card.btns[1].actionURL })
  }

  // ── REST ──────────────────────────────────────────────────────────────────
  async ensureToken () {
    if (this.token && this.token.expiresAt - 120_000 > Date.now()) return
    let r
    try {
      r = await this.jsonFetch(`${this.apiBase}/v1.0/oauth2/accessToken`, { method: 'POST', body: { appKey: this.appKey, appSecret: this.appSecret } })
    } catch (e) { throw new Error(`钉钉鉴权失败：${dtError(e)}（检查 AppKey/AppSecret）`) }
    if (!r?.accessToken) throw new Error('钉钉鉴权失败：没有返回 accessToken')
    this.token = { value: r.accessToken, expiresAt: Date.now() + (Number(r.expireIn) || 7200) * 1000 }
  }

  async api (path, body) {
    await this.ensureToken()
    try {
      return await this.jsonFetch(`${this.apiBase}${path}`, { method: 'POST', body, headers: { 'x-acs-dingtalk-access-token': this.token.value } })
    } catch (e) {
      if (e.status === 401 || /token/i.test(e.body?.code || '')) this.token = null
      throw new Error(`钉钉 API ${path} 失败：${dtError(e)}`)
    }
  }
}

function dtError (e) {
  const b = e?.body
  if (b && (b.code || b.message)) return `${b.code || ''} ${b.message || ''}`.trim()
  return e?.message || String(e)
}

function safeJson (s) { try { return typeof s === 'string' ? JSON.parse(s) : s } catch { return null } }

function localIp () {
  for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) if (a.family === 'IPv4' && !a.internal) return a.address
  return undefined
}

/** Markdown 消息的 title 只在会话列表/通知里显示：取首行纯文本前 20 字。 */
export function mdTitle (text) {
  const first = String(text || '').split('\n').map((l) => l.replace(/[#>*`_~[\]()!-]/g, '').trim()).find(Boolean) || 'DSH'
  return first.slice(0, 20)
}

/**
 * 钉钉 Markdown 是子集：不认 ``` 代码块里的换行（会挤成一行）、单个换行不换行。
 * 代码块转成每行缩进 4 格之外再加两空格硬换行；普通段落的单换行补成「两空格 + 换行」。
 */
export function dtMarkdown (text) {
  const out = []
  let inCode = false
  for (const line of String(text ?? '').split('\n')) {
    if (/^\s*```/.test(line)) { inCode = !inCode; out.push(''); continue }
    out.push(inCode ? `    ${line}  ` : (line.trim() ? `${line}  ` : line))
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+|\s+$/g, '')
}
