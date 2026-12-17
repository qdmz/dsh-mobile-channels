import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Gateway } from '../src/core/gateway.js'
import { Store } from '../src/core/store.js'
import { KINDS } from '../src/adapters/index.js'
import { mdToTelegramHtml, escapeMarkdownV2 } from '../src/adapters/telegram.js'
import { createAdminHandler } from '../src/admin/api.js'
import { fakeBackend } from './helpers/fake-backend.js'
import { startMockTelegram, tgMessage, tgCallback, TG_TOKEN } from './helpers/mock-telegram.js'
import { startConnectProxy, startSocks5Proxy } from './helpers/mock-proxy.js'
import { waitFor } from './helpers/wait.js'

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24, 7)])
const OWNER = 111

async function setup ({ script, access, config = {}, store = new Store(), tg: tgOpts } = {}) {
  const tg = await startMockTelegram(tgOpts)
  const be = fakeBackend(script)
  const gw = new Gateway({ store, backend: be, kinds: KINDS })
  gw.createChannel({ kind: 'telegram', id: 'tg1', config: { apiBase: tg.apiBase, pollTimeoutSec: 1, backoffMinMs: 50, ...config }, secrets: { botToken: tg.token }, access: access || { mode: 'pairing', groupMode: 'mention', ownerIds: [String(OWNER)], allow: [] } })
  await gw.startChannel('tg1')
  const texts = () => tg.sent('sendMessage').map((c) => c.params.text)
  return { tg, be, gw, texts, close: async () => { await gw.stopAll(); await tg.close() } }
}

test('Telegram：主人私聊 → DSH → sendMessage（HTML、回复原消息）；offset 持久化；正在输入', async () => {
  const t = await setup({ script: { reply: ({ input }) => `**收到**：${input.text} <ok> & \`code\`` } })
  try {
    assert.equal(t.gw.adapters.get('tg1').status().state, 'online')
    assert.equal(t.gw.adapters.get('tg1').status().username, 'DshTestBot')
    const u = t.tg.push(tgMessage({ text: '你好 DSH' }))
    await waitFor(() => t.texts().length === 1)
    const c = t.tg.sent('sendMessage')[0].params
    assert.equal(c.parse_mode, 'HTML')
    assert.equal(c.text, '<b>收到</b>：你好 DSH &lt;ok&gt; &amp; <code>code</code>')
    assert.equal(c.chat_id, OWNER)
    assert.equal(c.reply_parameters.message_id, u.message.message_id)
    assert.equal(t.be.prompts[0].text, '你好 DSH')
    assert.ok(t.tg.sent('sendChatAction').length >= 1)
    await waitFor(() => t.gw.store.channel('tg1').config.offset === u.update_id + 1)
    // 第二条复用会话
    t.tg.push(tgMessage({ text: '第二条' }))
    await waitFor(() => t.texts().length === 2)
    assert.equal(t.be.prompts[1].sessionId, t.be.prompts[0].sessionId)
    assert.ok(t.gw.store.sessionFor(`tg1:p2p:${OWNER}`))
    // 日志里没有 token
    assert.ok(!JSON.stringify(t.gw.log.rows).includes(TG_TOKEN))
  } finally { await t.close() }
})

test('Telegram：长回复按 4096 上限分段', async () => {
  const t = await setup({ script: { reply: () => 'x'.repeat(8000) } })
  try {
    t.tg.push(tgMessage({ text: 'long' }))
    await waitFor(() => t.tg.sent('sendMessage').filter((c) => /^x+$/.test(c.params.text)).length === 3)
    assert.ok(t.tg.sent('sendMessage').every((c) => c.params.text.length <= 4096))
  } finally { await t.close() }
})

