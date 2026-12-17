// 微信 ClawBot（iLink）适配器：对着按协议文档写的模拟服务器（test/helpers/mock-ilink.js）测试。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Gateway } from '../src/core/gateway.js'
import { Store } from '../src/core/store.js'
import { KINDS } from '../src/adapters/index.js'
import { createAdminHandler } from '../src/admin/api.js'
import { clientVersion } from '../src/adapters/wechat-ilink.js'
import { startMockIlink, ilinkMsg } from './helpers/mock-ilink.js'
import { fakeBackend } from './helpers/fake-backend.js'
import { waitFor } from './helpers/wait.js'

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 7)])

async function setup ({ reply, secrets = { botToken: 'bot-tok-1', botId: 'b1@im.bot', ownerUserId: 'wx_owner@im.wechat' }, config = {}, options = {} } = {}) {
  const wx = await startMockIlink()
  const be = fakeBackend({ reply })
  const store = new Store(mkdtempSync(join(tmpdir(), 'wx-')))
  const gw = new Gateway({ store, backend: be, kinds: KINDS, options })
  gw.createChannel({
    kind: 'wechat', id: 'wx1',
    config: { apiBase: wx.base, cdnBase: wx.cdnBase, backoffMinMs: 20, backoffMaxMs: 80, pauseMs: 150, longPollMs: 1000, qrPollTimeoutMs: 400, qrIdleMs: 10, redirectScheme: 'http', ...config },
    secrets: secrets ? { ...secrets, baseUrl: wx.base } : {},
    access: { mode: 'pairing', ownerIds: ['wx_owner@im.wechat'] },
  })
  const admin = createAdminHandler({ gateway: gw, mode: 'embedded', version: 't' })
  const server = http.createServer(async (req, res) => { if (!(await admin(req, res))) { res.writeHead(404); res.end() } })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const api = async (method, path, body) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/dsh-channels${path}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    return { status: r.status, json: await r.json() }
  }
  return {
    wx, be, store, gw, api,
    close: async () => { await gw.stopAll(); await wx.close(); await new Promise((r) => server.close(r)) },
  }
}

test('ClawBot 扫码：二维码经管理 API 给 App；已扫码 → 需要 PIN → 输错重输 → 确认；凭据落库、扫码人成主人、通道自动上线', async () => {
  const t = await setup({ secrets: null })
  try {
    await t.gw.startChannel('wx1')
    assert.equal(t.gw.channelSummary('wx1').status.state, 'needs_login')
    t.wx.qrScript.push({ status: 'scaned' }, { status: 'need_verifycode' })
    const start = await t.api('POST', '/v1/channels/wx1/login')
    assert.equal(start.status, 200)
    assert.equal(start.json.login.state, 'waiting')
    assert.equal(start.json.login.qrContent, 'https://liteapp.weixin.qq.com/q/mock-1', 'App 用 qrContent 本地画二维码')
    const qrReq = t.wx.calls.find((c) => c.path === '/ilink/bot/get_bot_qrcode')
    assert.equal(qrReq.query.bot_type, '3')
    assert.deepEqual(qrReq.body, { local_token_list: [] }, '本人绑定：请求体只有 local_token_list')
    assert.equal(qrReq.headers.authorization, undefined)

    await waitFor(async () => (await t.api('GET', '/v1/channels/wx1/login')).json.login.state === 'needs_pin')
    // 第一次输错：服务端仍回 need_verifycode
    assert.equal((await t.api('POST', '/v1/channels/wx1/login/pin', { pin: '1111' })).json.login.state, 'pin_submitted')
    t.wx.qrScript.push((call) => call.query.verify_code === '1111' && { status: 'need_verifycode' })
    await waitFor(async () => /数字不对/.test((await t.api('GET', '/v1/channels/wx1/login')).json.login.hint || ''))
    assert.equal((await t.api('POST', '/v1/channels/wx1/login/pin', { pin: 'abc' })).json.error.code, 'bad-pin')
    // 第二次对了：scaned（之后不再带 verify_code）→ confirmed
    await t.api('POST', '/v1/channels/wx1/login/pin', { pin: '2468' })
    t.wx.qrScript.push(
      (call) => call.query.verify_code === '2468' && { status: 'scaned' },
      (call) => call.query.verify_code === undefined && { status: 'confirmed', bot_token: 'bot-tok-1', ilink_bot_id: 'b9@im.bot', baseurl: t.wx.base, ilink_user_id: 'wx_new_owner@im.wechat' },
    )
    await waitFor(async () => (await t.api('GET', '/v1/channels/wx1/login')).json.login.state === 'confirmed' || t.gw.adapters.get('wx1')?.status().state === 'online')
    await waitFor(() => t.gw.adapters.get('wx1')?.status().state === 'online', 3000)
    const sec = t.store.secretOf('wx1')
    assert.equal(sec.botToken, 'bot-tok-1')
    assert.equal(sec.botId, 'b9@im.bot')
    assert.ok(t.store.channel('wx1').access.ownerIds.includes('wx_new_owner@im.wechat'), '扫码人即主人')
    assert.equal(t.store.channel('wx1').enabled, true)
    assert.ok(t.wx.calls.some((c) => c.path === '/ilink/bot/msg/notifystart'))
  } finally { await t.close() }
})

