// 本地模拟通道：开发/演示用（App 上可选「测试通道」验证整条链路，不需要任何平台账号）。
import { randomUUID } from 'node:crypto'
import { ChannelAdapter } from './base.js'

export class MockAdapter extends ChannelAdapter {
  static kind = 'mock'
  static label = '测试通道'
  static maturity = 'stable'
  static textLimit = 4000
  static capabilities = { text: true, image: false, file: false, voice: false, video: false, stream: true, proactive: true, group: true }

  constructor (o) { super(o); this.outbox = [] }
  async start () { this.setState('online') }
  inject ({ text, senderId = 'u1', chatType = 'p2p', chatId, mentioned = true, id = randomUUID() }) {
    const msg = { id, chatType, chatId: chatId || senderId, senderId, text, mentioned, attachments: [], replyCtx: {} }
    this.emit('message', msg)
    return msg
  }

  async reply (msg, { text }) { this.outbox.push({ to: msg.senderId, text, kind: 'reply' }); this.emit('sent', text) }
  async send (target, { text }) { this.outbox.push({ to: target.userId || target.chatId, text, kind: 'push' }); this.emit('sent', text) }
  async openStream (msg) {
    const rec = { to: msg.senderId, updates: [], text: null, kind: 'stream' }
    this.outbox.push(rec)
    return { update: async (t) => { rec.updates.push(t) }, finish: async (t) => { rec.text = t; this.emit('sent', t) } }
  }
}
