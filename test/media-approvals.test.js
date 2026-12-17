// 媒体（入/出）、审批（含守护进程经会话桥转发）、QQ 官方插件探测。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Gateway } from '../src/core/gateway.js'
import { Store } from '../src/core/store.js'
import { KINDS } from '../src/adapters/index.js'
import { HttpDshBackend } from '../src/backends/http.js'
import { InProcessDshBackend } from '../src/backends/inprocess.js'
import { parseDecision, ApprovalCenter } from '../src/core/approvals.js'
import { readOutboundFile, localRefsFromMarkdown } from '../src/core/outbound.js'
import { detectQqbot } from '../src/core/integrations.js'
import { startMockDsh } from './helpers/mock-dsh.js'
import { startMockFeishu, feishuEvent } from './helpers/mock-feishu.js'
import { waitFor } from './helpers/wait.js'

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24, 1)])

test('审批回复解析：同意/拒绝/带编号/英文；普通句子不算', () => {
  assert.deepEqual(parseDecision('同意'), { decision: 'approve', ref: null })
  assert.deepEqual(parseDecision('拒绝。'), { decision: 'reject', ref: null })
  assert.deepEqual(parseDecision('同意 ab12'), { decision: 'approve', ref: 'ab12' })
  assert.deepEqual(parseDecision('/approve #AB12'), { decision: 'approve', ref: 'ab12' })
  assert.deepEqual(parseDecision('no'), { decision: 'reject', ref: null })
  assert.equal(parseDecision('同意你的看法，但是…'), null)
  assert.equal(parseDecision('好的'), null)
})

test('ApprovalCenter：超时拒绝、DSH 取消 → cancelled、rejectAll', async () => {
  const c = new ApprovalCenter({ timeoutMs: 50 })
  const a = c.open({ sessionId: 's1' })
  assert.equal(await a.promise, 'rejected')
  const ac = new AbortController()
  const b = c.open({ sessionId: 's2', signal: ac.signal })
  ac.abort()
  assert.equal(await b.promise, 'cancelled')
  const d = c.open({ sessionId: 's3', timeoutMs: 10_000 })
  c.rejectAll()
  assert.equal(await d.promise, 'rejected')
  assert.equal(c.list().length, 0)
})

test('飞书媒体：图片/文件下载后经会话桥（base64）进 DSH；回复里的图片/文件上传后以 image/file 消息回复', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fsm-'))
  writeFileSync(join(dir, 'out.png'), PNG)
  writeFileSync(join(dir, 'notes.txt'), 'hello')
  const dsh = await startMockDsh({ replyFn: (body) => ({ text: `收到 ${body.attachments.length} 个附件`, files: [{ path: join(dir, 'out.png'), trusted: true }, { path: join(dir, 'notes.txt'), trusted: true }] }) })
  const fs = await startMockFeishu()
  let push
  const transport = { async start (on) { push = on }, async stop () {} }
  const gw = new Gateway({ store: new Store(), backend: new HttpDshBackend({ baseUrl: dsh.url, token: dsh.token }), kinds: KINDS })
  gw.createChannel({ kind: 'feishu', id: 'fs1', config: { apiBase: fs.apiBase, transport }, secrets: { appId: 'cli_test', appSecret: 'sec_test' }, access: { mode: 'pairing', ownerIds: ['ou_owner'] } })
  await gw.startChannel('fs1')
  try {
    const ev = feishuEvent({ messageId: 'om_img', text: 'x' })
    ev.message.message_type = 'image'
    ev.message.content = JSON.stringify({ image_key: 'img_in_1' })
    push(ev)
    await waitFor(() => fs.calls.filter((c) => c.path.endsWith('/reply')).length >= 3)
    const att = dsh.prompts[0].attachments
    assert.equal(att.length, 1)
    assert.equal(att[0].kind, 'image')
    assert.equal(Buffer.from(att[0].dataBase64, 'base64').toString(), 'res:img_in_1:image')
    const up = fs.calls.filter((c) => c.path === '/open-apis/im/v1/images' || c.path === '/open-apis/im/v1/files')
    assert.equal(up.length, 2)
    assert.match(up[0].contentType, /multipart\/form-data/)
    assert.ok(up[0].raw.includes(PNG), '图片字节在 multipart 里')
    assert.ok(up[1].raw.toString().includes('name="file_type"'))
    const replies = fs.calls.filter((c) => c.path.endsWith('/reply')).map((c) => c.body)
    assert.equal(replies[0].msg_type, 'post')
    assert.equal(replies[1].msg_type, 'image')
    assert.match(replies[1].content, /img_k_/)
    assert.equal(replies[2].msg_type, 'file')
  } finally { await gw.stopAll(); await dsh.close(); await fs.close() }
})