test('ClawBot 扫码：过期自动换码（最多 3 次）后停止；binded_redirect；scaned_but_redirect 切主机', async () => {
  const t = await setup({ secrets: null })
  try {
    t.wx.qrScript.push({ status: 'expired' }, { status: 'verify_code_blocked' }, { status: 'expired' }, { status: 'expired' })
    await t.gw.login('wx1')
    await waitFor(() => t.gw.loginStatus('wx1').state === 'expired', 4000)
    assert.equal(t.wx.calls.filter((c) => c.path === '/ilink/bot/get_bot_qrcode').length, 4, '首码 + 换码 3 次')
    assert.match(t.gw.loginStatus('wx1').hint, /稍后重新开始/)

    t.wx.qrScript.push({ status: 'binded_redirect' })
    await t.gw.login('wx1')
    await waitFor(() => t.gw.loginStatus('wx1').state === 'already_bound')

    // scaned_but_redirect：后续轮询改到 redirect_host（这里指回同一个模拟服务器的另一个 host 写法）
    const host = new URL(t.wx.base).host.replace('127.0.0.1', 'localhost')
    t.wx.qrScript.push({ status: 'scaned_but_redirect', redirect_host: host }, (call) => call.headers.host === host && ({ status: 'confirmed', bot_token: 'bot-tok-1', ilink_bot_id: 'b2', baseurl: t.wx.base, ilink_user_id: 'u2' }))
    await t.gw.login('wx1')
    await waitFor(() => t.gw.loginStatus('wx1').state === 'confirmed' || t.gw.adapters.get('wx1')?.status().state === 'online', 4000)
    assert.equal(t.store.secretOf('wx1').botId, 'b2')
    // 已有 token 后重新扫码：local_token_list 带上旧 token
    t.gw.cancelLogin('wx1')
    await t.gw.login('wx1')
    const last = t.wx.calls.filter((c) => c.path === '/ilink/bot/get_bot_qrcode').at(-1)
    assert.deepEqual(last.body.local_token_list, ['bot-tok-1'])
    t.gw.cancelLogin('wx1')
  } finally { await t.close() }
})

