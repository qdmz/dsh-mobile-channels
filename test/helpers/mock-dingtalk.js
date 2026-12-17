// 模拟钉钉开放平台：accessToken、Stream 注册（返回本地 ws endpoint + 一次性 ticket）、Stream WebSocket、
// 机器人发消息（单聊 batchSend / 群聊 groupMessages）、sessionWebhook、文件下载、oapi 媒体上传。记录所有调用。
import http from 'node:http'
import { randomUUID } from 'node:crypto'
import { startWsServer } from './ws-server.js'

export async function startMockDingtalk ({ appKey = 'dingappkey', appSecret = 'dingsecret', files = {} } = {}) {
  const calls = []
  const conns = []
  const tickets = new Set()
  const usedTickets = []
  const ws = await startWsServer((conn) => {
    const ticket = new URL(conn.url, 'http://x').searchParams.get('ticket')
    usedTickets.push(ticket)
    if (!tickets.has(ticket)) { conn.close(); return }
    tickets.delete(ticket) // 一次性
    conns.push(conn)
  })
  let tokenSeq = 0
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const raw = Buffer.concat(chunks)
    const url = new URL(req.url, 'http://x')
    const ct = req.headers['content-type'] || ''
    const body = ct.includes('json') && raw.length ? JSON.parse(raw.toString()) : null
    const call = { method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body, token: req.headers['x-acs-dingtalk-access-token'] || null, contentType: ct, raw: ct.includes('multipart') ? raw : null }
    calls.push(call)
    const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
    const validToken = (t) => typeof t === 'string' && t.startsWith('at-')
    switch (url.pathname) {
      case '/v1.0/oauth2/accessToken':
        if (body?.appKey !== appKey || body?.appSecret !== appSecret) return json(400, { code: 'invalidClientIdOrSecret', message: '无效的clientId或者clientSecret', requestid: 'r1' })
        return json(200, { accessToken: `at-${++tokenSeq}`, expireIn: 7200 })
      case '/v1.0/gateway/connections/open': {
        if (body?.clientId !== appKey || body?.clientSecret !== appSecret) return json(401, { code: 'Unauthorized', message: 'clientId or clientSecret invalid' })
        const ticket = randomUUID()
        tickets.add(ticket)
        return json(200, { endpoint: `${ws.url}/connect`, ticket })
      }
      case '/v1.0/robot/messageFiles/download': {
        if (!validToken(call.token)) return json(401, { code: 'InvalidAuthentication', message: 'token invalid' })
        if (!files[body?.downloadCode]) return json(400, { code: 'invalidParameter', message: 'downloadCode invalid' })
        return json(200, { downloadUrl: `http://127.0.0.1:${server.address().port}/files/${encodeURIComponent(body.downloadCode)}` })
      }
      case '/v1.0/robot/oToMessages/batchSend':
        if (!validToken(call.token)) return json(401, { code: 'InvalidAuthentication', message: 'token invalid' })
        return json(200, { processQueryKey: `pq-${calls.length}`, invalidStaffIdList: (body.userIds || []).filter((u) => u === 'nobody'), flowControlledStaffIdList: [] })
      case '/v1.0/robot/groupMessages/send':
        if (!validToken(call.token)) return json(401, { code: 'InvalidAuthentication', message: 'token invalid' })
        return json(200, { processQueryKey: `pq-${calls.length}` })
      case '/robot/sendBySession':
        if (url.searchParams.get('session') === 'expired-session') return json(200, { errcode: 300001, errmsg: 'session 过期' })
        return json(200, { errcode: 0, errmsg: 'ok' })
      case '/media/upload':
        if (!validToken(url.searchParams.get('access_token'))) return json(200, { errcode: 40014, errmsg: '不合法的access_token' })
        return json(200, { errcode: 0, errmsg: 'ok', media_id: `@media-${url.searchParams.get('type')}-${calls.length}`, type: url.searchParams.get('type') })
      default: {
        const fm = /^\/files\/(.+)$/.exec(url.pathname)
        if (fm && files[decodeURIComponent(fm[1])]) { res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end(files[decodeURIComponent(fm[1])]); return }
        return json(404, { code: 'notFound', message: url.pathname })
      }
    }
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`

  /** 推一条机器人消息回调（CALLBACK /v1.0/im/bot/messages/get）。 */
  const robotMessage = (conn, d) => {
    const messageId = `mid-${randomUUID().slice(0, 8)}`
    conn.send({ specVersion: '1.0', type: 'CALLBACK', headers: { appId: 'app', contentType: 'application/json', messageId, time: String(Date.now()), topic: '/v1.0/im/bot/messages/get' }, data: JSON.stringify(d) })
    return messageId
  }
  return { base, apiBase: base, oapiBase: base, calls, conns, usedTickets, robotMessage, files, close: async () => { await ws.close(); await new Promise((r) => { server.closeAllConnections?.(); server.close(r) }) } }
}

let n = 0
/** 构造机器人消息 data（字段名按「接收消息」文档）。 */
export function dtMsg ({ group = false, staffId = 'manager01', text, msgtype = 'text', content, webhook, expiresAt, conversationId, atMe = true, base } = {}) {
  n++
  return {
    conversationId: conversationId || (group ? 'cidGroup==' : `cidP2p${staffId}==`),
    chatbotCorpId: 'dingcorp',
    chatbotUserId: '$:LWCP_v1:$bot',
    msgId: `msg${n}`,
    senderNick: `用户${staffId}`,
    isAdmin: false,
    senderStaffId: staffId,
    sessionWebhookExpiredTime: expiresAt ?? Date.now() + 3600_000,
    createAt: Date.now(),
    senderCorpId: 'dingcorp',
    conversationType: group ? '2' : '1',
    senderId: `$:LWCP_v1:$${staffId}`,
    ...(group ? { conversationTitle: '研发群', isInAtList: atMe } : {}),
    sessionWebhook: webhook === null ? undefined : (webhook || `${base}/robot/sendBySession?session=s${n}`),
    robotCode: 'dingappkey',
    msgtype,
    ...(text !== undefined ? { text: { content: text } } : {}),
    ...(content ? { content } : {}),
  }
}