test('Telegram：sendText 在 HTML 被拒时退回纯文本', async () => {
  const t = await setup()
  try {
    const a = t.gw.adapters.get('tg1')
    // 让转换器原样输出，触发 mock 的 can't parse entities
    const mod = await import('../src/adapters/telegram.js')
    assert.equal(typeof mod.mdToTelegramHtml, 'function')
    const before = t.tg.sent('sendMessage').length
    a.parseMode = 'html'
    const call = a.call.bind(a)
    a.call = (method, params, o) => call(method, method === 'sendMessage' && params.parse_mode ? { ...params, text: params.text.replace('&lt;bad&gt;', '<bad>') } : params, o)
    await a.sendText({ chat_id: OWNER }, '<bad>')
    const sent = t.tg.sent('sendMessage').slice(before)
    assert.equal(sent.length, 2)
    assert.equal(sent[0].params.parse_mode, 'HTML')
    assert.equal(sent[1].params.parse_mode, undefined)
    assert.equal(sent[1].params.text, '<bad>')
    assert.ok(t.gw.log.rows.some((r) => r.event === 'telegram-html-fallback'))
  } finally { await t.close() }
})

test('Telegram：群聊不 @ 不理；@机器人 / 回复机器人 / /命令@机器人 才处理，并剥掉 @', async () => {
  const t = await setup()
  try {
    const g = { chatId: -100500, chatType: 'supergroup', title: '研发群' }
    t.tg.push(tgMessage({ ...g, text: '大家好' }))
    t.tg.push(tgMessage({ ...g, fromId: 222, text: '@DshTestBot 帮我', entities: [{ type: 'mention', offset: 0, length: 11 }] }))
    t.tg.push(tgMessage({ ...g, text: '@DshTestBot 总结一下', entities: [{ type: 'mention', offset: 0, length: 11 }] }))
    await waitFor(() => t.texts().length === 1)
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(t.be.prompts.length, 1)
    assert.equal(t.be.prompts[0].text, '总结一下')
    assert.ok(t.gw.store.sessionFor('tg1:group:-100500'))
    t.tg.push(tgMessage({ ...g, text: '继续', replyToBot: true }))
    await waitFor(() => t.be.prompts.length === 2)
    assert.equal(t.be.prompts[1].text, '继续')
    t.tg.push(tgMessage({ ...g, text: '/whoami@DshTestBot', entities: [{ type: 'bot_command', offset: 0, length: 18 }] }))
    await waitFor(() => t.texts().some((x) => /群 ID：-100500/.test(x)))
  } finally { await t.close() }
})

test('Telegram：陌生人被拦；t.me 深链 /start <配对码> 完成配对', async () => {
  const t = await setup()
  try {
    t.tg.push(tgMessage({ chatId: 333, fromId: 333, text: '/start' }))
    await waitFor(() => t.texts().length === 1)
    assert.match(t.texts()[0], /配对码/)
    const { code } = t.gw.issuePairCode('tg1')
    t.tg.push(tgMessage({ chatId: 333, fromId: 333, text: `/start ${code}` }))
    await waitFor(() => t.texts().length === 2)
    assert.match(t.texts()[1], /配对成功/)
    assert.ok(t.gw.store.channel('tg1').access.allow.includes('333'))
    t.tg.push(tgMessage({ chatId: 333, fromId: 333, text: '/start' }))
    await waitFor(() => t.texts().length === 3)
    assert.match(t.texts()[2], /\/new/)
    assert.equal(t.be.prompts.length, 0)
  } finally { await t.close() }
})