test('ClawBot 收发文本：协议头 / base_info / context_token 回带 / 游标持久化 / 正在输入', async () => {
  const t = await setup()
  try {
    await t.gw.startChannel('wx1')
    t.wx.pushUpdate([ilinkMsg({ id: 101, text: '看看磁盘', contextToken: 'ctx-A' })], 'cursor-1')
    await waitFor(() => t.wx.sent().length >= 1)
    const msg = t.wx.sent()[0]
    assert.equal(msg.to_user_id, 'wx_owner@im.wechat')
    assert.equal(msg.context_token, 'ctx-A')
    assert.equal(msg.message_type, 2)
    assert.equal(msg.message_state, 2)
    assert.equal(msg.item_list.length, 1)
    assert.deepEqual(msg.item_list[0], { type: 1, text_item: { text: 'DSH: 看看磁盘' } })
    assert.equal(t.be.prompts[0].text, '看看磁盘')

    const send = t.wx.calls.find((c) => c.path === '/ilink/bot/sendmessage')
    assert.equal(send.headers.authorizationtype, 'ilink_bot_token')
    assert.equal(send.headers.authorization, 'Bearer bot-tok-1')
    assert.equal(send.headers['ilink-app-id'], 'bot')
    assert.equal(send.headers['ilink-app-clientversion'], String(clientVersion('2.4.10')))
    assert.match(Buffer.from(send.headers['x-wechat-uin'], 'base64').toString(), /^\d+$/, 'X-WECHAT-UIN = base64(十进制 uint32)')
    assert.match(send.body.base_info.channel_version, /^2\.4\.10\/dsh-mobile-channels-/, 'channel_version 以 openclaw-weixin 三段版本开头')

    // 游标：下一次 getupdates 带上 cursor-1，且已写进状态
    await waitFor(() => t.wx.calls.some((c) => c.path === '/ilink/bot/getupdates' && c.body.get_updates_buf === 'cursor-1'))
    assert.equal(t.store.channel('wx1').config.cursor, 'cursor-1')
    // 正在输入：getconfig → sendtyping 1 … 2
    const typing = t.wx.calls.filter((c) => c.path === '/ilink/bot/sendtyping').map((c) => c.body.status)
    assert.deepEqual(typing, [1, 2])
    // Bot 自己的消息、群消息不进 DSH
    t.wx.pushUpdate([{ ...ilinkMsg({ id: 102, text: 'echo' }), message_type: 2 }, { ...ilinkMsg({ id: 103, text: 'grp' }), group_id: 'g1' }])
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(t.be.prompts.length, 1)
    // 重复推送去重
    t.wx.pushUpdate([ilinkMsg({ id: 101, text: '看看磁盘' })])
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(t.be.prompts.length, 1)
  } finally { await t.close() }
})

test('ClawBot 24 小时窗口：窗口内可主动推送；过窗回复/推送报 window-expired（管理 API 409）；context_token 重启后仍在', async () => {
  const t = await setup({ config: { windowMs: 1500 } })
  try {
    // 从没收到过消息：推送直接拒绝
    await t.gw.startChannel('wx1')
    const r0 = await t.api('POST', '/v1/push', { channel: 'wx1', target: {}, text: 'hi' })
    assert.equal(r0.status, 409)
    assert.equal(r0.json.error.code, 'window-expired')

    t.wx.pushUpdate([ilinkMsg({ id: 201, text: 'ping', contextToken: 'ctx-W' })])
    await waitFor(() => t.wx.sent().length === 1)
    // 窗口内：主动推送默认发给主人，回带最近的 context_token
    assert.equal((await t.api('POST', '/v1/push', { channel: 'wx1', target: {}, text: '构建完成' })).status, 200)
    assert.equal(t.wx.sent()[1].context_token, 'ctx-W')
    assert.equal(t.wx.sent()[1].item_list[0].text_item.text, '构建完成')
    const st = (await t.api('GET', '/v1/channels/wx1')).json.channel.status
    assert.equal(st.window.open, true)
    // 重启（新实例）后 token 还在
    await t.gw.stopChannel('wx1', { keepEnabled: true })
    assert.equal(t.store.secretOf('wx1').ctxTokens['wx_owner@im.wechat'].token, 'ctx-W')
    await t.gw.startChannel('wx1')
    assert.equal((await t.api('POST', '/v1/push', { channel: 'wx1', target: {}, text: '重启后' })).status, 200)
    // 过窗
    await new Promise((r) => setTimeout(r, 1600))
    const r1 = await t.api('POST', '/v1/push', { channel: 'wx1', target: {}, text: 'late' })
    assert.equal(r1.status, 409)
    assert.equal((await t.api('GET', '/v1/channels/wx1')).json.channel.status.window.open, false)
  } finally { await t.close() }
})

