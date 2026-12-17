// 插件半边：InProcessDshBackend 对着「假 DSH ctx」（按 ctx.agents / session/event 契约复刻），
// 再经 bridge 路由 + HttpDshBackend 走一遍——验证「守护进程 ⇄ DSH 插件桥 ⇄ agent」整条链。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { EventEmitter } from 'node:events'
import { InProcessDshBackend } from '../src/backends/inprocess.js'
import { HttpDshBackend } from '../src/backends/http.js'
import { createBridgeHandler } from '../src/admin/bridge.js'
import { Gateway } from '../src/core/gateway.js'
import { Store } from '../src/core/store.js'
import { KINDS } from '../src/adapters/index.js'
import { waitFor } from './helpers/wait.js'

/** 假 DSH：agents.create/resume/get；followup 后异步发 assistant/message ×2 + turn/end。 */
function fakeDshCtx ({ corrupt = new Set() } = {}) {
  const bus = new EventEmitter()
  const live = new Map()
  const followups = []
  const mkAgent = (id) => ({
    id,
    followup (msg) {
      // DSH session v4 落盘校验：缺 id/role/source.kind/content 数组即 corrupt
      assert.ok(msg.id && msg.role === 'user' && msg.source?.kind === 'user' && Array.isArray(msg.content), '消息形状不符 DSH 契约')
      followups.push({ sessionId: id, msg })
      const text = msg.content[0].text
      setTimeout(() => bus.emit('session/event', { id }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `收到「${text}」` }] } } }), 5)
      setTimeout(() => bus.emit('session/event', { id }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '已完成。' }] } } }), 10)
      setTimeout(() => bus.emit('session/event', { id }, { type: 'turn/end', data: { reason: { kind: 'completed' } } }), 15)
    },
    async cancel () { bus.emit('session/event', { id }, { type: 'turn/end', data: { reason: { kind: 'aborted' } } }) },
  })
  const ctx = {
    effect: (fn) => fn(),
    on: (name, fn) => { bus.on(name, fn); return () => bus.off(name, fn) },
    get: () => null,
    agents: {
      get: (id) => live.get(id),
      async create ({ sessionId }) { const a = mkAgent(sessionId); live.set(sessionId, a); return { agent: a } },
      async resume ({ resumeSessionId }) {
        if (corrupt.has(resumeSessionId)) throw new Error(`session ${resumeSessionId} lacks an identified message`)
        throw new Error('no such session')
      },
    },
  }
  return { ctx, live, followups, bus }
}

test('InProcess：create → followup（契约形状）→ 收集 assistant/message → turn/end 封口', async () => {
  const f = fakeDshCtx()
  const be = new InProcessDshBackend(f.ctx)
  const sid = await be.ensureSession('wc1:p2p:u', { existing: null })
  assert.match(sid, /^ch-[0-9a-f]{10}-/)
  assert.equal(await be.ensureSession('wc1:p2p:u', { existing: sid }), sid, '在线会话直接复用')
  const deltas = []
  const r = await be.prompt(sid, { text: '跑测试', channel: 'wc1', sender: { id: 'u' } }, { onDelta: (t) => deltas.push(t) })
  assert.equal(r.text, '收到「跑测试」\n已完成。')
  assert.equal(r.reason, 'completed')
  assert.deepEqual(deltas, ['收到「跑测试」', '收到「跑测试」\n已完成。'])
  assert.equal(f.followups[0].msg.source.via, 'dsh-mobile-channels')
})

test('InProcess：损坏会话报 session-corrupt；审批 waterfall：本网关会话无处理器时 fail-closed，其他会话 next()', async () => {
  const f = fakeDshCtx({ corrupt: new Set(['old-1']) })
  const be = new InProcessDshBackend(f.ctx)
  await assert.rejects(be.ensureSession('k', { existing: 'old-1' }), (e) => e.code === 'session-corrupt')
  const fresh = await be.ensureSession('k', { existing: 'gone-2' }) // 找不到 → 新建
  assert.notEqual(fresh, 'gone-2')
  const next = async () => 'from-next'
  const answers = await Promise.all(f.bus.listeners('approval/request').map((fn) => fn.call({}, { agent: { id: fresh }, toolName: 'bash' }, next)))
  assert.deepEqual(answers, ['rejected'])
  const others = await Promise.all(f.bus.listeners('approval/request').map((fn) => fn.call({}, { agent: { id: 'desktop-session' } }, next)))
  assert.deepEqual(others, ['from-next'], '不碰电脑端自己的会话，交给下一个应答者（电脑端 UI）')
  be.onApproval = async (sid, req) => (sid === fresh && req.toolName === 'bash' ? 'allowed-once' : 'rejected')
  const viaGateway = await Promise.all(f.bus.listeners('approval/request').map((fn) => fn.call({}, { agent: { id: fresh }, toolName: 'bash' }, next)))
  assert.deepEqual(viaGateway, ['allowed-once'])
})

test('守护进程 ⇄ bridge 路由 ⇄ InProcess：整条链（含 token / 回环校验）', async () => {
  const f = fakeDshCtx()
  const bridge = createBridgeHandler({ backend: new InProcessDshBackend(f.ctx), token: 'bt' })
  const server = http.createServer(async (req, res) => { if (!(await bridge(req, res))) { res.writeHead(404); res.end() } })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}/api/dsh-channels/bridge/v1`
  try {
    const bad = await fetch(`${base}/sessions/ensure`, { method: 'POST', body: '{}' })
    assert.equal(bad.status, 401)
    const gw = new Gateway({ store: new Store(), backend: new HttpDshBackend({ baseUrl: base, token: 'bt' }), kinds: KINDS })
    gw.createChannel({ kind: 'mock', id: 'm', access: { mode: 'open' } })
    await gw.startChannel('m')
    const a = gw.adapters.get('m')
    a.inject({ senderId: 'u9', text: '部署' })
    await waitFor(() => a.outbox.some((o) => o.text === '收到「部署」\n已完成。'))
    assert.equal(f.live.size, 1)
    await gw.stopAll()
  } finally { await new Promise((r) => server.close(r)) }
})
