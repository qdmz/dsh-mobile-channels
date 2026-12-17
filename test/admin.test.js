import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, statSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startDaemon } from '../src/daemon.js'
import { startMockDsh } from './helpers/mock-dsh.js'
import { waitFor } from './helpers/wait.js'
import { chunkText } from '../src/core/util.js'

async function api (port, method, path, body, token = 'adm') {
  const res = await fetch(`http://127.0.0.1:${port}/api/dsh-channels${path}`, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined })
  return { status: res.status, json: await res.json() }
}

test('守护进程形态：能力探测 / 建通道 / 配对码 / 准入 / 会话 / 日志 / 推送 / 删除', async () => {
  const dsh = await startMockDsh()
  const home = mkdtempSync(join(tmpdir(), 'dmc-'))
  const d = await startDaemon({ DSH_CHANNELS_HOME: home, DSH_CHANNELS_ADMIN_TOKEN: 'adm', DSH_CHANNELS_PORT: '0', DSH_BRIDGE_URL: dsh.url, DSH_CHANNELS_BRIDGE_TOKEN: dsh.token })
  try {
    // 没令牌 401
    assert.equal((await api(d.port, 'GET', '/v1/info', null, null)).status, 401)
    // 能力探测（App 判断「网关已安装 + 版本 + 支持哪些通道」）
    const info = (await api(d.port, 'GET', '/v1/info')).json
    assert.equal(info.ok, true)
    assert.equal(info.name, 'dsh-mobile-channels')
    assert.equal(info.apiVersion, 1)
    assert.equal(info.mode, 'daemon')
    assert.deepEqual(info.kinds.map((k) => k.kind).sort(), ['dingtalk', 'feishu', 'mock', 'qq', 'telegram', 'wechat', 'wecom', 'yuanbao'])
    assert.equal(info.kinds.find((k) => k.kind === 'wecom').capabilities.stream, true)
    // 0.2.3：版本号 + QQ 配置接口能力位（App 据此判断要不要提示升级）
    assert.equal(info.version, JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version)
    assert.ok(info.features.includes('qqbot-config'))
    // 没有 QQ 处理器的形态（守护进程）对子路径回 404，而不是落到通用的集成详情
    const sub = await api(d.port, 'GET', '/v1/integrations/qqbot/status')
    assert.equal(sub.status, 404); assert.equal(sub.json.error.code, 'not-found')

    // 建一个测试通道并启用
    const created = await api(d.port, 'POST', '/v1/channels', { kind: 'mock', id: 'm1', label: '测试', enable: true })
    assert.equal(created.status, 201)
    assert.equal(created.json.channel.status.state, 'online')
    assert.equal((await api(d.port, 'POST', '/v1/channels', { kind: 'nope' })).json.error.code, 'unknown-kind')

    // 配对码 → 外部用户发码 → 进名单
    const pair = (await api(d.port, 'POST', '/v1/channels/m1/pair-code', {})).json.pair
    assert.match(pair.code, /^\d{8}$/)
    const adapter = d.gateway.adapters.get('m1')
    adapter.inject({ senderId: 'alice', text: pair.code })
    await waitFor(() => adapter.outbox.some((o) => /配对成功/.test(o.text || '')))
    const access = (await api(d.port, 'GET', '/v1/channels/m1/access')).json.access
    assert.deepEqual(access.allow, ['alice'])
    assert.deepEqual(access.ownerIds, ['alice'])

    // 对话走到 mock DSH，流式通道收到增量与终稿
    adapter.inject({ senderId: 'alice', text: '你好' })
    await waitFor(() => adapter.outbox.some((o) => o.kind === 'stream' && o.text === 'DSH: 你好'))
    const stream = adapter.outbox.find((o) => o.kind === 'stream')
    assert.ok(stream.updates.length >= 1)
    const sessions = (await api(d.port, 'GET', '/v1/sessions?channel=m1')).json.sessions
    assert.equal(sessions.length, 1)
    assert.equal(sessions[0].routeKey, 'm1:p2p:alice')

    // 准入改 allowlist、移除用户
    await api(d.port, 'PUT', '/v1/channels/m1/access', { mode: 'allowlist', groupMode: 'off' })
    await api(d.port, 'DELETE', '/v1/channels/m1/access/alice')
    adapter.inject({ senderId: 'alice', text: '还能用吗' })
    await waitFor(() => adapter.outbox.some((o) => /还没有授权/.test(o.text || '')))

    // 主动推送 + 日志增量读
    assert.equal((await api(d.port, 'POST', '/v1/channels/m1/test', { target: { userId: 'alice' }, text: 'ping' })).json.ok, true)
    const logs = (await api(d.port, 'GET', '/v1/logs?channel=m1&after=0')).json.logs
    assert.ok(logs.some((r) => r.event === 'paired'))
    assert.ok(logs.some((r) => r.event === 'blocked'))
    const lastSeq = logs.at(-1).seq
    assert.equal((await api(d.port, 'GET', `/v1/logs?channel=m1&after=${lastSeq}`)).json.logs.length, 0)

    // 状态文件 0600、不含 secret
    const st = statSync(join(home, 'state.json'))
    assert.equal(st.mode & 0o777, 0o600)
    await api(d.port, 'PATCH', '/v1/channels/m1', { secrets: { appSecret: 'TOPSECRET' } })
    assert.ok(!readFileSync(join(home, 'state.json'), 'utf8').includes('TOPSECRET'))
    assert.ok(!JSON.stringify((await api(d.port, 'GET', '/v1/logs')).json).includes('TOPSECRET'))

    // 停用 / 删除
    assert.equal((await api(d.port, 'POST', '/v1/channels/m1/disable')).json.channel.status.state, 'stopped')
    await api(d.port, 'DELETE', '/v1/channels/m1')
    assert.equal((await api(d.port, 'GET', '/v1/channels')).json.channels.length, 0)
  } finally { await d.stop(); await dsh.close() }
})

test('重启后从 state.json 恢复已启用通道与会话映射', async () => {
  const dsh = await startMockDsh()
  const home = mkdtempSync(join(tmpdir(), 'dmc-'))
  const env = { DSH_CHANNELS_HOME: home, DSH_CHANNELS_ADMIN_TOKEN: 'adm', DSH_CHANNELS_PORT: '0', DSH_BRIDGE_URL: dsh.url, DSH_CHANNELS_BRIDGE_TOKEN: dsh.token }
  let d = await startDaemon(env)
  await api(d.port, 'POST', '/v1/channels', { kind: 'mock', id: 'm1', enable: true, access: { mode: 'open' } })
  d.gateway.adapters.get('m1').inject({ senderId: 'bob', text: '1' })
  await waitFor(() => dsh.prompts.length === 1)
  await d.stop()
  d = await startDaemon(env)
  try {
    const a = d.gateway.adapters.get('m1')
    assert.ok(a, '已启用通道应自动启动')
    a.inject({ senderId: 'bob', text: '2' })
    await waitFor(() => dsh.prompts.length === 2)
    assert.equal(dsh.prompts[1].sessionId, dsh.prompts[0].sessionId, '重启后沿用同一 DSH 会话')
  } finally { await d.stop(); await dsh.close() }
})

test('chunkText：按段落切分并补齐代码围栏', () => {
  const parts = chunkText('a'.repeat(50) + '\n\n```js\n' + 'x\n'.repeat(40) + '```\n尾巴', 60)
  assert.ok(parts.length > 1)
  for (const p of parts) assert.equal((p.match(/```/g) || []).length % 2, 0)
  assert.ok(parts.every((p) => p.length <= 60 + 8))
})

export { api, http }