test('守护进程形态审批：DSH 侧审批经 SSE 转到守护进程 → IM 提示 → 回复「拒绝」→ POST approvals 回 DSH', async () => {
  const dsh = await startMockDsh({ replyFn: (body) => (/部署/.test(body.text) ? { text: '部署结束', askApproval: { toolName: 'bash', reason: 'kubectl apply' } } : `DSH: ${body.text}`) })
  const gw = new Gateway({ store: new Store(), backend: new HttpDshBackend({ baseUrl: dsh.url, token: dsh.token }), kinds: KINDS })
  gw.createChannel({ kind: 'mock', id: 'm', access: { mode: 'open' } })
  await gw.startChannel('m')
  const a = gw.adapters.get('m')
  try {
    a.inject({ senderId: 'boss', text: '部署到生产' })
    await waitFor(() => a.outbox.some((o) => /DSH 请求审批/.test(o.text || '')))
    assert.match(a.outbox.find((o) => /DSH 请求审批/.test(o.text || '')).text, /kubectl apply/)
    a.inject({ senderId: 'boss', text: '拒绝' })
    await waitFor(() => dsh.approvals.length === 1)
    assert.equal(dsh.approvals[0].outcome, 'rejected')
    await waitFor(() => a.outbox.some((o) => o.text === '部署结束（审批结果：rejected）'))
  } finally { await gw.stopAll(); await dsh.close() }
})

/** 带附件服务的假 DSH ctx（按 @deepseek-ai/dsh-attachment 的 AttachmentStore 接口）。 */
function fakeCtxWithAttachments ({ imageModel = true } = {}) {
  const bus = new EventEmitter()
  const live = new Map()
  const saved = []
  const followups = []
  const attachments = {
    imageLimits: { mediaTypes: ['image/png', 'image/jpeg'] },
    async admitPromptContent (parts) {
      return parts.map((p) => {
        if (p.type === 'image' && !p.attachment) { saved.push({ kind: 'image', bytes: Buffer.from(p.data, 'base64'), mediaType: p.mediaType }); return { type: 'image', attachment: { attachmentId: `img-${saved.length}` } } }
        return p
      })
    },
    async saveFile ({ data, name }) { saved.push({ kind: 'file', bytes: Buffer.from(data), name }); return { attachmentId: `sha256:${saved.length}`, name, bytes: data.length } },
    imageHostPath (ref) { return ref.attachmentId === 'gen-1' ? join(tmpdir(), 'gen-1.png') : undefined },
  }
  const ctx = {
    effect: (fn) => fn(),
    on: (name, fn) => { bus.on(name, fn); return () => bus.off(name, fn) },
    get: (name) => (name === 'attachments' ? attachments : name === 'llm' ? { resolveModelInfo: async () => ({ inputModalities: imageModel ? ['text', 'image'] : ['text'] }) } : undefined),
    agents: {
      get: (id) => live.get(id),
      async create ({ sessionId }) {
        live.set(sessionId, {
          id: sessionId,
          model: { current: () => ({ provider: 'p', model: 'm' }) },
          followup (msg) {
            followups.push(msg)
            setTimeout(() => {
              bus.emit('session/event', { id: sessionId }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '看完了，图见 ![图](/etc/hosts)' }, { type: 'image', attachment: { attachmentId: 'gen-1' } }] } } })
              bus.emit('session/event', { id: sessionId }, { type: 'deliverables/presented', data: { turn: 1, files: [{ path: '/work/out/report.xlsx' }] } })
              bus.emit('session/event', { id: sessionId }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
            }, 5)
          },
        })
      },
    },
  }
  return { ctx, saved, followups }
}

test('InProcess 媒体：图片 → image 块（ctx.attachments 落库）、文件 → saveFile 的 file 块；回复收集 present 交付物/assistant 图片/Markdown 本地引用', async () => {
  const f = fakeCtxWithAttachments()
  const be = new InProcessDshBackend(f.ctx)
  const sid = await be.ensureSession('k', {})
  const r = await be.prompt(sid, {
    text: '看图',
    channel: 'c',
    attachments: [
      { kind: 'image', name: 'image', fetch: async () => PNG },
      { kind: 'file', name: 'a.csv', fetch: async () => Buffer.from('x,y') },
      { kind: 'file', name: 'big.bin', maxBytes: 2, fetch: async () => Buffer.from('xyz') },
    ],
  })
  const content = f.followups[0].content
  assert.deepEqual(content.map((p) => p.type), ['text', 'image', 'file'])
  assert.match(content[1].attachment.attachmentId, /^img-/)
  assert.equal(content[2].attachment.name, 'a.csv')
  const img = f.saved.find((x) => x.kind === 'image')
  assert.ok(img.bytes.equals(PNG))
  assert.equal(img.mediaType, 'image/png')
  assert.match(r.warnings[0], /big\.bin 超过/)
  const paths = r.files.map((x) => x.path)
  assert.ok(paths.includes('/work/out/report.xlsx'))
  assert.ok(paths.includes(join(tmpdir(), 'gen-1.png')))
  assert.ok(paths.includes('/etc/hosts'))
  assert.equal(r.files.find((x) => x.path === '/etc/hosts').trusted, undefined, 'Markdown 引用不可信，要过目录白名单')
})