test('Telegram 媒体：照片（取最大尺寸）getFile 下载进 DSH；超 20 MB 文档给提示；回复里的图片/文件走 sendPhoto / sendDocument', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tgm-'))
  writeFileSync(join(dir, 'out.png'), PNG)
  writeFileSync(join(dir, 'report.pdf'), Buffer.from('%PDF-1.4 test'))
  const t = await setup({
    tg: { files: { big_id: { path: 'photos/file_1.jpg', data: Buffer.from('BIGPHOTO') }, doc_id: { path: 'documents/a.csv', data: Buffer.from('x,y') } } },
    script: { reply: ({ attachments }) => ({ text: `收到 ${attachments.length} 个附件`, files: [{ path: join(dir, 'out.png'), trusted: true }, { path: join(dir, 'report.pdf'), trusted: true }] }) },
  })
  try {
    t.tg.push(tgMessage({ caption: '看图', photo: [{ file_id: 'small_id', width: 90, height: 90, file_size: 10 }, { file_id: 'big_id', width: 1280, height: 1280, file_size: 8 }] }))
    await waitFor(() => t.tg.sent('sendDocument').length === 1)
    const p = t.be.prompts[0]
    assert.equal(p.text, '看图')
    assert.equal(p.attachments.length, 1)
    assert.equal(p.attachments[0].kind, 'image')
    assert.equal(p.attachments[0].data.toString(), 'BIGPHOTO')
    assert.ok(!t.tg.calls.some((c) => c.method === 'getFile' && c.params.file_id === 'small_id'))
    const photo = t.tg.sent('sendPhoto')[0]
    assert.match(photo.contentType, /multipart\/form-data/)
    assert.ok(photo.raw.includes(PNG))
    assert.ok(photo.raw.toString().includes('name="chat_id"'))
    const doc = t.tg.sent('sendDocument')[0]
    assert.ok(doc.raw.toString().includes('filename="report.pdf"'))

    t.tg.push(tgMessage({ document: { file_id: 'huge', file_name: 'dump.zip', file_size: 30 * 1048576 } }))
    t.tg.push(tgMessage({ document: { file_id: 'doc_id', file_name: 'a.csv', mime_type: 'text/csv', file_size: 3 } }))
    await waitFor(() => t.be.prompts.length >= 2 && t.be.prompts.flatMap((x) => x.attachments).some((a) => a.name === 'a.csv'))
    const all = t.be.prompts.slice(1)
    assert.ok(all.some((x) => /超过 Telegram 机器人 20 MB 下载上限/.test(x.text)))
    assert.equal(all.flatMap((x) => x.attachments).find((a) => a.name === 'a.csv').data.toString(), 'x,y')
  } finally { await t.close() }
})

test('Telegram 审批：内联键盘「同意/拒绝」→ callback_query → 审批通过，按钮收起；群里非主人点按钮被拒', async () => {
  let outcome = null
  const t = await setup({
    access: { mode: 'pairing', groupMode: 'mention', ownerIds: [String(OWNER)], allow: ['222'] },
    script: {
      reply: async ({ sessionId, be, input }) => {
        if (!/部署/.test(input.text)) return `DSH: ${input.text}`
        outcome = await be.onApproval(sessionId, { toolName: 'bash', reason: 'kubectl apply -f prod.yaml' })
        return `部署结束（${outcome}）`
      },
    },
  })
  try {
    t.tg.push(tgMessage({ text: '部署到生产' }))
    await waitFor(() => t.tg.sent('sendMessage').some((c) => c.params.reply_markup))
    const prompt = t.tg.sent('sendMessage').find((c) => c.params.reply_markup).params
    assert.match(prompt.text, /DSH 请求审批/)
    assert.match(prompt.text, /kubectl apply/)
    const [yes, no] = prompt.reply_markup.inline_keyboard[0]
    assert.match(yes.callback_data, /^dshap:approve:[0-9a-f]{4}$/)
    assert.match(no.callback_data, /^dshap:reject:/)
    assert.ok(Buffer.byteLength(yes.callback_data) <= 64)
    t.tg.push(tgCallback({ data: yes.callback_data }))
    await waitFor(() => outcome === 'allowed-once')
    await waitFor(() => t.texts().some((x) => x === '部署结束（allowed-once）'))
    assert.ok(t.tg.sent('answerCallbackQuery').length >= 1)
    await waitFor(() => t.tg.sent('editMessageReplyMarkup').length === 1)
    assert.deepEqual(t.tg.sent('editMessageReplyMarkup')[0].params.reply_markup, { inline_keyboard: [] })

    // 群聊：成员 222（在名单里但不是主人）点「同意」→ 只有主人可以审批；主人点「拒绝」→ rejected
    outcome = null
    const g = { chatId: -1009, chatType: 'group' }
    t.tg.push(tgMessage({ ...g, text: '@DshTestBot 部署', entities: [{ type: 'mention', offset: 0, length: 11 }] }))
    await waitFor(() => t.tg.sent('sendMessage').filter((c) => c.params.reply_markup).length === 2)
    const p2 = t.tg.sent('sendMessage').filter((c) => c.params.reply_markup)[1].params
    t.tg.push(tgCallback({ ...g, fromId: 222, data: p2.reply_markup.inline_keyboard[0][0].callback_data }))
    await waitFor(() => t.texts().includes('只有主人可以审批。'))
    assert.equal(outcome, null)
    t.tg.push(tgCallback({ ...g, fromId: OWNER, data: p2.reply_markup.inline_keyboard[0][1].callback_data }))
    await waitFor(() => outcome === 'rejected')
    // App 侧审批（不经按钮）也会收起按钮：这里以超时之外的方式不再重复；文字回复「同意」同样可用（网关通用逻辑已覆盖）
  } finally { await t.close() }
})