test('ClawBot 媒体入：图片（hex 密钥）/ 文件（base64 原始密钥）从 CDN 下载并 AES-128-ECB 解密后交给 DSH', async () => {
  const t = await setup()
  try {
    await t.gw.startChannel('wx1')
    const img = t.wx.putMedia(PNG)
    const doc = Buffer.from('季度报表,100\n')
    const file = t.wx.putMedia(doc, { keyForm: 'raw-b64' })
    t.wx.pushUpdate([ilinkMsg({
      id: 301,
      items: [
        { type: 1, text_item: { text: '帮我看看这两个' } },
        { type: 2, image_item: { media: { encrypt_query_param: img.media.encrypt_query_param }, aeskey: img.keyHex } },
        { type: 4, file_item: { media: file.media, file_name: 'report.csv', len: String(doc.length) } },
        { type: 3, voice_item: { text: '语音转写内容' } },
      ],
    })])
    await waitFor(() => t.be.prompts.length === 1)
    const p = t.be.prompts[0]
    assert.equal(p.text, '帮我看看这两个语音转写内容')
    assert.equal(p.attachments.length, 2)
    assert.equal(p.attachments[0].kind, 'image')
    assert.ok(p.attachments[0].data.equals(PNG), '图片解密正确')
    assert.equal(p.attachments[1].name, 'report.csv')
    assert.ok(p.attachments[1].data.equals(doc), '文件解密正确')
  } finally { await t.close() }
})

test('ClawBot 媒体出：回复里的图片/文件经 getuploadurl → 加密上传 CDN → sendmessage 引用回推', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wxo-'))
  const pngPath = join(dir, 'chart.png')
  const pdfPath = join(dir, 'report.pdf')
  writeFileSync(pngPath, PNG)
  writeFileSync(pdfPath, Buffer.from('%PDF-1.4 fake'))
  const t = await setup({ reply: () => ({ text: '图表和报告如下', files: [{ path: pngPath, trusted: true }, { path: pdfPath, trusted: true }, { path: '/etc/passwd' }] }) })
  try {
    await t.gw.startChannel('wx1')
    t.wx.pushUpdate([ilinkMsg({ id: 401, text: '出图', contextToken: 'ctx-M' })])
    await waitFor(() => t.wx.sent().length >= 4)
    const [txt, imgMsg, fileMsg, note] = t.wx.sent()
    assert.equal(txt.item_list[0].text_item.text, '图表和报告如下')
    const ups = t.wx.calls.filter((c) => c.path === '/ilink/bot/getuploadurl').map((c) => c.body)
    assert.equal(ups[0].media_type, 1)
    assert.equal(ups[0].rawsize, PNG.length)
    assert.equal(ups[0].filesize, (Math.floor(PNG.length / 16) + 1) * 16, '密文大小 = PKCS#7 填充后')
    assert.equal(ups[0].no_need_thumb, true)
    assert.equal(ups[1].media_type, 3)
    assert.equal(t.wx.uploads[0].uploadParam, `up-${ups[0].filekey}`)
    assert.ok(t.wx.decryptUpload(t.wx.uploads[0], ups[0].aeskey).equals(PNG), 'CDN 收到的是可用 aeskey 解开的密文')
    // 图片引用：aes_key = base64(十六进制字符串)，mid_size = 密文大小
    const ii = imgMsg.item_list[0]
    assert.equal(ii.type, 2)
    assert.equal(Buffer.from(ii.image_item.media.aes_key, 'base64').toString(), ups[0].aeskey)
    assert.equal(ii.image_item.media.encrypt_query_param, `dl-1-${ups[0].filekey}`)
    assert.equal(ii.image_item.mid_size, ups[0].filesize)
    assert.equal(imgMsg.context_token, 'ctx-M')
    const fi = fileMsg.item_list[0]
    assert.equal(fi.type, 4)
    assert.equal(fi.file_item.file_name, 'report.pdf')
    assert.equal(fi.file_item.len, String(Buffer.from('%PDF-1.4 fake').length))
    // 不可信路径（不在会话 cwd / 临时目录）不回传，只给一句说明
    assert.match(note.item_list[0].text_item.text, /passwd.*不在允许回传的目录内/)
  } finally { await t.close() }
})

