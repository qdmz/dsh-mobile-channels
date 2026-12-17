import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Gateway } from '../src/core/gateway.js'
import { Store } from '../src/core/store.js'
import { KINDS } from '../src/adapters/index.js'
import { HttpDshBackend } from '../src/backends/http.js'
import { startMockDsh } from './helpers/mock-dsh.js'
import { startMockFeishu, feishuEvent } from './helpers/mock-feishu.js'
import { waitFor } from './helpers/wait.js'

async function setup ({ access } = {}) {
  const dsh = await startMockDsh()
  const fs = await startMockFeishu()
  let push = null
  const transport = { started: false, async start (onEvent) { this.started = true; push = onEvent }, async stop () { this.started = false } }
  const gw = new Gateway({ store: new Store(), backend: new HttpDshBackend({ baseUrl: dsh.url, token: dsh.token }), kinds: KINDS })
  const id = gw.createChannel({ kind: 'feishu', id: 'fs1', config: { apiBase: fs.apiBase, transport }, secrets: { appId: 'cli_test', appSecret: 'sec_test' }, access: access || { mode: 'pairing', groupMode: 'mention', ownerIds: ['ou_owner'], allow: [] } })
  await gw.startChannel(id)
  const replies = () => fs.calls.filter((c) => c.path.endsWith('/reply')).map((c) => ({ path: c.path, text: JSON.parse(c.body.content).zh_cn.content[0][0].text }))
  return { dsh, fs, gw, id, emit: (e) => push(e), replies, transport, close: async () => { await gw.stopAll(); await dsh.close(); await fs.close() } }
}

test('飞书：主人私聊 → DSH 会话 → 回复走 /reply（post md）', async () => {
  const t = await setup()
  try {
    assert.equal(t.gw.adapters.get('fs1').status().state, 'online')
    assert.equal(t.gw.adapters.get('fs1').botOpenId, 'ou_bot')
    t.emit(feishuEvent({ messageId: 'om_1', text: '你好 DSH' }))
    await waitFor(() => t.replies().length === 1)
    assert.deepEqual(t.replies()[0], { path: '/open-apis/im/v1/messages/om_1/reply', text: 'DSH: 你好 DSH' })
    assert.equal(t.dsh.prompts.length, 1)
    assert.equal(t.dsh.prompts[0].text, '你好 DSH')
    // 会话映射落库；第二条复用同一会话
    t.emit(feishuEvent({ messageId: 'om_2', text: '第二条' }))
    await waitFor(() => t.replies().length === 2)
    assert.equal(t.dsh.prompts[1].sessionId, t.dsh.prompts[0].sessionId)
    assert.equal(Object.keys(t.gw.store.state.sessions)[0], 'fs1:p2p:ou_owner')
  } finally { await t.close() }
})

test('飞书：重推的同一 message_id 只处理一次', async () => {
  const t = await setup()
  try {
    const e = feishuEvent({ messageId: 'om_dup', text: 'x' })
    t.emit(e); t.emit(e); t.emit(e)
    await waitFor(() => t.replies().length >= 1)
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(t.dsh.prompts.length, 1)
    assert.ok(t.gw.log.since(0).some((r) => r.event === 'dup-dropped'))
  } finally { await t.close() }
})

test('飞书：群聊不 @ 不理；@ 机器人且发言人在名单内才进 DSH，并剥掉 @', async () => {
  const t = await setup()
  try {
    t.emit(feishuEvent({ messageId: 'om_g1', chatType: 'group', chatId: 'oc_g', text: '大家好' }))
    t.emit(feishuEvent({ messageId: 'om_g2', chatType: 'group', chatId: 'oc_g', openId: 'ou_stranger', text: '帮我', mentionBot: true }))
    t.emit(feishuEvent({ messageId: 'om_g3', chatType: 'group', chatId: 'oc_g', text: '总结一下', mentionBot: true }))
    await waitFor(() => t.replies().length === 1)
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(t.replies().length, 1)
    assert.equal(t.dsh.prompts[0].text, '总结一下')
    assert.ok(t.gw.store.sessionFor('fs1:group:oc_g'))
  } finally { await t.close() }
})

test('飞书：陌生人被拦并收到提示；发配对码后加入名单并可对话', async () => {
  const t = await setup()
  try {
    t.emit(feishuEvent({ messageId: 'om_s1', openId: 'ou_new', text: '在吗' }))
    await waitFor(() => t.replies().length === 1)
    assert.match(t.replies()[0].text, /配对码/)
    assert.equal(t.dsh.prompts.length, 0)
    const { code } = t.gw.issuePairCode('fs1')
    t.emit(feishuEvent({ messageId: 'om_s2', openId: 'ou_new', text: code }))
    await waitFor(() => t.replies().length === 2)
    assert.match(t.replies()[1].text, /配对成功/)
    assert.ok(t.gw.store.channel('fs1').access.allow.includes('ou_new'))
    assert.equal(t.gw.store.channel('fs1').pair, null) // 码用一次即废
    t.emit(feishuEvent({ messageId: 'om_s3', openId: 'ou_new', text: '现在呢' }))
    await waitFor(() => t.replies().length === 3)
    assert.equal(t.replies()[2].text, 'DSH: 现在呢')
  } finally { await t.close() }
})

test('飞书：/new 解绑会话，下一条开新会话；凭据错误进入 error 不崩', async () => {
  const t = await setup()
  try {
    t.emit(feishuEvent({ messageId: 'om_n1', text: 'a' }))
    await waitFor(() => t.dsh.prompts.length === 1)
    t.emit(feishuEvent({ messageId: 'om_n2', text: '/new' }))
    await waitFor(() => t.replies().length === 2)
    t.emit(feishuEvent({ messageId: 'om_n3', text: 'b' }))
    await waitFor(() => t.dsh.prompts.length === 2)
    assert.notEqual(t.dsh.prompts[0].sessionId, t.dsh.prompts[1].sessionId)
  } finally { await t.close() }

  const gw = new Gateway({ store: new Store(), backend: {}, kinds: KINDS })
  const fs = await startMockFeishu()
  gw.createChannel({ kind: 'feishu', id: 'bad', config: { apiBase: fs.apiBase, transport: { async start () {} } }, secrets: { appId: 'cli_test', appSecret: 'wrong' } })
  await assert.rejects(gw.startChannel('bad'), /飞书鉴权失败 code=10014/)
  await gw.stopAll(); await fs.close()
})

test('飞书：主动推送 send() 走 receive_id_type=chat_id', async () => {
  const t = await setup()
  try {
    await t.gw.push('fs1', { chatId: 'oc_x' }, '定时提醒')
    const c = t.fs.calls.find((x) => x.path === '/open-apis/im/v1/messages')
    assert.equal(c.query.receive_id_type, 'chat_id')
    assert.equal(c.body.receive_id, 'oc_x')
  } finally { await t.close() }
})
