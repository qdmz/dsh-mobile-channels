import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Gateway } from '../src/core/gateway.js'
import { Store } from '../src/core/store.js'
import { KINDS } from '../src/adapters/index.js'
import { dtMarkdown, mdTitle } from '../src/adapters/dingtalk.js'
import { fakeBackend } from './helpers/fake-backend.js'
import { startMockDingtalk, dtMsg } from './helpers/mock-dingtalk.js'
import { waitFor } from './helpers/wait.js'

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24, 3)])

async function setup ({ script, access, secrets, files, config = {} } = {}) {
  const dt = await startMockDingtalk({ files })
  const be = fakeBackend(script)
  const gw = new Gateway({ store: new Store(), backend: be, kinds: KINDS })
  gw.createChannel({ kind: 'dingtalk', id: 'dt1', config: { apiBase: dt.apiBase, oapiBase: dt.oapiBase, backoffMinMs: 30, ...config }, secrets: secrets || { appKey: 'dingappkey', appSecret: 'dingsecret' }, access: access || { mode: 'pairing', groupMode: 'mention', ownerIds: ['manager01'], allow: [] } })
  const webhooks = () => dt.calls.filter((c) => c.path === '/robot/sendBySession')
  const sends = (kind) => dt.calls.filter((c) => c.path === (kind === 'group' ? '/v1.0/robot/groupMessages/send' : '/v1.0/robot/oToMessages/batchSend'))
  return { dt, be, gw, webhooks, sends, msg: (o) => dtMsg({ base: dt.base, ...o }), close: async () => { await gw.stopAll(); await dt.close() } }
}

test('钉钉：Stream 注册（一次性 ticket）→ 上线；ping 原样回 opaque；EVENT 回 SUCCESS；机器人回调回 {response:null}', async () => {
  const t = await setup()
  try {
    await t.gw.startChannel('dt1')
    const a = t.gw.adapters.get('dt1')
    assert.equal(a.status().state, 'online')
    const reg = t.dt.calls.find((c) => c.path === '/v1.0/gateway/connections/open').body
    assert.equal(reg.clientId, 'dingappkey')
    assert.deepEqual(reg.subscriptions, [{ type: 'CALLBACK', topic: '/v1.0/im/bot/messages/get' }, { type: 'EVENT', topic: '*' }])
    const conn = t.dt.conns[0]
    conn.send({ specVersion: '1.0', type: 'SYSTEM', headers: { topic: 'ping', messageId: 'p1', contentType: 'application/json' }, data: '{"opaque":"abc-123"}' })
    conn.send({ specVersion: '1.0', type: 'EVENT', headers: { topic: '*', messageId: 'e1', contentType: 'application/json', eventType: 'user_add_org' }, data: '{}' })
    await waitFor(() => conn.received.length >= 2)
    const ping = conn.received.find((f) => f.headers.messageId === 'p1')
    assert.equal(ping.code, 200)
    assert.deepEqual(JSON.parse(ping.data), { opaque: 'abc-123' })
    assert.deepEqual(JSON.parse(conn.received.find((f) => f.headers.messageId === 'e1').data).status, 'SUCCESS')
    const mid = t.dt.robotMessage(conn, t.msg({ text: 'hi' }))
    await waitFor(() => conn.received.some((f) => f.headers.messageId === mid))
    const ack = conn.received.find((f) => f.headers.messageId === mid)
    assert.deepEqual({ code: ack.code, ct: ack.headers.contentType, data: ack.data }, { code: 200, ct: 'application/json', data: '{"response":null}' })
  } finally { await t.close() }
})

test('钉钉：主人单聊 → DSH → sessionWebhook Markdown 回复；会话复用；日志无凭据', async () => {
  const t = await setup({ script: { reply: ({ input }) => `**收到**：${input.text}\n第二行` } })
  try {
    await t.gw.startChannel('dt1')
    t.dt.robotMessage(t.dt.conns[0], t.msg({ text: ' 你好 DSH' }))
    await waitFor(() => t.webhooks().length === 1)
    const w = t.webhooks()[0].body
    assert.equal(w.msgtype, 'markdown')
    assert.equal(w.markdown.text, '**收到**：你好 DSH  \n第二行')
    assert.equal(w.markdown.title, '收到：你好 DSH')
    assert.equal(t.be.prompts[0].text, '你好 DSH')
    t.dt.robotMessage(t.dt.conns[0], t.msg({ text: '第二条' }))
    await waitFor(() => t.webhooks().length === 2)
    assert.equal(t.be.prompts[1].sessionId, t.be.prompts[0].sessionId)
    assert.ok(t.gw.store.sessionFor('dt1:p2p:manager01'))
    const logs = JSON.stringify(t.gw.log.rows)
    assert.ok(!logs.includes('dingsecret') && !logs.includes('at-1'))
  } finally { await t.close() }
})

