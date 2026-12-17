// 企业微信「智能机器人」API 模式 · 长连接。
// 一手文档：
//   智能机器人长连接 https://developer.work.weixin.qq.com/document/path/101463
//     wss://openws.work.weixin.qq.com → aibot_subscribe{bot_id,secret} → aibot_msg_callback / aibot_event_callback
//     → aibot_respond_msg（透传 req_id，流式 stream.id，10 分钟内 finish）/ aibot_send_msg（主动推送，需用户先发过消息）
//     → 每 30 秒 ping。每个机器人同一时间只能一条有效长连接，新连接踢旧连接。
//     → 给某会话发消息 30 条/分钟、1000 条/小时；收到回调后 24 小时内可回复。
//     → 图片/语音/文件/视频仅单聊；媒体 url 5 分钟有效，AES-256-CBC + 每条独立 aeskey。
//   开发前必读 https://developer.work.weixin.qq.com/document/path/101805 （长连接凭证 = BotID + Secret）
// 扫码建机器人：work.weixin.qq.com/ai/qc（官方 @wecom/wecom-openclaw-cli 在用，未进开发者文档，可能变）。
import { createDecipheriv, randomUUID } from 'node:crypto'
import { ChannelAdapter } from './base.js'

const WS_URL = 'wss://openws.work.weixin.qq.com'
const QC_BASE = 'https://work.weixin.qq.com/ai/qc'

export class WecomAdapter extends ChannelAdapter {
  static kind = 'wecom'
  static label = '企业微信'
  static maturity = 'stable'
  static textLimit = 6000            // 流式 content 上限 20480 字节（UTF-8），中文按 3 字节保守取 6000 字
  static login = 'both'
  static capabilities = { text: true, image: true, file: true, voice: true, video: true, stream: true, proactive: true, group: true }

  constructor (o) {
    super(o)
    this.wsUrl = this.config.wsUrl || WS_URL
    this.pending = new Map()   // req_id → {resolve,reject,timer}
    this.ws = null
    this.stopped = false
    this.backoff = 1000
    this.heartbeatMs = this.config.heartbeatMs || 30_000
    this.streamThrottleMs = this.config.streamThrottleMs ?? 2500
  }

  async start () {
    if (!this.secrets.botId || !this.secrets.secret) { this.setState('needs_login', { hint: '填 Bot ID / Secret，或扫码创建智能机器人' }); return }
    this.stopped = false
    await this.connect()
  }

  async stop () {
    this.stopped = true
    clearInterval(this.hb)
    try { this.ws?.close() } catch {}
    this.ws = null
    this.setState('stopped')
  }

