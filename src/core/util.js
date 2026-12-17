// 通用小工具：日志环、去重、文本分段、配对码。纯 Node，无依赖。
import { randomBytes, randomInt } from 'node:crypto'

/** 有界日志环：App「日志」页读它；同时可选落文件（由 store 负责）。不记消息正文以外的凭据。 */
export class LogRing {
  constructor (limit = 500) {
    this.limit = limit
    this.rows = []
    this.seq = 0
    this.listeners = new Set()
  }

  push (level, channel, event, detail = {}) {
    const row = { seq: ++this.seq, ts: Date.now(), level, channel: channel || null, event, ...redact(detail) }
    this.rows.push(row)
    if (this.rows.length > this.limit) this.rows.splice(0, this.rows.length - this.limit)
    for (const fn of this.listeners) { try { fn(row) } catch {} }
    return row
  }

  info (channel, event, detail) { return this.push('info', channel, event, detail) }
  warn (channel, event, detail) { return this.push('warn', channel, event, detail) }
  error (channel, event, detail) { return this.push('error', channel, event, detail) }

  /** 增量读：after=上次拿到的最大 seq。 */
  since (after = 0, channel = null, limit = 200) {
    return this.rows.filter((r) => r.seq > after && (!channel || r.channel === channel)).slice(-limit)
  }
}

const SECRET_KEYS = /secret|token|password|aes|key$/i
/** 日志里永远不出现凭据：键名像凭据的值一律打码。 */
export function redact (obj) {
  const out = {}
  for (const [k, v] of Object.entries(obj || {})) {
    if (SECRET_KEYS.test(k) && typeof v === 'string') out[k] = v ? `${v.slice(0, 3)}***` : ''
    else if (v instanceof Error) out[k] = v.message
    else out[k] = v
  }
  return out
}

/** 按 msgId 去重（各平台都可能重推：飞书 3 秒未处理重推、企微/QQ 网络重推）。 */
export class Dedup {
  constructor (ttlMs = 10 * 60 * 1000, max = 5000) {
    this.ttl = ttlMs
    this.max = max
    this.map = new Map()
  }

  seen (id) {
    if (!id) return false
    const now = Date.now()
    if (this.map.has(id) && now - this.map.get(id) < this.ttl) return true
    this.map.set(id, now)
    if (this.map.size > this.max) {
      for (const [k, t] of this.map) { if (now - t > this.ttl || this.map.size > this.max) this.map.delete(k); else break }
    }
    return false
  }
}

/**
 * 长回复按平台上限切段：优先在空行、换行、句号处断，不在代码块中间硬切时尽量补回围栏。
 * limit 按 JS 字符计（各平台口径不同，适配器传自己的保守值）。
 */
export function chunkText (text, limit) {
  const s = String(text ?? '')
  if (!limit || s.length <= limit) return s ? [s] : []
  const out = []
  let rest = s
  while (rest.length > limit) {
    let cut = -1
    for (const sep of ['\n\n', '\n', '。', '. ', ' ']) {
      const i = rest.lastIndexOf(sep, limit)
      if (i > limit * 0.5) { cut = i + sep.length; break }
    }
    if (cut <= 0) cut = limit
    let head = rest.slice(0, cut)
    rest = rest.slice(cut)
    // 代码围栏没闭合：本段补收尾，下段补开头，避免对端 Markdown 整段错乱。
    const fences = (head.match(/```/g) || []).length
    if (fences % 2 === 1) { head += '\n```'; rest = '```\n' + rest }
    out.push(head)
  }
  if (rest) out.push(rest)
  return out
}

/** 8 位数字配对码（与 muse-wecom-bridge 同口径：好念、好输）。 */
export function newPairCode () {
  return String(randomInt(10_000_000, 99_999_999))
}

export function newId (prefix = '') {
  return prefix + randomBytes(9).toString('base64url')
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