test('钉钉：群里 @机器人 才回调；名单外成员静默；sessionWebhook 过期 → 走 groupMessages/send；单聊过期 → batchSend', async () => {
  const t = await setup()
  try {
    await t.gw.startChannel('dt1')
    const c = t.dt.conns[0]
    t.dt.robotMessage(c, t.msg({ group: true, staffId: 'stranger', text: '帮我' }))
    t.dt.robotMessage(c, t.msg({ group: true, text: '没@我', atMe: false }))
    t.dt.robotMessage(c, t.msg({ group: true, text: '@DSH 总结一下' }))
    await waitFor(() => t.webhooks().length === 1)
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(t.be.prompts.length, 1)
    assert.equal(t.be.prompts[0].text, '总结一下')
    assert.ok(t.gw.store.sessionFor('dt1:group:cidGroup=='))

    t.dt.robotMessage(c, t.msg({ group: true, text: '过期了', expiresAt: Date.now() - 1000 }))
    await waitFor(() => t.sends('group').length === 1)
    const g = t.sends('group')[0].body
    assert.equal(g.robotCode, 'dingappkey')
    assert.equal(g.openConversationId, 'cidGroup==')
    assert.equal(g.msgKey, 'sampleMarkdown')
    assert.equal(JSON.parse(g.msgParam).text, 'DSH: 过期了')
    assert.match(t.sends('group')[0].token, /^at-/)

    t.dt.robotMessage(c, t.msg({ text: '单聊过期', webhook: `${t.dt.base}/robot/sendBySession?session=expired-session` }))
    await waitFor(() => t.sends('p2p').length === 1)
    assert.deepEqual(t.sends('p2p')[0].body.userIds, ['manager01'])
    assert.ok(t.gw.log.rows.some((r) => r.event === 'webhook-failed-fallback-openapi'))
  } finally { await t.close() }
})

test('钉钉：陌生人被拦并提示；发配对码加入名单', async () => {
  const t = await setup()
  try {
    await t.gw.startChannel('dt1')
    t.dt.robotMessage(t.dt.conns[0], t.msg({ staffId: 'newbie', text: '在吗' }))
    await waitFor(() => t.webhooks().length === 1)
    assert.match(t.webhooks()[0].body.markdown.text, /配对码/)
    const { code } = t.gw.issuePairCode('dt1')
    t.dt.robotMessage(t.dt.conns[0], t.msg({ staffId: 'newbie', text: code }))
    await waitFor(() => t.webhooks().length === 2)
    assert.match(t.webhooks()[1].body.markdown.text, /配对成功/)
    assert.ok(t.gw.store.channel('dt1').access.allow.includes('newbie'))
    assert.equal(t.be.prompts.length, 0)
  } finally { await t.close() }
})

