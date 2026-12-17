// 飞书 / Lark 企业自建应用机器人。
// 一手文档：
//   长连接收事件  https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/event-subscription-guide/long-connection-mode
//     —— 只支持企业自建应用；收到后 3 秒内处理完否则重推；每应用最多 50 连接；集群模式只有一个 client 收到。
//   接收消息事件  https://open.feishu.cn/document/server-docs/im-v1/message/events/receive （im.message.receive_v1，按 message_id 去重）
//   回复/发送消息 https://open.feishu.cn/document/server-docs/im-v1/message/reply 、 .../message/create
// 收：官方 SDK WSClient（@larksuiteoapi/node-sdk，MIT，可选依赖）；测试注入 transport。
// 发：REST（tenant_access_token）。扫码建应用：SDK registerApp（OAuth 设备码，官方 README「一键创建应用」）。
import { ChannelAdapter } from './base.js'

export class FeishuAdapter extends ChannelAdapter {
  static kind = 'feishu'
  static label = '飞书'
  static maturity = 'stable'
  static textLimit = 8000
  static login = 'both'
  static capabilities = { text: true, image: true, file: true, voice: true, video: true, stream: false, proactive: true, group: true }

  constructor (o) {
    super(o)
    this.apiBase = this.config.apiBase || (this.config.domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn')
    this.token = null
    this.botOpenId = this.config.botOpenId || null
  }

  // ── 生命周期 ──
  async start () {
    if (!this.secrets.appId || !this.secrets.appSecret) { this.setState('needs_login', { hint: '填 App ID / App Secret，或扫码创建应用' }); return }
    this.setState('connecting')
    await this.ensureToken()
    if (!this.botOpenId) {
      const info = await this.api('GET', '/open-apis/bot/v3/info')
      this.botOpenId = info?.bot?.open_id || null
    }
    this.transport = this.config.transport || await sdkTransport(this.secrets, this.config.domain)
    await this.transport.start((event) => this.onEvent(event))
    this.setState('online', { botOpenId: this.botOpenId })
  }

  async stop () {
    await this.transport?.stop?.()
    this.transport = null
    this.setState('stopped')
  }

  // ── 入站 ──
  /** 飞书要求 3 秒内返回：这里只做解析和 emit，真正处理在网关的异步队列里。 */
  onEvent (event) {
    const data = event?.event || event // SDK 传的是 event 体本身；兼容带 header 的整包
    const m = data?.message
    if (!m) return
    if (data.sender?.sender_type && data.sender.sender_type !== 'user') return // 不接其他机器人（避免互聊死循环）
    const mentions = m.mentions || []
    const mentioned = m.chat_type === 'p2p' || mentions.some((x) => x.id?.open_id && x.id.open_id === this.botOpenId)
    const { text, attachments } = this.parseContent(m, mentions)
    this.emit('message', {
      id: m.message_id,
      chatType: m.chat_type === 'p2p' ? 'p2p' : 'group',
      chatId: m.chat_id,
      senderId: data.sender?.sender_id?.open_id,
      senderName: null,
      text,
      mentioned,
      attachments,
      replyCtx: { messageId: m.message_id, chatId: m.chat_id },
      raw: data,
    })
  }

  parseContent (m, mentions) {
    let c = {}
    try { c = JSON.parse(m.content || '{}') } catch {}
    const attachments = []
    let text = ''
    const res = (key, type) => () => this.download(m.message_id, key, type)
    switch (m.message_type) {
      case 'text': text = c.text || ''; break
      case 'post': {
        const body = c.content ? c : (c.zh_cn || c.en_us || Object.values(c)[0] || {})
        if (body.title) text += body.title + '\n'
        for (const line of body.content || []) {
          text += line.map((el) => el.tag === 'text' || el.tag === 'md' ? el.text : el.tag === 'a' ? `${el.text}(${el.href})` : el.tag === 'at' ? `@${el.user_name || ''}` : '').join('') + '\n'
          for (const el of line) if (el.tag === 'img') attachments.push({ kind: 'image', fetch: res(el.image_key, 'image') })
        }
        break
      }
      case 'image': attachments.push({ kind: 'image', fetch: res(c.image_key, 'image') }); text = '[图片]'; break
      case 'file': attachments.push({ kind: 'file', name: c.file_name, fetch: res(c.file_key, 'file') }); text = `[文件] ${c.file_name || ''}`; break
      case 'audio': attachments.push({ kind: 'voice', fetch: res(c.file_key, 'file') }); text = '[语音]'; break
      case 'media': attachments.push({ kind: 'video', name: c.file_name, fetch: res(c.file_key, 'file') }); text = '[视频]'; break
      default: text = `[${m.message_type} 消息暂不支持]`
    }
    // @ 占位：机器人自己的 @ 去掉，其他人的换成 @名字。
    for (const x of mentions) {
      const isBot = x.id?.open_id === this.botOpenId
      text = text.split(x.key).join(isBot ? '' : `@${x.name}`)
    }
    return { text: text.trim(), attachments }
  }

  async download (messageId, fileKey, type) {
    await this.ensureToken()
    const res = await this.fetch(`${this.apiBase}/open-apis/im/v1/messages/${messageId}/resources/${fileKey}?type=${type}`, { headers: { authorization: `Bearer ${this.token.value}` } })
    if (!res.ok) throw new Error(`飞书资源下载失败 HTTP ${res.status}`)
    return Buffer.from(await res.arrayBuffer())
  }

  // ── 出站 ──
  async reply (msg, { text }) {
    return this.api('POST', `/open-apis/im/v1/messages/${msg.replyCtx.messageId}/reply`, { msg_type: 'post', content: JSON.stringify(mdPost(text)) })
  }

  /** target: { chatId } 或 { openId } */
  async send (target, { text }) {
    const [type, id] = target.openId ? ['open_id', target.openId] : ['chat_id', target.chatId]
    return this.api('POST', `/open-apis/im/v1/messages?receive_id_type=${type}`, { receive_id: id, msg_type: 'post', content: JSON.stringify(mdPost(text)) })
  }

  /** 回推图片/文件：上传拿 image_key / file_key，再回复到原消息。 */
  async sendMedia (msg, media) {
    await this.ensureToken()
    const isImage = media.kind === 'image'
    const form = new FormData()
    if (isImage) form.append('image_type', 'message')
    else { form.append('file_type', feishuFileType(media.name)); form.append('file_name', media.name || 'file') }
    form.append(isImage ? 'image' : 'file', new Blob([media.buffer], { type: media.mime || 'application/octet-stream' }), media.name || (isImage ? 'image.png' : 'file'))
    const res = await this.fetch(`${this.apiBase}/open-apis/im/v1/${isImage ? 'images' : 'files'}`, { method: 'POST', headers: { authorization: `Bearer ${this.token.value}` }, body: form })
    const j = await res.json().catch(() => null)
    if (!res.ok || j?.code !== 0) throw new Error(`飞书上传失败 HTTP ${res.status} code=${j?.code} ${j?.msg || ''}`.trim())
    const content = isImage ? { image_key: j.data.image_key } : { file_key: j.data.file_key }
    const msgType = isImage ? 'image' : 'file'
    if (msg.replyCtx?.messageId) return this.api('POST', `/open-apis/im/v1/messages/${msg.replyCtx.messageId}/reply`, { msg_type: msgType, content: JSON.stringify(content) })
    return this.api('POST', '/open-apis/im/v1/messages?receive_id_type=chat_id', { receive_id: msg.replyCtx?.chatId || msg.chatId, msg_type: msgType, content: JSON.stringify(content) })
  }

  // ── 扫码建应用（registerApp） ──
  async login () {
    const lark = await loadSdk()
    this._login = { state: 'starting' }
    const p = lark.registerApp({
      addons: { scopes: { tenant: ['im:message', 'im:message:send_as_bot', 'im:message.p2p_msg:readonly', 'im:message.group_at_msg:readonly', 'im:resource'] }, events: { items: { tenant: ['im.message.receive_v1'] } } },
      createOnly: !this.secrets.appId,
      ...(this.secrets.appId ? { appId: this.secrets.appId } : {}),
      onQRCodeReady: (info) => { this._login = { state: 'waiting', url: info.url, expiresAt: Date.now() + info.expireIn * 1000 } },
      onStatusChange: (info) => { if (info?.status === 'domain_switched') this.config.domain = 'lark' },
    })
    p.then((r) => {
      this.emit('credentials', { appId: r.client_id, appSecret: r.client_secret })
      Object.assign(this.secrets, { appId: r.client_id, appSecret: r.client_secret })
      const owner = r.user_info?.open_id || r.open_id
      if (owner) this.emit('owner', owner)
      this._login = { state: 'confirmed' }
      this.emit('login-confirmed', { appId: r.client_id })
    }, (e) => { this._login = { state: 'error', error: e.code || e.message } })
    // 等到二维码可用再返回给 App。
    for (let i = 0; i < 100 && this._login.state === 'starting'; i++) await new Promise((r) => setTimeout(r, 100))
    return this._login
  }

  // ── REST ──
  async ensureToken () {
    if (this.token && this.token.expiresAt - 60_000 > Date.now()) return
    const r = await this.jsonFetch(`${this.apiBase}/open-apis/auth/v3/tenant_access_token/internal`, { method: 'POST', body: { app_id: this.secrets.appId, app_secret: this.secrets.appSecret } })
    if (r?.code !== 0) throw new Error(`飞书鉴权失败 code=${r?.code} ${r?.msg || ''}`)
    this.token = { value: r.tenant_access_token, expiresAt: Date.now() + (r.expire || 7200) * 1000 }
  }

  async api (method, path, body) {
    await this.ensureToken()
    const r = await this.jsonFetch(`${this.apiBase}${path}`, { method, body, headers: { authorization: `Bearer ${this.token.value}` } })
    if (r && r.code !== 0) {
      if (r.code === 99991663 || r.code === 99991661) this.token = null // token 失效：下次重取
      throw new Error(`飞书 API ${path.split('?')[0]} 失败 code=${r.code} ${r.msg || ''}`)
    }
    return r?.data ?? r // bot/v3/info 等少数接口把结果放在顶层
  }
}

/** 飞书 file_type：opus/mp4/pdf/doc/xls/ppt/stream。 */
function feishuFileType (name = '') {
  const e = String(name).toLowerCase().split('.').pop()
  if (e === 'pdf') return 'pdf'
  if (['doc', 'docx'].includes(e)) return 'doc'
  if (['xls', 'xlsx', 'csv'].includes(e)) return 'xls'
  if (['ppt', 'pptx'].includes(e)) return 'ppt'
  if (e === 'mp4') return 'mp4'
  if (e === 'opus') return 'opus'
  return 'stream'
}

/** 文本 → post（md 标签），让 DSH 的 Markdown 回复在飞书里正常显示。 */
function mdPost (text) {
  return { zh_cn: { content: [[{ tag: 'md', text }]] } }
}

async function loadSdk () {
  try { return await import('@larksuiteoapi/node-sdk') } catch {
    throw Object.assign(new Error('缺少可选依赖 @larksuiteoapi/node-sdk（npm i @larksuiteoapi/node-sdk）'), { code: 'sdk-missing' })
  }
}

async function sdkTransport (secrets, domain) {
  const lark = await loadSdk()
  let ws = null
  return {
    async start (onEvent) {
      ws = new lark.WSClient({ appId: secrets.appId, appSecret: secrets.appSecret, ...(domain === 'lark' ? { domain: lark.Domain.Lark } : {}), loggerLevel: lark.LoggerLevel.warn })
      ws.start({ eventDispatcher: new lark.EventDispatcher({}).register({ 'im.message.receive_v1': async (data) => { onEvent(data) } }) })
    },
    async stop () { try { ws?.close?.({ force: true }) } catch {} ws = null },
  }
}
