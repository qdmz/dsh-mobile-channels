import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCipheriv, randomBytes } from 'node:crypto'
import { Gateway } from '../src/core/gateway.js'
import { Store } from '../src/core/store.js'
import { KINDS } from '../src/adapters/index.js'
import { decryptMedia } from '../src/adapters/wecom.js'
import { HttpDshBackend } from '../src/backends/http.js'
import { startMockDsh } from './helpers/mock-dsh.js'
import { startWsServer } from './helpers/ws-server.js'
import { waitFor } from './helpers/wait.js'

/** 模拟企业微信长连接网关：验订阅凭据、应答 ping 与回复帧。 */
async function fakeWecom ({ botId = 'bot1', secret = 's3cret' } = {}) {
  const conns = []
  const ws = await startWsServer((conn) => {
    conns.push(conn)
    conn.onMessage = (f) => {
      if (f.cmd === 'aibot_subscribe') {
        const good = f.body?.bot_id === botId && f.body?.secret === secret
        conn.send({ headers: { req_id: f.headers.req_id }, errcode: good ? 0 : 40001, errmsg: good ? 'ok' : 'invalid secret' })
      } else if (['ping', 'aibot_respond_msg', 'aibot_send_msg', 'aibot_respond_welcome_msg'].includes(f.cmd)) {
        conn.send({ headers: { req_id: f.headers.req_id }, errcode: 0, errmsg: 'ok' })
      }
    }
  })
  const callback = (conn, { reqId, msgid, chattype = 'single', userid = 'zhangsan', chatid, text }) => conn.send({
    cmd: 'aibot_msg_callback', headers: { req_id: reqId },
    body: { msgid, aibotid: botId, chattype, ...(chatid ? { chatid } : {}), from: { userid }, msgtype: 'text', text: { content: text } },
  })
  return { ...ws, conns, callback }
}

async function setup ({ secret = 's3cret', access } = {}) {
  const dsh = await startMockDsh()
  const wc = await fakeWecom()
  const gw = new Gateway({ store: new Store(), backend: new HttpDshBackend({ baseUrl: dsh.url, token: dsh.token }), kinds: KINDS })
  gw.createChannel({ kind: 'wecom', id: 'wc1', config: { wsUrl: wc.url, streamThrottleMs: 0, heartbeatMs: 200 }, secrets: { botId: 'bot1', secret }, access: access || { mode: 'pairing', groupMode: 'mention', ownerIds: ['zhangsan'], allow: [] } })
  return { dsh, wc, gw, close: async () => { await gw.stopAll(); await wc.close(); await dsh.close() } }
}

const respondFrames = (conn, reqId) => conn.received.filter((f) => f.cmd === 'aibot_respond_msg' && f.headers.req_id === reqId)

test('企微：订阅成功 → 单聊消息 → 原生流式气泡（思考中→增量→finish）', async () => {
  const t = await setup()
  try {
    await t.gw.startChannel('wc1')
    assert.equal(t.gw.adapters.get('wc1').status().state, 'online')
    const conn = t.wc.conns[0]
    assert.deepEqual(conn.received[0].body, { bot_id: 'bot1', secret: 's3cret' })
    t.wc.callback(conn, { reqId: 'R1', msgid: 'm1', text: '查一下磁盘' })
    await waitFor(() => respondFrames(conn, 'R1').some((f) => f.body.stream.finish))
    const frames = respondFrames(conn, 'R1')
    const ids = new Set(frames.map((f) => f.body.stream.id))
    assert.equal(ids.size, 1, '同一条流式消息共用一个 stream.id')
    assert.equal(frames[0].body.stream.content, '思考中…')
    assert.equal(frames[0].body.stream.finish, false)
    const last = frames[frames.length - 1]
    assert.equal(last.body.stream.finish, true)
    assert.equal(last.body.stream.content, 'DSH: 查一下磁盘')
    assert.equal(t.dsh.prompts[0].text, '查一下磁盘')
    // 心跳在跑
    await waitFor(() => conn.received.some((f) => f.cmd === 'ping'), 1500)
  } finally { await t.close() }
})