test('钉钉媒体：图片/富文本/文件经 messageFiles/download 进 DSH；回复里的图片/文件上传 media_id 后用 sampleImageMsg / sampleFile 发回', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dtm-'))
  writeFileSync(join(dir, 'chart.png'), PNG)
  writeFileSync(join(dir, 'report.pdf'), Buffer.from('%PDF-1.4 x'))
  const t = await setup({
    files: { dlPic: Buffer.from('PICBYTES'), dlRich: Buffer.from('RICHPIC'), dlFile: Buffer.from('a,b\n1,2') },
    script: { reply: ({ attachments }) => ({ text: `收到 ${attachments.length} 个附件`, files: attachments.length === 1 && attachments[0].kind === 'image' ? [{ path: join(dir, 'chart.png'), trusted: true }, { path: join(dir, 'report.pdf'), trusted: true }] : [] }) },
  })
  try {
    await t.gw.startChannel('dt1')
    const c = t.dt.conns[0]
    t.dt.robotMessage(c, t.msg({ msgtype: 'picture', content: { downloadCode: 'dlPic' } }))
    await waitFor(() => t.sends('p2p').length === 2)
    assert.equal(t.be.prompts[0].attachments[0].kind, 'image')
    assert.equal(t.be.prompts[0].attachments[0].data.toString(), 'PICBYTES')
    const dl = t.dt.calls.find((x) => x.path === '/v1.0/robot/messageFiles/download')
    assert.deepEqual(dl.body, { downloadCode: 'dlPic', robotCode: 'dingappkey' })
    const ups = t.dt.calls.filter((x) => x.path === '/media/upload')
    assert.deepEqual(ups.map((u) => u.query.type), ['image', 'file'])
    assert.match(ups[0].contentType, /multipart\/form-data/)
    assert.ok(ups[0].raw.includes(PNG))
    assert.ok(ups[0].raw.toString().includes('name="media"'))
    const [img, file] = t.sends('p2p').map((s) => s.body)
    assert.equal(img.msgKey, 'sampleImageMsg')
    assert.match(JSON.parse(img.msgParam).photoURL, /^@media-image-/)
    assert.equal(file.msgKey, 'sampleFile')
    assert.deepEqual({ ...JSON.parse(file.msgParam), mediaId: 'x' }, { mediaId: 'x', fileName: 'report.pdf', fileType: 'pdf' })

    t.dt.robotMessage(c, t.msg({ msgtype: 'richText', content: { richText: [{ text: '看这张' }, { type: 'picture', downloadCode: 'dlRich' }] } }))
    t.dt.robotMessage(c, t.msg({ msgtype: 'file', content: { downloadCode: 'dlFile', fileName: 'data.csv' } }))
    t.dt.robotMessage(c, t.msg({ msgtype: 'audio', content: { downloadCode: 'x', recognition: '语音转的文字' } }))
    await waitFor(() => t.be.prompts.flatMap((p) => p.attachments).length === 3 && t.be.prompts.some((p) => /语音转的文字/.test(p.text)))
    const atts = t.be.prompts.flatMap((p) => p.attachments)
    assert.equal(atts.find((a) => a.name === 'data.csv').data.toString(), 'a,b\n1,2')
    assert.ok(atts.some((a) => a.data.toString() === 'RICHPIC'))
    assert.ok(t.be.prompts.some((p) => p.text.includes('看这张')))
  } finally { await t.close() }
})

test('钉钉审批：单聊 ActionCard 两个按钮（dtmd 发「同意 编号」）→ 回复后通过；群里提示 @机器人，主人「同意」通过、成员不行', async () => {
  let outcome = null
  const t = await setup({
    access: { mode: 'pairing', groupMode: 'mention', ownerIds: ['manager01'], allow: ['dev02'] },
    script: {
      reply: async ({ sessionId, be, input }) => {
        if (!/部署/.test(input.text)) return `DSH: ${input.text}`
        outcome = await be.onApproval(sessionId, { toolName: 'bash', reason: 'rm -rf build' })
        return `部署结束（${outcome}）`
      },
    },
  })
  try {
    await t.gw.startChannel('dt1')
    const c = t.dt.conns[0]
    t.dt.robotMessage(c, t.msg({ text: '部署' }))
    await waitFor(() => t.webhooks().some((w) => w.body.msgtype === 'actionCard'))
    const card = t.webhooks().find((w) => w.body.msgtype === 'actionCard').body.actionCard
    assert.match(card.text, /DSH 请求审批/)
    assert.match(card.text, /rm -rf build/)
    const id = /编号 ([0-9a-f]{4})/.exec(card.text)[1]
    assert.equal(card.btns[0].actionURL, `dtmd://dingtalkclient/sendMessage?content=${encodeURIComponent(`同意 ${id}`)}`)
    assert.equal(card.btns[1].actionURL, `dtmd://dingtalkclient/sendMessage?content=${encodeURIComponent(`拒绝 ${id}`)}`)
    t.dt.robotMessage(c, t.msg({ text: `同意 ${id}` })) // 用户点了按钮 = 发出这句话
    await waitFor(() => outcome === 'allowed-once')
    await waitFor(() => t.webhooks().some((w) => w.body.markdown?.text === '部署结束（allowed-once）'))

    outcome = null
    t.dt.robotMessage(c, t.msg({ group: true, text: '部署' }))
    await waitFor(() => t.webhooks().some((w) => /群里请 @机器人/.test(w.body.markdown?.text || '')))
    t.dt.robotMessage(c, t.msg({ group: true, staffId: 'dev02', text: '同意' }))
    await waitFor(() => t.webhooks().some((w) => w.body.markdown?.text === '只有主人可以审批。'))
    assert.equal(outcome, null)
    t.dt.robotMessage(c, t.msg({ group: true, text: '拒绝' }))
    await waitFor(() => outcome === 'rejected')
  } finally { await t.close() }
})

