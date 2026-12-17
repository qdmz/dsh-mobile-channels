// 出站代理（core/net.js）：HTTP CONNECT / SOCKS5 / SOCKS5h、认证失败、代理不可达、取消、地址解析与打码。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createFetch, parseProxy, describeProxy, proxyHasAuth } from '../src/core/net.js'
import { startConnectProxy, startSocks5Proxy } from './helpers/mock-proxy.js'

async function echoServer () {
  const srv = http.createServer(async (req, res) => {
    let n = 0
    for await (const c of req) n += c.length
    res.writeHead(200, { 'content-type': 'application/json', 'x-a': '1' })
    res.end(JSON.stringify({ method: req.method, url: req.url, ct: req.headers['content-type'] || null, n }))
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  return { url: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise((r) => { srv.closeAllConnections(); srv.close(r) }) }
}

test('代理地址解析 / 打码 / 是否带认证', () => {
  assert.equal(parseProxy(''), null)
  assert.deepEqual(parseProxy('socks5h://u:p%40x@[::1]:1080'), { protocol: 'socks5h:', host: '::1', port: 1080, username: 'u', password: 'p@x' })
  assert.equal(parseProxy('http://127.0.0.1').port, 80)
  assert.equal(describeProxy('http://user:secret@10.0.0.1:8888'), 'http://***@10.0.0.1:8888')
  assert.equal(describeProxy('socks5://[::1]:1080'), 'socks5://[::1]:1080')
  assert.equal(proxyHasAuth('http://a:b@h:1'), true)
  assert.equal(proxyHasAuth('http://h:1'), false)
  assert.throws(() => parseProxy('ftp://h:1'), (e) => e.code === 'bad-proxy')
  assert.throws(() => parseProxy('not a url'), (e) => e.code === 'bad-proxy')
  assert.equal(createFetch(''), globalThis.fetch)
})

test('HTTP CONNECT / SOCKS5（本机解析）/ SOCKS5h：GET 与 multipart POST 都能通过', async () => {
  const echo = await echoServer()
  const cp = await startConnectProxy()
  const sp = await startSocks5Proxy()
  try {
    for (const p of [cp.url, sp.url('socks5'), sp.url('socks5h')]) {
      const f = createFetch(p)
      const r = await f(`${echo.url}/a?b=1`)
      assert.equal(r.status, 200)
      assert.equal(r.headers.get('x-a'), '1')
      assert.deepEqual(await r.json(), { method: 'GET', url: '/a?b=1', ct: null, n: 0 })
      const fd = new FormData()
      fd.append('photo', new Blob([Buffer.alloc(3000, 1)]), 'p.png')
      const j = await (await f(`${echo.url}/up`, { method: 'POST', body: fd })).json()
      assert.match(j.ct, /^multipart\/form-data; boundary=/)
      assert.ok(j.n > 3000)
    }
    assert.equal(cp.tunnels.length, 2)
    assert.equal(sp.tunnels.filter((t) => t.atyp === 1).length, 4) // 目标是 IP：两种都按 IP 发
  } finally { await echo.close(); await cp.close(); await sp.close() }
})

test('代理错误：认证失败 / 不可达 / 请求取消', async () => {
  const echo = await echoServer()
  const cp = await startConnectProxy({ username: 'a', password: 'b' })
  const sp = await startSocks5Proxy({ username: 'a', password: 'b' })
  try {
    await assert.rejects(createFetch(`http://127.0.0.1:${cp.port}`)(echo.url), (e) => e.code === 'proxy-auth')
    await assert.rejects(createFetch(`http://a:wrong@127.0.0.1:${cp.port}`)(echo.url), (e) => e.code === 'proxy-auth')
    await assert.rejects(createFetch(`socks5://a:wrong@127.0.0.1:${sp.port}`)(echo.url), (e) => e.code === 'proxy-auth')
    await assert.rejects(createFetch(`socks5://127.0.0.1:${sp.port}`)(echo.url), (e) => e.code === 'proxy-auth')
    await assert.rejects(createFetch('http://127.0.0.1:1')(echo.url), (e) => e.code === 'proxy-unreachable' && !/wrong/.test(e.message))
    const slow = http.createServer(() => {})
    await new Promise((r) => slow.listen(0, '127.0.0.1', r))
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 80)
    await assert.rejects(createFetch(sp.url('socks5'))(`http://127.0.0.1:${slow.address().port}/`, { signal: ac.signal }), (e) => e.name === 'AbortError')
    slow.closeAllConnections(); slow.close()
  } finally { await echo.close(); await cp.close(); await sp.close() }
})
