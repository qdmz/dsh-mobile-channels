// 模拟微信 iLink 后端 + CDN（按 Tencent/openclaw-weixin docs/protocol_zh_CN.md）。
// 记录所有调用；二维码状态、getupdates 结果都可由测试脚本化。
import http from 'node:http'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

export async function startMockIlink ({ token = 'bot-tok-1' } = {}) {
  const calls = []
  const qrScript = []       // get_qrcode_status 依次返回的状态对象；空了就 wait
  const updates = []        // getupdates 依次返回；空了就挂起 holdMs 后返回空
  const holders = new Set() // 挂起中的 getupdates
  const cdnFiles = new Map() // encrypted_query_param → ciphertext
  const uploads = []         // {filekey, ciphertext, req}
  let qrSeq = 0
  const state = { holdMs: 150, token, failUpdates: 0, failStatus: 500 }

  function flush () {
    for (const h of [...holders]) { holders.delete(h); h() }
  }

  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const raw = Buffer.concat(chunks)
    const url = new URL(req.url, 'http://x')
    const p = url.pathname
    let body = null
    if (req.headers['content-type']?.includes('json') && raw.length) { try { body = JSON.parse(raw.toString()) } catch {} }
    const call = { method: req.method, path: p, query: Object.fromEntries(url.searchParams), headers: req.headers, body }
    calls.push(call)
    const json = (obj, status = 200, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(obj)) }
    const authed = () => req.headers.authorization === `Bearer ${state.token}` && req.headers.authorizationtype === 'ilink_bot_token'

    // ── CDN ──
    if (p === '/c2c/upload' && req.method === 'POST') {
      const param = `dl-${uploads.length + 1}-${url.searchParams.get('filekey')}`
      uploads.push({ filekey: url.searchParams.get('filekey'), uploadParam: url.searchParams.get('encrypted_query_param'), ciphertext: raw })
      cdnFiles.set(param, raw)
      res.writeHead(200, { 'x-encrypted-param': param }); res.end()
      return
    }
    if (p === '/c2c/download') {
      const buf = cdnFiles.get(url.searchParams.get('encrypted_query_param'))
      if (!buf) { res.writeHead(404); res.end(); return }
      res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end(buf)
      return
    }

    // ── 绑定 ──
    if (p === '/ilink/bot/get_bot_qrcode') {
      qrSeq++
      return json({ qrcode: `qr-${qrSeq}`, qrcode_img_content: `https://liteapp.weixin.qq.com/q/mock-${qrSeq}` })
    }
    if (p === '/ilink/bot/get_qrcode_status') {
      const next = qrScript.shift()
      if (!next) { await new Promise((r) => setTimeout(r, 30)); return json({ status: 'wait' }) }
      if (typeof next === 'function') {
        const r = next(call)
        if (!r) { qrScript.unshift(next); await new Promise((r2) => setTimeout(r2, 30)); return json({ status: 'wait' }) } // 条件未满足：不消费
        return json(r)
      }
      return json(next)
    }

    // ── Bot API（鉴权）──
    if (!authed()) return json({ ret: -1, errmsg: 'unauthorized' }, 401)
    if (p === '/ilink/bot/getupdates') {
      if (state.failUpdates > 0) { state.failUpdates--; return json({ ret: -1 }, state.failStatus) }
      const next = updates.shift()
      if (next) return json(typeof next === 'function' ? next(call) : next)
      await new Promise((resolve) => { const t = setTimeout(() => { holders.delete(done); resolve() }, state.holdMs); const done = () => { clearTimeout(t); resolve() }; holders.add(done) })
      const late = updates.shift()
      return json(late ? (typeof late === 'function' ? late(call) : late) : { ret: 0, msgs: [], get_updates_buf: body?.get_updates_buf || '' })
    }
    if (p === '/ilink/bot/sendmessage') return json({ ret: 0, errmsg: '' })
    if (p === '/ilink/bot/getuploadurl') return json({ upload_param: `up-${body.filekey}` })
    if (p === '/ilink/bot/getconfig') return json({ ret: 0, typing_ticket: 'dHlwaW5n' })
    if (p === '/ilink/bot/sendtyping') return json({ ret: 0 })
    if (p === '/ilink/bot/msg/notifystart' || p === '/ilink/bot/msg/notifystop') return json({ ret: 0, errmsg: '' })
    json({ ret: -404 }, 404)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  return {
    base,
    cdnBase: `${base}/c2c`,
    calls,
    qrScript,
    uploads,
    state,
    /** 推一条入站消息（下一次 getupdates 返回）。 */
    pushUpdate (msgs, cursor) { updates.push({ ret: 0, msgs, get_updates_buf: cursor || `cur-${calls.length}` }); flush() },
    pushRaw (obj) { updates.push(obj); flush() },
    /** 把明文按 iLink 规则加密放到 CDN，返回媒体引用。 */
    putMedia (plain, { keyForm = 'hex-b64' } = {}) {
      const key = randomBytes(16)
      const c = createCipheriv('aes-128-ecb', key, null)
      const enc = Buffer.concat([c.update(plain), c.final()])
      const param = `in-${cdnFiles.size + 1}`
      cdnFiles.set(param, enc)
      const aes_key = keyForm === 'raw-b64' ? key.toString('base64') : Buffer.from(key.toString('hex')).toString('base64')
      return { media: { encrypt_query_param: param, aes_key, encrypt_type: 1 }, keyHex: key.toString('hex') }
    },
    decryptUpload (u, keyHex) {
      const d = createDecipheriv('aes-128-ecb', Buffer.from(keyHex, 'hex'), null)
      return Buffer.concat([d.update(u.ciphertext), d.final()])
    },
    sent () { return calls.filter((c) => c.path === '/ilink/bot/sendmessage').map((c) => c.body.msg) },
    close: () => { flush(); return new Promise((r) => { server.closeAllConnections?.(); server.close(r) }) },
  }
}

/** 构造一条 iLink 用户消息。 */
export function ilinkMsg ({ id, from = 'wx_owner@im.wechat', text, items, contextToken = 'ctx-1' }) {
  return {
    seq: id, message_id: id, from_user_id: from, to_user_id: 'bot@im.bot', message_type: 1, message_state: 2,
    context_token: contextToken, create_time_ms: Date.now(),
    item_list: items || [{ type: 1, text_item: { text } }],
  }
}