test('InProcess 媒体：模型不收图时图片改存为文件', async () => {
  const f = fakeCtxWithAttachments({ imageModel: false })
  const be = new InProcessDshBackend(f.ctx)
  const sid = await be.ensureSession('k2', {})
  await be.prompt(sid, { text: '', channel: 'c', attachments: [{ kind: 'image', fetch: async () => PNG }] })
  assert.deepEqual(f.followups[0].content.map((p) => p.type), ['file'])
  assert.match(f.followups[0].content[0].attachment.name, /^image-\d+\.png$/)
})

test('回传文件白名单：目录外拒绝、符号链接逃逸拒绝、超限拒绝；Markdown 只认本地绝对路径', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ob-'))
  mkdirSync(join(root, 'ws'))
  writeFileSync(join(root, 'ws', 'a.png'), PNG)
  symlinkSync('/etc/hostname', join(root, 'ws', 'link.txt'))
  const ok = await readOutboundFile({ path: join(root, 'ws', 'a.png') }, { roots: [join(root, 'ws')] })
  assert.equal(ok.kind, 'image')
  assert.equal(ok.mime, 'image/png')
  await assert.rejects(readOutboundFile({ path: '/etc/hostname' }, { roots: [join(root, 'ws')] }), /不在允许回传的目录内/)
  await assert.rejects(readOutboundFile({ path: join(root, 'ws', 'a.png') }, { roots: [join(root, 'ws')], maxBytes: 10 }), /文件过大/)
  // 链接在临时目录里但指向 /etc：真实路径不在白名单
  await assert.rejects(readOutboundFile({ path: join(root, 'ws', 'link.txt') }, { roots: [join(root, 'ws')] }), /符号链接|不在允许|ENOENT/)
  assert.deepEqual(localRefsFromMarkdown('![x](/a/b.png) [r](file:///c/d%20e.pdf) [web](https://x.y/z.png) ![rel](img.png)').map((x) => [x.path, x.kind]), [['/a/b.png', 'image'], ['/c/d e.pdf', null]])
})

test('QQ：探测官方 @tencent-connect/dsh-qqbot（loader 运行时 + profile 磁盘），给出安装命令；不能自建 qq 通道', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dshh-'))
  const env = { DSH_HOME: home }
  let r = detectQqbot({ env })
  assert.equal(r.state, 'not-installed')
  assert.equal(r.install.command, 'dsh plugin --profile web add @tencent-connect/dsh-qqbot')

  const prof = join(home, 'profiles', 'web')
  mkdirSync(join(prof, 'node_modules', '@tencent-connect', 'dsh-qqbot'), { recursive: true })
  writeFileSync(join(prof, 'package.json'), JSON.stringify({ dependencies: { '@tencent-connect/dsh-qqbot': '^0.5.6' } }))
  writeFileSync(join(prof, 'node_modules', '@tencent-connect', 'dsh-qqbot', 'package.json'), JSON.stringify({ name: '@tencent-connect/dsh-qqbot', version: '0.5.6' }))
  r = detectQqbot({ env })
  assert.equal(r.state, 'installed-not-loaded')
  assert.equal(r.version, '0.5.6')
  assert.equal(r.profile, 'web')

  const entry = (over) => ({ options: { name: '@tencent-connect/dsh-qqbot', config: { appId: '__FROM_ENV__', appSecret: '__FROM_ENV__' } }, disabled: false, fiber: { state: 2 }, ...over })
  const ctxWith = (e) => ({ get: (n) => (n === 'loader' ? { entries: () => [e] } : undefined) })
  assert.equal(detectQqbot({ env, ctx: ctxWith(entry()) }).state, 'needs-config')
  assert.equal(detectQqbot({ env: { ...env, QQBOT_APPID: '1', QQBOT_SECRET: 's' }, ctx: ctxWith(entry()) }).state, 'active')
  assert.equal(detectQqbot({ env, ctx: ctxWith(entry({ disabled: true })) }).state, 'disabled')
  assert.equal(detectQqbot({ env, ctx: ctxWith(entry({ fiber: { state: 3 } })) }).state, 'failed')
  const json = JSON.stringify(detectQqbot({ env: { ...env, QQBOT_APPID: '1', QQBOT_SECRET: 'topsecret' }, ctx: ctxWith(entry()) }))
  assert.ok(!json.includes('topsecret'), '不回任何凭据')

  const gw = new Gateway({ store: new Store(), backend: {}, kinds: KINDS })
  assert.throws(() => gw.createChannel({ kind: 'qq' }), (e) => e.code === 'use-official-plugin')
  assert.equal(gw.kindInfo().find((k) => k.kind === 'qq').external.package, '@tencent-connect/dsh-qqbot')
})
