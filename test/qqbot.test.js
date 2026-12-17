import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createQqbotHandler } from '../src/admin/qqbot.js'

// 模拟 DSH：同一端口上既有本插件的管理路由，也有官方 QQ 插件的 /api/dsh-qqbot/* RPC 端点。
function mockHost ({ loaded = true } = {}) {
  const calls = []
  let state = { bound: false, appId: '', access: { c2cMode: 'open', c2cAllow: [], groupMode: 'open', groupAllow: [], commandMode: 'open' }, requireMention: true }
  const detect = () => ({ id: 'qqbot', installed: true, loaded, enabled: true, state: loaded ? (state.bound ? 'active' : 'needs-config') : 'installed-not-loaded', profile: 'web', runningProfile: 'mobile', install: { command: 'dsh plugin --profile mobile add @tencent-connect/dsh-qqbot' } })
  const handle = createQqbotHandler({ detect, version: '9.9.9' })
  const srv = http.createServer(async (req, res) => {
    if (req.url.startsWith('/api/dsh-qqbot/')) {
      let b = ''; for await (const c of req) b += c
      const env = JSON.parse(b)
      const ep = req.url.split('/').pop()
      calls.push({ ep, cookie: req.headers.cookie, ct: req.headers['content-type'], ...env.payload })
      const m = env.payload.method; const p = env.payload.payload
      let result
      if (m === 'bind.state') result = { ok: true, value: state.bound ? { phase: 'bound', appId: state.appId, connection: { state: 'online', since: 1 } } : { phase: 'waiting', url: 'https://q.qq.com/qrcode/x', issuedAt: 1 } }
      else if (m === 'bind.manual') { state.bound = true; state.appId = p.appId; result = { ok: true, value: { ok: true, message: '凭据已保存，插件将自动重载' } } }
      else if (m === 'bind.unbind') { state.bound = false; result = { ok: true, value: { ok: true } } }
      else if (m === 'config.get') result = { ok: true, value: { config: { appId: state.bound ? state.appId : undefined, requireMention: state.requireMention, access: state.access, accessRevision: 'rev1', appSecret: 'LEAK' } } }
      else if (m === 'config.set') {
        if (p.expectedAppId !== (state.bound ? state.appId : null)) result = { ok: false, error: { code: 'config/account-changed', message: 'x' } }
        else if (p.access && p.accessRevision !== 'rev1') result = { ok: false, error: { code: 'config/conflict', message: 'x' } }
        else { if (p.requireMention !== undefined) state.requireMention = p.requireMention; if (p.access) state.access = p.access; result = { ok: true, value: { ok: true } } }
      } else if (m === 'pair.issue') result = { ok: true, value: { code: '123456', purpose: p.purpose } }
      else result = { ok: false, error: { code: 'rpc/unknown-method', message: m } }
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ type: 'server-response', rpcId: env.rpcId, result }))
    }
    if (await handle(req, res)) return
    res.writeHead(404); res.end('{}')
  })
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, calls, base: `http://127.0.0.1:${srv.address().port}/api/dsh-channels/v1/integrations/qqbot` })))
}
const j = async (r) => ({ status: r.status, body: await r.json() })
const H = { cookie: 'dsh=sess', 'content-type': 'application/json' }

test('QQ 官方插件：状态 / 手动凭据（只写）/ 配置 / 配对码 / 解绑，都经官方 RPC，cookie 原样转发', async () => {
  const { srv, calls, base } = await mockHost()
  try {
    let s = await j(await fetch(`${base}/status`, { headers: H }))
    assert.equal(s.body.bind.phase, 'waiting')
    assert.equal(s.body.configurable, true)
    assert.equal(s.body.channelsVersion, '9.9.9')
    assert.equal(s.body.config.appSecret, undefined)
    assert.equal(calls[0].cookie, 'dsh=sess')
    assert.equal(calls[0].ct, 'application/json')
    assert.equal((await j(await fetch(`${base}/credentials`, { method: 'POST', headers: H, body: JSON.stringify({ appId: '1020' }) }))).status, 400)
    const c = await j(await fetch(`${base}/credentials`, { method: 'POST', headers: H, body: JSON.stringify({ appId: '1020', appSecret: 'sec-xyz' }) }))
    assert.equal(c.status, 200); assert.equal(c.body.reload, true)
    assert.ok(!JSON.stringify(c.body).includes('sec-xyz'))
    s = await j(await fetch(`${base}/status`, { headers: H }))
    assert.deepEqual([s.body.bind.phase, s.body.bind.appId, s.body.config.appId], ['bound', '1020', '1020'])
    assert.ok(!JSON.stringify(s.body).includes('LEAK'))
    const p = await j(await fetch(`${base}/config`, { method: 'PATCH', headers: H, body: JSON.stringify({ requireMention: false, access: { c2cMode: 'allowlist' } }) }))
    assert.equal(p.status, 200)
    const set = calls.find((x) => x.method === 'config.set')
    assert.equal(set.payload.expectedAppId, '1020'); assert.equal(set.payload.accessRevision, 'rev1'); assert.equal(set.payload.access.groupMode, 'open'); assert.equal(set.payload.access.c2cMode, 'allowlist')
    assert.equal((await j(await fetch(`${base}/config`, { method: 'PATCH', headers: H, body: JSON.stringify({ appSecret: 'x' }) }))).status, 400)
    assert.equal((await j(await fetch(`${base}/config`, { method: 'PATCH', headers: H, body: JSON.stringify({ evil: 1 }) }))).status, 400)
    const pr = await j(await fetch(`${base}/pair`, { method: 'POST', headers: H, body: JSON.stringify({ action: 'issue', purpose: 'c2c' }) }))
    assert.equal(pr.body.result.code, '123456')
    assert.equal((await j(await fetch(`${base}/pair`, { method: 'POST', headers: H, body: JSON.stringify({ action: 'drop' }) }))).status, 400)
    assert.equal((await j(await fetch(`${base}/unbind`, { method: 'POST', headers: H }))).body.ok, true)
  } finally { srv.close() }
})

test('QQ 官方插件装在别的 profile、当前 DSH 没加载：不调 RPC，给出装进当前 profile 的命令', async () => {
  const { srv, calls, base } = await mockHost({ loaded: false })
  try {
    const s = await j(await fetch(`${base}/status`, { headers: H }))
    assert.equal(s.body.configurable, false)
    assert.match(s.body.restartHint, /profile「web」.*dsh plugin --profile mobile add/)
    assert.equal(calls.length, 0)
  } finally { srv.close() }
})