  connect () {
    this.setState('connecting')
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl)
      this.ws = ws
      let opened = false
      ws.addEventListener('open', async () => {
        opened = true
        try {
          const r = await this.request('aibot_subscribe', { bot_id: this.secrets.botId, secret: this.secrets.secret })
          if (r.errcode && r.errcode !== 0) throw new Error(`订阅失败 errcode=${r.errcode} ${r.errmsg || ''}`)
          this.backoff = 1000
          clearInterval(this.hb)
          this.hb = setInterval(() => this.request('ping', undefined).catch(() => {}), this.heartbeatMs)
          this.setState('online')
          resolve()
        } catch (e) {
          const err = new Error(`订阅失败：${e.message}`)
          this.setState('error', { error: err.message })
          this.stopped = true // 凭据错就别无限重连
          try { ws.close() } catch {}
          reject(err)
        }
      })
      ws.addEventListener('message', (ev) => this.onFrame(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8')))
      ws.addEventListener('close', () => {
        clearInterval(this.hb)
        if (this.ws === ws) this.ws = null
        if (!opened) reject(new Error('连接失败'))
        if (this.stopped || this.state.state === 'kicked') return
        this.setState('reconnecting', { inMs: this.backoff })
        setTimeout(() => { if (!this.stopped) this.connect().catch(() => {}) }, this.backoff)
        this.backoff = Math.min(this.backoff * 2, 60_000)
      })
      ws.addEventListener('error', () => {})
    })
  }

  request (cmd, body, reqId = randomUUID()) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== 1) return reject(new Error('长连接不在线'))
      const timer = setTimeout(() => { this.pending.delete(reqId); reject(new Error(`${cmd} 超时`)) }, 10_000)
      this.pending.set(reqId, { resolve, reject, timer, cmd })
      this.ws.send(JSON.stringify({ cmd, headers: { req_id: reqId }, ...(body !== undefined ? { body } : {}) }))
    })
  }

  /** 回复类命令共用回调的 req_id，所以不能用 req_id 做应答匹配键：按「发送序」排队匹配。 */
  respond (cmd, reqId, body) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== 1) return reject(new Error('长连接不在线'))
      const key = `${reqId}#${randomUUID()}`
      // 回复帧的应答没等到不算失败（消息多半已送达）：记一笔、放行，别把整轮卡 10 秒。
      const timer = setTimeout(() => { this.pending.delete(key); this.log?.warn(this.id, 'respond-ack-timeout', { cmd }); resolve({ ackTimeout: true }) }, this.config.ackTimeoutMs || 10_000)
      this.pending.set(key, { resolve, reject, timer, cmd, reqId })
      this.ws.send(JSON.stringify({ cmd, headers: { req_id: reqId }, body }))
    })
  }

  settle (reqId, frame) {
    let key = this.pending.has(reqId) ? reqId : null
    if (!key) for (const [k, p] of this.pending) if (p.reqId === reqId) { key = k; break }
    if (!key) return false
    const p = this.pending.get(key)
    this.pending.delete(key)
    clearTimeout(p.timer)
    if (frame.errcode && frame.errcode !== 0) p.reject(Object.assign(new Error(`${p.cmd} errcode=${frame.errcode} ${frame.errmsg || ''}`), { errcode: frame.errcode }))
    else p.resolve(frame)
    return true
  }

  onFrame (raw) {
    let f
    try { f = JSON.parse(raw) } catch { return }
    const reqId = f.headers?.req_id
    if (f.cmd === 'aibot_msg_callback') return this.onMessage(f)
    if (f.cmd === 'aibot_event_callback') return this.onEvent(f)
    if (reqId) this.settle(reqId, f)
  }

  onEvent (f) {
    const ev = f.body?.event || {}
    const type = ev.eventtype || f.body?.eventtype
    if (type === 'disconnected_event') {
      // 同一 BotID 被别处新连接顶掉：别抢回来（会互踢），交给 App 提示用户。
      this.setState('kicked', { hint: '同一个机器人在别处建立了长连接（例如 OpenClaw 或另一台 DSH）' })
      try { this.ws?.close() } catch {}
      return
    }
    if (type === 'enter_chat' && this.config.welcome) {
      this.respond('aibot_respond_welcome_msg', f.headers.req_id, { msgtype: 'text', text: { content: this.config.welcome } }).catch(() => {})
    }
  }

  onMessage (f) {
    const b = f.body || {}
    const group = b.chattype === 'group'
    let text = ''
    const attachments = []
    const media = (kind, o, name) => attachments.push({ kind, name, fetch: () => this.download(o.url, o.aeskey) })
    switch (b.msgtype) {
      case 'text': text = b.text?.content || ''; break
      case 'voice': text = b.voice?.content || '[语音]'; break // 平台已转文字
      case 'image': media('image', b.image); text = '[图片]'; break
      case 'file': media('file', b.file); text = '[文件]'; break
      case 'video': media('video', b.video); text = '[视频]'; break
      case 'mixed':
        for (const it of b.mixed?.msg_item || []) {
          if (it.msgtype === 'text') text += it.text?.content || ''
          else if (it.msgtype === 'image') media('image', it.image)
        }
        break
      default: text = `[${b.msgtype} 消息暂不支持]`
    }
    // 群里只有 @ 机器人才会回调；去掉开头的 @机器人名。
    if (group) text = text.replace(/^@\S+\s*/, '')
    this.emit('message', {
      id: b.msgid,
      chatType: group ? 'group' : 'p2p',
      chatId: group ? b.chatid : b.from?.userid,
      senderId: b.from?.userid,
      text: text.trim(),
      mentioned: true,
      attachments,
      replyCtx: { reqId: f.headers?.req_id, chatId: b.chatid, userId: b.from?.userid, group },
      raw: f,
    })
  }

  async download (url, aeskey) {
    const res = await this.fetch(url)
    if (!res.ok) throw new Error(`企微媒体下载失败 HTTP ${res.status}（链接 5 分钟有效）`)
    const enc = Buffer.from(await res.arrayBuffer())
    return aeskey ? decryptMedia(enc, aeskey) : enc
  }

  // ── 出站 ──
  async reply (msg, { text }) {
    return this.respond('aibot_respond_msg', msg.replyCtx.reqId, { msgtype: 'stream', stream: { id: randomUUID(), finish: true, content: text } })
  }

  /** 原生流式气泡：同一 stream.id 反复推送，finish=true 结束；节流以守 30 条/分钟。 */
  async openStream (msg) {
    const id = randomUUID()
    const reqId = msg.replyCtx.reqId
    let last = 0
    let timer = null
    let latest = ''
    let done = false
    const push = (content, finish) => this.respond('aibot_respond_msg', reqId, { msgtype: 'stream', stream: { id, finish, content } })
    await push(this.config.thinkingText || '思考中…', false)
    return {
      update: async (soFar) => {
        latest = soFar
        if (done) return
        const wait = last + this.streamThrottleMs - Date.now()
        if (wait > 0) { if (!timer) timer = setTimeout(() => { timer = null; if (!done) { last = Date.now(); push(clip(latest), false).catch(() => {}) } }, wait); return }
        last = Date.now()
        await push(clip(soFar), false)
      },
      finish: async (full) => {
        done = true
        clearTimeout(timer)
        const parts = splitBytes(full, 20000)
        await push(parts[0] || '', true)
        for (const p of parts.slice(1)) await this.reply(msg, { text: p }) // 超长部分作为后续回复
      },
    }
  }

  /** target: { userId } 单聊 或 { chatId } 群聊。需要对方先给机器人发过消息。 */
  async send (target, { text }) {
    const single = !!target.userId
    return this.request('aibot_send_msg', { chatid: single ? target.userId : target.chatId, chat_type: single ? 1 : 2, msgtype: 'markdown', markdown: { content: text } })
  }

  // ── 扫码创建智能机器人 ──
  async login () {
    const plat = process.platform === 'darwin' ? 1 : process.platform === 'win32' ? 2 : 3
    const r = await this.jsonFetch(`${this.config.qcBase || QC_BASE}/generate?source=wecom-cli&plat=${plat}`, { method: 'GET' })
    const scode = r?.data?.scode
    const url = r?.data?.auth_url
    if (!scode || !url) throw new Error('获取企业微信二维码失败（接口返回格式变了）')
    this._login = { state: 'waiting', url, expiresAt: Date.now() + 5 * 60_000 }
    const poll = async () => {
      while (this._login.state === 'waiting' && Date.now() < this._login.expiresAt) {
        try {
          const q = await this.jsonFetch(`${this.config.qcBase || QC_BASE}/query_result?scode=${encodeURIComponent(scode)}`, { method: 'GET' })
          if (q?.data?.status === 'success') {
            const b = q.data.bot_info || {}
            this.emit('credentials', { botId: b.botid, secret: b.secret })
            Object.assign(this.secrets, { botId: b.botid, secret: b.secret })
            this._login = { state: 'confirmed', hint: '扫码不返回扫码人身份：请在 App 生成配对码，私聊发给机器人完成主人绑定' }
            return
          }
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, this.config.qcPollMs || 3000))
      }
      if (this._login.state === 'waiting') this._login = { state: 'expired' }
    }
    poll()
    return this._login
  }
}

/** 企业微信媒体：AES-256-CBC，key = base64(aeskey)，IV = key 前 16 字节，PKCS#7（块长 32）。 */
export function decryptMedia (buf, aeskey) {
  const key = Buffer.from(aeskey.length === 43 ? aeskey + '=' : aeskey, 'base64')
  const d = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16))
  d.setAutoPadding(false)
  const out = Buffer.concat([d.update(buf), d.final()])
  const pad = out[out.length - 1]
  return pad > 0 && pad <= 32 ? out.subarray(0, out.length - pad) : out
}

function clip (s) { return splitBytes(s, 20000)[0] || '' }

function splitBytes (s, maxBytes) {
  const out = []
  let cur = ''
  let bytes = 0
  for (const ch of String(s)) {
    const n = Buffer.byteLength(ch)
    if (bytes + n > maxBytes) { out.push(cur); cur = ''; bytes = 0 }
    cur += ch; bytes += n
  }
  if (cur || !out.length) out.push(cur)
  return out
}