test('ClawBot 断线重连：HTTP 500 指数退避后恢复；-14 暂停后恢复；401 → needs_login', async () => {
  const t = await setup()
  try {
    t.wx.state.failUpdates = 2
    await t.gw.startChannel('wx1')
    await waitFor(() => t.gw.adapters.get('wx1').status().state === 'reconnecting')
    await waitFor(() => t.gw.adapters.get('wx1').status().state === 'online', 3000)
    t.wx.pushRaw({ ret: -14, errmsg: 'session paused' })
    await waitFor(() => t.gw.adapters.get('wx1').status().state === 'paused')
    await waitFor(() => t.gw.adapters.get('wx1').status().state === 'online', 3000)
    t.wx.pushUpdate([ilinkMsg({ id: 501, text: '恢复了吗' })])
    await waitFor(() => t.wx.sent().length === 1)
    t.wx.state.token = 'rotated' // 在别处重新扫码 → 旧 token 失效
    t.wx.pushUpdate([])
    await waitFor(() => t.gw.adapters.get('wx1').status().state === 'needs_login', 3000)
  } finally { await t.close() }
})

test('IM 内审批：微信里回复「同意」放行；App 处理；超时默认拒绝；无关消息照常进 DSH', async () => {
  const outcomes = []
  const t = await setup({
    options: { approvalTimeoutMs: 400 },
    reply: async ({ sessionId, input, be }) => {
      if (!/删除|重启|清理/.test(input.text)) return `DSH: ${input.text}`
      const o = await be.onApproval(sessionId, { toolName: 'bash', reason: `rm -rf build（${input.text}）` })
      outcomes.push(o)
      return `执行结果：${o}`
    },
  })
  try {
    await t.gw.startChannel('wx1')
    // 1) IM 里同意
    t.wx.pushUpdate([ilinkMsg({ id: 601, text: '删除构建目录' })])
    await waitFor(() => t.wx.sent().some((m) => /DSH 请求审批/.test(m.item_list[0].text_item?.text || '')))
    const prompt = t.wx.sent().find((m) => /DSH 请求审批/.test(m.item_list[0].text_item.text)).item_list[0].text_item.text
    assert.match(prompt, /bash/)
    assert.match(prompt, /回复「同意」或「拒绝」/)
    const pending = (await t.api('GET', '/v1/approvals')).json.approvals
    assert.equal(pending.length, 1)
    assert.equal(pending[0].channelId, 'wx1')
    t.wx.pushUpdate([ilinkMsg({ id: 602, text: '同意' })])
    await waitFor(() => outcomes.length === 1)
    assert.equal(outcomes[0], 'allowed-once')
    await waitFor(() => t.wx.sent().some((m) => m.item_list[0].text_item?.text === '执行结果：allowed-once'))
    assert.equal(t.be.prompts.length, 1, '「同意」被网关拦下，不进 DSH')

    // 2) App 拒绝
    t.wx.pushUpdate([ilinkMsg({ id: 603, text: '重启服务' })])
    await waitFor(async () => (await t.api('GET', '/v1/approvals')).json.approvals.length === 1)
    const id = (await t.api('GET', '/v1/approvals')).json.approvals[0].id
    const dec = await t.api('POST', `/v1/approvals/${id}`, { decision: 'reject' })
    assert.equal(dec.json.approval.outcome, 'rejected')
    assert.equal(dec.json.approval.decidedBy, 'app')
    await waitFor(() => outcomes.length === 2)
    assert.equal(outcomes[1], 'rejected')
    assert.equal((await t.api('POST', `/v1/approvals/${id}`, { decision: 'approve' })).status, 404, '已处理的不能再改')

    // 3) 超时默认拒绝
    t.wx.pushUpdate([ilinkMsg({ id: 604, text: '清理日志' })])
    await waitFor(() => outcomes.length === 3, 3000)
    assert.equal(outcomes[2], 'rejected')
    const recent = (await t.api('GET', '/v1/approvals')).json.recent
    assert.equal(recent[0].decidedBy, 'timeout')
  } finally { await t.close() }
})