test('Telegram 代理：socks5h（域名交给代理解析）与 HTTP CONNECT（带账号密码）都能收发；代理密码只进凭据、不进 state / 接口 / 日志', async () => {
  const socks = await startSocks5Proxy({ username: 'su', password: 'sp' })
  const http1 = await startConnectProxy({ username: 'hu', password: 'h:p@ss' })
  const tg = await startMockTelegram()
  const home = mkdtempSync(join(tmpdir(), 'tgp-'))
  const store = new Store(home)
  const be = fakeBackend()
  const gw = new Gateway({ store, backend: be, kinds: KINDS })
  try {
    // socks5h：apiBase 用假域名，只有代理（测试里映射到本机）能解析
    gw.createChannel({ kind: 'telegram', id: 'ts', config: { apiBase: `http://telegram.test:${tg.port}`, pollTimeoutSec: 1, proxy: socks.url('socks5h') }, secrets: { botToken: tg.token }, access: { mode: 'open' } })
    await gw.startChannel('ts')
    tg.push(tgMessage({ text: '经 socks5h' }))
    await waitFor(() => tg.sent('sendMessage').length === 1)
    assert.ok(socks.tunnels.length >= 2)
    assert.ok(socks.tunnels.every((x) => x.host === 'telegram.test' && x.atyp === 3), '域名原样交给代理')
    assert.match(gw.adapters.get('ts').status().proxy, /^socks5h:\/\/\*\*\*@127\.0\.0\.1:\d+$/)
    await gw.stopChannel('ts')

    // HTTP CONNECT + Basic 认证（密码含 : 和 @，要 URL 编码）
    gw.createChannel({ kind: 'telegram', id: 'th', config: { apiBase: tg.apiBase, pollTimeoutSec: 1, proxy: http1.url }, secrets: { botToken: tg.token }, access: { mode: 'open' } })
    await gw.startChannel('th')
    tg.push(tgMessage({ text: '经 http 代理' }))
    await waitFor(() => tg.sent('sendMessage').length === 2)
    assert.ok(http1.tunnels.length >= 2)

    // 凭据隔离
    const stateTxt = readFileSync(join(home, 'state.json'), 'utf8')
    assert.ok(!stateTxt.includes('su:sp'), 'socks 密码不在 state.json')
    assert.ok(!stateTxt.includes('h%3Ap%40ss') && !stateTxt.includes('h:p@ss'), 'http 代理密码不在 state.json')
    assert.ok(!stateTxt.includes(tg.token), 'token 不在 state.json')
    assert.equal(store.channel('th').config.proxyHasAuth, true)
    assert.match(store.channel('th').config.proxy, /^http:\/\/\*\*\*@127\.0\.0\.1:/)
    assert.equal(store.secretOf('th').proxy, http1.url)
    const admin = createAdminHandler({ gateway: gw, mode: 'test', version: 'x' })
    const res = await callAdmin(admin, 'GET', '/api/dsh-channels/v1/channels/th')
    const body = JSON.stringify(res)
    assert.ok(!body.includes('h%3Ap%40ss') && !body.includes(tg.token))
    assert.deepEqual(res.hasSecrets.sort(), ['botToken', 'proxy'])
    assert.ok(!JSON.stringify(gw.log.rows).includes('h%3Ap%40ss'))
    assert.ok(!JSON.stringify(gw.log.rows).includes(tg.token))
    // 改成不带密码的代理 → 凭据里的旧代理清掉
    await callAdmin(admin, 'PATCH', '/api/dsh-channels/v1/channels/th', { config: { proxy: `http://127.0.0.1:${http1.port}` } })
    assert.equal(store.secretOf('th').proxy, null)
    assert.equal(store.channel('th').config.proxyHasAuth, false)
    // 不合法的代理 → 400 bad-proxy
    const bad = await callAdmin(admin, 'PATCH', '/api/dsh-channels/v1/channels/th', { config: { proxy: 'ftp://x:1' } })
    assert.equal(bad.error.code, 'bad-proxy')
    assert.equal(bad.__status, 400)
  } finally { await gw.stopAll(); await tg.close(); await socks.close(); await http1.close() }
})

