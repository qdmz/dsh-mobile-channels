// 通道适配器基类。每个平台一个子类，只做「平台协议 ⇄ 统一消息」的翻译，不碰会话与准入。
//
// 统一入站消息（emit('message', msg)）：
//   { id, chatType: 'p2p'|'group', chatId, chatName?, senderId, senderName?, text, mentioned,
//     attachments: [{ kind:'image'|'file'|'voice'|'video', name?, mime?, fetch?: () => Promise<Buffer> }],
//     replyCtx: <适配器私有：回复要用的 msg_id / req_id / context_token 等>, raw }
// 出站：reply(msg, {text}) 被动回复；send(target, {text}) 主动推送；openStream(msg) 流式（可选）。
import { EventEmitter } from 'node:events'

export class ChannelAdapter extends EventEmitter {
  static kind = 'base'
  static label = '基类'
  /** stable = 有测试 + 有一手文档；beta = 一手文档但未联调；skeleton = 只有骨架。 */
  static maturity = 'skeleton'
  static textLimit = 4000
  /** login: 'credentials' 填凭据 | 'qr' 扫码 | 'both' */
  static login = 'credentials'
  static capabilities = { text: true, image: false, file: false, voice: false, video: false, stream: false, proactive: false, group: false }

  constructor ({ id, config = {}, secrets = {}, log, store }) {
    super()
    this.id = id
    this.config = config
    this.secrets = secrets
    this.log = log
    this.store = store
    this.state = { state: 'stopped' }
    this.fetch = config.fetch || globalThis.fetch
  }

  setState (state, detail = {}) {
    this.state = { state, since: Date.now(), ...detail }
    this.emit('status', this.state)
    this.log?.info(this.id, `state:${state}`, detail)
  }

  status () { return this.state }
  async start () { throw new Error('not implemented') }
  async stop () { this.setState('stopped') }
  async reply (_msg, _out) { throw new Error('not implemented') }
  async send (_target, _out) { throw Object.assign(new Error('proactive unsupported'), { code: 'proactive-unsupported' }) }

  /** 扫码登录（App「扫码」页）：返回 { url, expiresAt }；状态经 loginStatus() 轮询。 */
  async login () { throw Object.assign(new Error('qr login unsupported'), { code: 'login-unsupported' }) }
  loginStatus () { return this._login || { state: 'idle' } }

  async jsonFetch (url, init = {}) {
    const res = await this.fetch(url, {
      ...init,
      headers: { 'content-type': 'application/json; charset=utf-8', ...(init.headers || {}) },
      body: init.body && typeof init.body !== 'string' ? JSON.stringify(init.body) : init.body,
    })
    const text = await res.text()
    let json = null
    try { json = text ? JSON.parse(text) : null } catch {}
    if (!res.ok) {
      const e = new Error(`HTTP ${res.status} ${url.split('?')[0]}: ${text.slice(0, 200)}`)
      e.status = res.status
      e.body = json
      throw e
    }
    return json
  }
}