test('钉钉重连：服务端断开 → 重新注册拿新 ticket 再连；SYSTEM disconnect → 立即重连；每个 ticket 只用一次', async () => {
  const t = await setup()
  try {
    await t.gw.startChannel('dt1')
    const states = []
    t.gw.on('status', (id, s) => { if (id === 'dt1') states.push(s.state) })
    t.dt.conns[0].close()
    await waitFor(() => t.dt.conns.length === 2 && t.gw.adapters.get('dt1').status().state === 'online', 5000)
    assert.ok(states.includes('reconnecting'))
    t.dt.conns[1].send({ specVersion: '1.0', type: 'SYSTEM', headers: { topic: 'disconnect', messageId: 'd1', contentType: 'application/json' }, data: '{"reason":"connection is expired"}' })
    await waitFor(() => t.dt.conns.length === 3 && t.gw.adapters.get('dt1').status().state === 'online', 5000)
    assert.equal(new Set(t.dt.usedTickets).size, t.dt.usedTickets.length)
    assert.equal(t.dt.calls.filter((c) => c.path === '/v1.0/gateway/connections/open').length, 3)
    // 新连接上照常收消息
    t.dt.robotMessage(t.dt.conns[2], t.msg({ text: '还在吗' }))
    await waitFor(() => t.webhooks().length === 1)
    // stop 后不再重连
    await t.gw.stopChannel('dt1')
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(t.dt.conns.length, 3)
  } finally { await t.close() }
})

test('钉钉：凭据错 → 启动报「钉钉鉴权失败」且不含密钥；未填 → needs_login；主动推送 userId/chatId；无效 userId 报错', async () => {
  const t = await setup({ secrets: { appKey: 'dingappkey', appSecret: 'wrong-secret-zz' } })
  try {
    await assert.rejects(t.gw.startChannel('dt1'), (e) => /钉钉鉴权失败/.test(e.message) && !e.message.includes('wrong-secret-zz'))
    assert.ok(!JSON.stringify(t.gw.log.rows).includes('wrong-secret-zz'))
    t.gw.createChannel({ kind: 'dingtalk', id: 'empty', config: { apiBase: t.dt.apiBase } })
    await t.gw.startChannel('empty')
    assert.equal(t.gw.adapters.get('empty').status().state, 'needs_login')

    t.gw.createChannel({ kind: 'dingtalk', id: 'ok', config: { apiBase: t.dt.apiBase, oapiBase: t.dt.oapiBase, robotCode: 'robotX' }, secrets: { appKey: 'dingappkey', appSecret: 'dingsecret' } })
    await t.gw.startChannel('ok')
    await t.gw.push('ok', { userId: 'manager01' }, '# 日报\n今天完成 3 项')
    await t.gw.push('ok', { chatId: 'cidGroup==' }, '群提醒')
    const p = t.sends('p2p').at(-1).body
    assert.equal(p.robotCode, 'robotX')
    assert.deepEqual(JSON.parse(p.msgParam), { title: '日报', text: '# 日报  \n今天完成 3 项' })
    assert.equal(t.sends('group').at(-1).body.openConversationId, 'cidGroup==')
    await assert.rejects(t.gw.push('ok', { userId: 'nobody' }, 'x'), /userId 无效/)
    await assert.rejects(t.gw.push('ok', {}, 'x'), (e) => e.code === 'no-target')
  } finally { await t.close() }
})

test('钉钉 Markdown 适配', () => {
  assert.equal(dtMarkdown('a\nb\n\nc'), 'a  \nb  \n\nc  '.trim())
  assert.equal(dtMarkdown('```js\nx = 1\n```'), '    x = 1')
  assert.equal(mdTitle('## **标题** 很长很长很长很长很长很长很长很长很长'), '标题 很长很长很长很长很长很长很长很长很'.slice(0, 20))
  assert.equal(mdTitle(''), 'DSH')
})