test('Telegram：token 无效 → 启动报错（不含 token）；webhook 冲突自动 deleteWebhook；另一处轮询 409 → reconnecting 提示后恢复', async () => {
  const tg = await startMockTelegram({ webhookActive: true })
  const gw = new Gateway({ store: new Store(), backend: fakeBackend(), kinds: KINDS })
  try {
    gw.createChannel({ kind: 'telegram', id: 'bad', config: { apiBase: tg.apiBase }, secrets: { botToken: '999:wrong-token-xyz' } })
    await assert.rejects(gw.startChannel('bad'), (e) => /token 无效/.test(e.message) && !e.message.includes('wrong-token-xyz'))

    gw.createChannel({ kind: 'telegram', id: 'ok', config: { apiBase: tg.apiBase, pollTimeoutSec: 1, backoffMinMs: 50 }, secrets: { botToken: tg.token }, access: { mode: 'open' } })
    await gw.startChannel('ok')
    await waitFor(() => tg.sent('deleteWebhook').length === 1)
    assert.equal(tg.sent('deleteWebhook')[0].params.drop_pending_updates, false)
    tg.push(tgMessage({ text: 'hi' }))
    await waitFor(() => tg.sent('sendMessage').length === 1)

    const states = []
    gw.on('status', (id, s) => { if (id === 'ok') states.push(s) })
    tg.state.conflictOnce = true
    await waitFor(() => states.some((s) => s.state === 'reconnecting' && /别处/.test(s.hint || '')), 5000)
    await waitFor(() => states.at(-1).state === 'online', 5000)

    // 未填 token → needs_login
    gw.createChannel({ kind: 'telegram', id: 'empty', config: { apiBase: tg.apiBase } })
    await gw.startChannel('empty')
    assert.equal(gw.adapters.get('empty').status().state, 'needs_login')
  } finally { await gw.stopAll(); await tg.close() }
})

test('Telegram：单次轮询超时当作空结果直接重试，不报 reconnecting', async () => {
  const t = await setup({ config: { pollTimeoutSec: 0, pollGraceMs: 300 } })
  try {
    const states = []
    t.gw.on('status', (id, s) => states.push(s.state))
    t.tg.state.hangOnce = true
    await new Promise((r) => setTimeout(r, 800))
    t.tg.push(tgMessage({ text: '超时之后' }))
    await waitFor(() => t.texts().length === 1)
    assert.ok(!states.includes('reconnecting'), `states=${states}`)
    assert.equal(t.gw.adapters.get('tg1').status().state, 'online')
  } finally { await t.close() }
})

test('Telegram Markdown → HTML 转换与 MarkdownV2 转义', () => {
  assert.equal(mdToTelegramHtml('# 标题\n- 项目 **粗** *斜* ~~删~~'), '<b>标题</b>\n• 项目 <b>粗</b> <i>斜</i> <s>删</s>')
  assert.equal(mdToTelegramHtml('```js\nif (a < b && c) {}\n```'), '<pre><code class="language-js">if (a &lt; b &amp;&amp; c) {}</code></pre>')
  assert.equal(mdToTelegramHtml('见 [文档](https://x.y/a?b=1&c=2) 和 `a*b*c`'), '见 <a href="https://x.y/a?b=1&amp;c=2">文档</a> 和 <code>a*b*c</code>')
  assert.equal(mdToTelegramHtml('> 引用1\n> 引用2'), '<blockquote>引用1\n引用2</blockquote>')
  assert.equal(mdToTelegramHtml('snake_case_name 和 2*3*4'), 'snake_case_name 和 2*3*4')
  assert.equal(escapeMarkdownV2('a_b*c[d](e).f!'), 'a\\_b\\*c\\[d\\]\\(e\\)\\.f\\!')
})

async function callAdmin (handler, method, url, body) {
  const { Readable } = await import('node:stream')
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
  req.method = method
  req.url = url
  req.headers = {}
  let status = 0
  let out = ''
  const res = { writeHead (s) { status = s }, end (b) { out = b } }
  await handler(req, res)
  return { ...JSON.parse(out), __status: status }
}