test('企微：群聊 @机器人 去掉前缀；陌生人群消息静默；主动推送 aibot_send_msg', async () => {
  const t = await setup()
  try {
    await t.gw.startChannel('wc1')
    const conn = t.wc.conns[0]
    t.wc.callback(conn, { reqId: 'G0', msgid: 'g0', chattype: 'group', chatid: 'wrkGroup', userid: 'lisi', text: '@DSH 你好' })
    t.wc.callback(conn, { reqId: 'G1', msgid: 'g1', chattype: 'group', chatid: 'wrkGroup', text: '@DSH 汇总今天的提交' })
    await waitFor(() => respondFrames(conn, 'G1').some((f) => f.body.stream.finish))
    assert.equal(respondFrames(conn, 'G0').length, 0)
    assert.equal(t.dsh.prompts.length, 1)
    assert.equal(t.dsh.prompts[0].text, '汇总今天的提交')
    assert.ok(t.gw.store.sessionFor('wc1:group:wrkGroup'))

    await t.gw.push('wc1', { userId: 'zhangsan' }, '构建完成 ✅')
    const sent = conn.received.find((f) => f.cmd === 'aibot_send_msg')
    assert.deepEqual(sent.body, { chatid: 'zhangsan', chat_type: 1, msgtype: 'markdown', markdown: { content: '构建完成 ✅' } })
  } finally { await t.close() }
})

test('企微：陌生人私聊被拦（非流式提示）→ 配对码 → 通过', async () => {
  const t = await setup()
  try {
    await t.gw.startChannel('wc1')
    const conn = t.wc.conns[0]
    t.wc.callback(conn, { reqId: 'S1', msgid: 's1', userid: 'wangwu', text: 'hi' })
    await waitFor(() => respondFrames(conn, 'S1').length === 1)
    assert.match(respondFrames(conn, 'S1')[0].body.stream.content, /配对码/)
    const { code } = t.gw.issuePairCode('wc1')
    t.wc.callback(conn, { reqId: 'S2', msgid: 's2', userid: 'wangwu', text: code })
    await waitFor(() => respondFrames(conn, 'S2').length === 1)
    assert.match(respondFrames(conn, 'S2')[0].body.stream.content, /配对成功/)
    t.wc.callback(conn, { reqId: 'S3', msgid: 's3', userid: 'wangwu', text: '帮我看日志' })
    await waitFor(() => respondFrames(conn, 'S3').some((f) => f.body.stream.finish))
    assert.equal(t.dsh.prompts.at(-1).text, '帮我看日志')
  } finally { await t.close() }
})

test('企微：Secret 错误 → 订阅失败，状态 error；被新连接踢下线 → kicked 不重连', async () => {
  const bad = await setup({ secret: 'wrong' })
  try {
    await assert.rejects(bad.gw.startChannel('wc1'), /订阅失败：aibot_subscribe errcode=40001/)
    assert.equal(bad.gw.channelSummary('wc1').status.state, 'error')
  } finally { await bad.close() }

  const t = await setup()
  try {
    await t.gw.startChannel('wc1')
    const conn = t.wc.conns[0]
    conn.send({ cmd: 'aibot_event_callback', headers: { req_id: 'E1' }, body: { msgtype: 'event', event: { eventtype: 'disconnected_event' } } })
    await waitFor(() => t.gw.adapters.get('wc1').status().state === 'kicked')
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(t.wc.conns.length, 1, '被踢后不应自动重连（会和另一端互踢）')
  } finally { await t.close() }
})

test('企微：断线后指数退避自动重连', async () => {
  const t = await setup()
  try {
    await t.gw.startChannel('wc1')
    t.wc.conns[0].close()
    await waitFor(() => t.wc.conns.length === 2 && t.gw.adapters.get('wc1').status().state === 'online', 4000)
  } finally { await t.close() }
})

test('企微：媒体解密 AES-256-CBC（IV=key 前 16 字节，PKCS#7 块长 32）', () => {
  const key = randomBytes(32)
  const aeskey = key.toString('base64').replace(/=+$/, '')
  const plain = Buffer.from('图片字节 PNG…'.repeat(7))
  const padLen = 32 - (plain.length % 32)
  const padded = Buffer.concat([plain, Buffer.alloc(padLen, padLen)])
  const c = createCipheriv('aes-256-cbc', key, key.subarray(0, 16)); c.setAutoPadding(false)
  const enc = Buffer.concat([c.update(padded), c.final()])
  assert.deepEqual(decryptMedia(enc, aeskey), plain)
})
