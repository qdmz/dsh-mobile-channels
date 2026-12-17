// 模拟飞书开放平台 REST：tenant_access_token / bot info / 回复 / 发送。记录所有调用。
import http from 'node:http'

export async function startMockFeishu ({ botOpenId = 'ou_bot' } = {}) {
  const calls = []
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const rawBody = Buffer.concat(chunks)
    const isJson = (req.headers['content-type'] || '').includes('json')
    const body = chunks.length && isJson ? JSON.parse(rawBody.toString()) : null
    const url = new URL(req.url, 'http://x')
    calls.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body, auth: req.headers.authorization, contentType: req.headers['content-type'], raw: isJson ? null : rawBody })
    const ok = (data) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ code: 0, msg: 'success', ...data })) }
    if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
      if (body.app_id !== 'cli_test' || body.app_secret !== 'sec_test') { res.writeHead(200); res.end(JSON.stringify({ code: 10014, msg: 'app secret invalid' })); return }
      return ok({ tenant_access_token: 't-123', expire: 7200 })
    }
    if (req.headers.authorization !== 'Bearer t-123') { res.writeHead(200); res.end(JSON.stringify({ code: 99991663, msg: 'token invalid' })); return }
    if (url.pathname === '/open-apis/im/v1/images') return ok({ data: { image_key: 'img_k_' + calls.length } })
    if (url.pathname === '/open-apis/im/v1/files') return ok({ data: { file_key: 'file_k_' + calls.length } })
    const resM = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/resources\/([^/]+)$/.exec(url.pathname)
    if (resM) { res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end(Buffer.from(`res:${resM[2]}:${url.searchParams.get('type')}`)); return }
    if (url.pathname === '/open-apis/bot/v3/info') return ok({ bot: { open_id: botOpenId, app_name: 'DSH' } })
    if (/^\/open-apis\/im\/v1\/messages\/[^/]+\/reply$/.test(url.pathname)) return ok({ data: { message_id: 'om_reply_' + calls.length } })
    if (url.pathname === '/open-apis/im/v1/messages') return ok({ data: { message_id: 'om_send_' + calls.length } })
    res.writeHead(404); res.end('{}')
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { apiBase: `http://127.0.0.1:${server.address().port}`, calls, close: () => new Promise((r) => server.close(r)) }
}

/** 构造 im.message.receive_v1 事件体（与 SDK 交给 handler 的 data 同形）。 */
export function feishuEvent ({ messageId, chatType = 'p2p', chatId = 'oc_chat', openId = 'ou_owner', text, mentionBot = false, botOpenId = 'ou_bot' }) {
  const mentions = mentionBot ? [{ key: '@_user_1', id: { open_id: botOpenId }, name: 'DSH' }] : []
  return {
    sender: { sender_id: { open_id: openId }, sender_type: 'user' },
    message: { message_id: messageId, chat_id: chatId, chat_type: chatType, message_type: 'text', content: JSON.stringify({ text: (mentionBot ? '@_user_1 ' : '') + text }), mentions },
  }
}
