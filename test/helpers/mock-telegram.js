// 模拟 Telegram Bot API：/bot<token>/<method>（JSON 或 multipart）、/file/bot<token>/<path>、getUpdates 长轮询。
import http from 'node:http'

export const TG_TOKEN = '123456:TEST-token_abcdefghijklmnopqrstuv'

export async function startMockTelegram ({ token = TG_TOKEN, botId = 900, username = 'DshTestBot', webhookActive = false, files = {} } = {}) {
  const calls = []
  const updates = []
  let waiters = []
  let nextUpdateId = 1000
  let nextMsgId = 5000
  const state = { webhookActive, conflictOnce: false, hangOnce: false }
  const sockets = new Set()

  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const raw = Buffer.concat(chunks)
    const url = new URL(req.url, 'http://x')
    const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
    const fm = /^\/file\/bot([^/]+)\/(.+)$/.exec(url.pathname)
    if (fm) {
      if (fm[1] !== token) return json(401, { ok: false, error_code: 401, description: 'Unauthorized' })
      calls.push({ method: 'FILE', path: fm[2] })
      const f = Object.values(files).find((x) => x.path === fm[2])
      if (!f) { res.writeHead(404); res.end(); return }
      res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end(f.data); return
    }
    const m = /^\/bot([^/]+)\/(\w+)$/.exec(url.pathname)
    if (!m) return json(404, { ok: false, error_code: 404, description: 'Not Found' })
    if (m[1] !== token) return json(401, { ok: false, error_code: 401, description: 'Unauthorized' })
    const method = m[2]
    const ct = req.headers['content-type'] || ''
    const params = ct.includes('json') && raw.length ? JSON.parse(raw.toString()) : {}
    const call = { method, params, contentType: ct, raw: ct.includes('multipart') ? raw : null, at: Date.now() }
    calls.push(call)
    const ok = (result) => json(200, { ok: true, result })
    switch (method) {
      case 'getMe': return ok({ id: botId, is_bot: true, first_name: 'DSH', username, can_read_all_group_messages: false })
      case 'deleteWebhook': state.webhookActive = false; return ok(true)
      case 'getUpdates': {
        if (state.webhookActive) return json(409, { ok: false, error_code: 409, description: "Conflict: can't use getUpdates method while webhook is active; use deleteWebhook to delete the webhook first" })
        if (state.hangOnce) { state.hangOnce = false; await new Promise((r) => setTimeout(r, 1500)); if (res.destroyed) return }
        if (state.conflictOnce) { state.conflictOnce = false; return json(409, { ok: false, error_code: 409, description: 'Conflict: terminated by other getUpdates request; make sure that only one bot instance is running' }) }
        const offset = params.offset || 0
        const pick = () => updates.filter((u) => u.update_id >= offset)
        if (offset) for (let i = updates.length - 1; i >= 0; i--) if (updates[i].update_id < offset) updates.splice(i, 1)
        let got = pick()
        if (!got.length) {
          await new Promise((resolve) => { const t = setTimeout(resolve, Math.min((params.timeout || 0) * 1000, 2000)); waiters.push(() => { clearTimeout(t); resolve() }) })
          got = pick()
        }
        if (res.destroyed) return
        return ok(got)
      }
      case 'getFile': {
        const f = files[params.file_id]
        if (!f) return json(400, { ok: false, error_code: 400, description: 'Bad Request: file is too big' })
        return ok({ file_id: params.file_id, file_path: f.path, file_size: f.data.length })
      }
      case 'sendMessage': {
        if (params.parse_mode === 'HTML' && /<bad>/.test(params.text)) return json(400, { ok: false, error_code: 400, description: "Bad Request: can't parse entities: Unsupported start tag \"bad\"" })
        return ok({ message_id: ++nextMsgId, chat: { id: params.chat_id }, text: params.text })
      }
      case 'sendPhoto': case 'sendDocument': return ok({ message_id: ++nextMsgId, chat: { id: 0 } })
      case 'sendChatAction': case 'answerCallbackQuery': case 'editMessageReplyMarkup': return ok(true)
      default: return json(400, { ok: false, error_code: 400, description: `Bad Request: method ${method} not mocked` })
    }
  })
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)) })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const push = (u) => {
    const upd = { update_id: nextUpdateId++, ...u }
    updates.push(upd)
    const w = waiters; waiters = []
    for (const fn of w) fn()
    return upd
  }
  return {
    port,
    apiBase: `http://127.0.0.1:${port}`,
    token,
    botId,
    username,
    calls,
    state,
    files,
    push,
    sent: (method = 'sendMessage') => calls.filter((c) => c.method === method),
    close: () => new Promise((r) => { for (const fn of waiters) fn(); for (const s of sockets) s.destroy(); server.close(r) }),
  }
}

let mid = 1
/** 构造一条 message update。 */
export function tgMessage ({ chatId = 111, chatType = 'private', fromId = 111, text, entities, caption, photo, document, replyToBot = false, botId = 900, title } = {}) {
  const msg = {
    message_id: mid++,
    from: { id: fromId, is_bot: false, first_name: `U${fromId}` },
    chat: { id: chatId, type: chatType, ...(title ? { title } : {}) },
    date: Math.floor(Date.now() / 1000),
  }
  if (text !== undefined) msg.text = text
  if (entities) msg.entities = entities
  if (caption !== undefined) msg.caption = caption
  if (photo) msg.photo = photo
  if (document) msg.document = document
  if (replyToBot) msg.reply_to_message = { message_id: 1, from: { id: botId, is_bot: true } }
  return { message: msg }
}

export function tgCallback ({ data, fromId = 111, chatId = 111, chatType = 'private', messageId = 7 }) {
  return { callback_query: { id: `cq${mid++}`, from: { id: fromId, is_bot: false, first_name: `U${fromId}` }, data, message: { message_id: messageId, chat: { id: chatId, type: chatType } } } }
}
