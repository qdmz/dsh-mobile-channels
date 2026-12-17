// 出站代理：给需要「翻墙」才能到达的平台（Telegram：中国大陆服务器连不上 api.telegram.org）用。
// 纯 Node 实现，无依赖：
//   http://[user:pass@]host:port    HTTP 代理（CONNECT 隧道；tinyproxy / squid / dsh-browser --with-proxy 的 127.0.0.1:8888）
//   https://[user:pass@]host:port   同上，但到代理这一跳也走 TLS
//   socks5://[user:pass@]host:port  SOCKS5，目标域名在本机解析
//   socks5h://[user:pass@]host:port SOCKS5，目标域名交给代理解析（推荐：本机 DNS 被污染时）
// createFetch(proxy) 返回与 globalThis.fetch 同形的函数（返回标准 Response），没配代理就是原生 fetch。
// 代理地址里的账号密码永远不进日志：日志用 describeProxy()。
import net from 'node:net'
import tls from 'node:tls'
import http from 'node:http'
import dns from 'node:dns/promises'

export const PROXY_PROTOCOLS = ['http:', 'https:', 'socks5:', 'socks5h:']

/** 解析并校验代理地址；空 → null；不合法抛 bad-proxy。 */
export function parseProxy (raw) {
  if (!raw) return null
  let u
  try { u = new URL(String(raw).trim()) } catch { throw codeErr('bad-proxy', '代理地址格式不对，应形如 http://127.0.0.1:8888 或 socks5h://127.0.0.1:1080') }
  if (!PROXY_PROTOCOLS.includes(u.protocol)) throw codeErr('bad-proxy', `不支持的代理协议 ${u.protocol}（支持 http / https / socks5 / socks5h）`)
  const port = Number(u.port) || (u.protocol === 'https:' ? 443 : u.protocol === 'http:' ? 80 : 1080)
  return {
    protocol: u.protocol,
    host: u.hostname.replace(/^\[|\]$/g, ''),
    port,
    username: u.username ? decodeURIComponent(u.username) : '',
    password: u.password ? decodeURIComponent(u.password) : '',
  }
}

/** 给日志/接口看的代理描述：不含账号密码。 */
export function describeProxy (raw) {
  if (!raw) return null
  try {
    const p = parseProxy(raw)
    return `${p.protocol}//${p.username ? '***@' : ''}${p.host.includes(':') ? `[${p.host}]` : p.host}:${p.port}`
  } catch { return '(invalid)' }
}

/** 代理地址是否带账号密码（带的话要当凭据存）。 */
export function proxyHasAuth (raw) {
  try { const p = parseProxy(raw); return !!(p && (p.username || p.password)) } catch { return false }
}

export function createFetch (proxyRaw, { connectTimeoutMs = 15_000 } = {}) {
  const proxy = parseProxy(proxyRaw)
  if (!proxy) return globalThis.fetch
  return async function proxiedFetch (input, init = {}) {
    // 借标准 Request 把 FormData / Blob / URLSearchParams / 字符串统一序列化成字节 + content-type。
    const req = new Request(input, { method: init.method || 'GET', headers: init.headers, body: init.body, duplex: 'half' })
    const url = new URL(req.url)
    const body = ['GET', 'HEAD'].includes(req.method) ? null : Buffer.from(await req.arrayBuffer())
    const signal = init.signal
    if (signal?.aborted) throw abortError(signal)
    const secure = url.protocol === 'https:'
    const port = Number(url.port) || (secure ? 443 : 80)
    const raw = await withSignal(openTunnel(proxy, url.hostname.replace(/^\[|\]$/g, ''), port, connectTimeoutMs), signal)
    let sock = raw
    if (secure) sock = await withSignal(tlsUpgrade(raw, url.hostname, connectTimeoutMs), signal, () => raw.destroy())
    const headers = {}
    for (const [k, v] of req.headers) headers[k] = v
    headers.host = url.host
    if (body) headers['content-length'] = String(body.length)
    return await new Promise((resolve, reject) => {
      const r = http.request({ method: req.method, path: url.pathname + url.search, headers, createConnection: () => { process.nextTick(() => sock.resume()); return sock } })
      const onAbort = () => { r.destroy(abortError(signal)); sock.destroy() }
      signal?.addEventListener('abort', onAbort, { once: true })
      r.on('response', (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          signal?.removeEventListener('abort', onAbort)
          sock.destroy()
          const h = new Headers()
          for (const [k, v] of Object.entries(res.headers)) for (const vv of [].concat(v)) h.append(k, vv)
          const nullBody = [101, 204, 205, 304].includes(res.statusCode) || req.method === 'HEAD'
          resolve(new Response(nullBody ? null : Buffer.concat(chunks), { status: res.statusCode, statusText: res.statusMessage, headers: h }))
        })
        res.on('error', (e) => { signal?.removeEventListener('abort', onAbort); reject(e) })
      })
      r.on('error', (e) => { signal?.removeEventListener('abort', onAbort); sock.destroy(); reject(signal?.aborted ? abortError(signal) : e) })
      r.end(body || undefined)
    })
  }
}

/** 经代理打通到 host:port 的原始 TCP 流。 */
export async function openTunnel (proxy, host, port, timeoutMs = 15_000) {
  const sock = await connectProxy(proxy, timeoutMs)
  const timer = setTimeout(() => sock.destroy(codeErr('proxy-timeout', `代理 ${proxy.host}:${proxy.port} 握手超时`)), timeoutMs)
  try {
    if (proxy.protocol === 'http:' || proxy.protocol === 'https:') await httpConnect(sock, proxy, host, port)
    else await socks5Connect(sock, proxy, host, port)
    return sock
  } catch (e) {
    sock.destroy()
    throw e
  } finally { clearTimeout(timer) }
}

function connectProxy (proxy, timeoutMs) {
  return new Promise((resolve, reject) => {
    const opts = { host: proxy.host, port: proxy.port }
    const sock = proxy.protocol === 'https:' ? tls.connect({ ...opts, servername: net.isIP(proxy.host) ? undefined : proxy.host }) : net.connect(opts)
    const timer = setTimeout(() => { sock.destroy(); reject(codeErr('proxy-unreachable', `连不上代理 ${proxy.host}:${proxy.port}（超时）`)) }, timeoutMs)
    sock.once(proxy.protocol === 'https:' ? 'secureConnect' : 'connect', () => { clearTimeout(timer); resolve(sock) })
    sock.once('error', (e) => { clearTimeout(timer); reject(codeErr('proxy-unreachable', `连不上代理 ${proxy.host}:${proxy.port}：${e.code || e.message}`)) })
  })
}

async function httpConnect (sock, proxy, host, port) {
  const target = `${host.includes(':') ? `[${host}]` : host}:${port}`
  let head = `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n`
  if (proxy.username || proxy.password) head += `Proxy-Authorization: Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64')}\r\n`
  sock.write(head + '\r\n')
  const reader = new Reader(sock)
  const resp = await reader.until('\r\n\r\n')
  reader.release()
  const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(resp.toString('latin1'))?.[1])
  if (status === 407) throw codeErr('proxy-auth', '代理要求认证或账号密码不对（HTTP 407）')
  if (status !== 200) throw codeErr('proxy-refused', `代理拒绝 CONNECT ${target}（HTTP ${status || '?'}）`)
}

const SOCKS_REPLY = { 1: '代理内部错误', 2: '规则不允许', 3: '网络不可达', 4: '主机不可达', 5: '目标拒绝连接', 6: 'TTL 过期', 7: '不支持的命令', 8: '不支持的地址类型' }

async function socks5Connect (sock, proxy, host, port) {
  const reader = new Reader(sock)
  try {
    const auth = !!(proxy.username || proxy.password)
    sock.write(Buffer.from(auth ? [5, 2, 0, 2] : [5, 1, 0]))
    const [ver, method] = await reader.take(2)
    if (ver !== 5) throw codeErr('proxy-refused', '不是 SOCKS5 代理')
    if (method === 2) {
      const u = Buffer.from(proxy.username, 'utf8')
      const p = Buffer.from(proxy.password, 'utf8')
      sock.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([p.length]), p]))
      const [, st] = await reader.take(2)
      if (st !== 0) throw codeErr('proxy-auth', 'SOCKS5 账号密码不对')
    } else if (method !== 0) throw codeErr('proxy-auth', method === 0xff ? 'SOCKS5 代理不接受我们的认证方式（需要账号密码？）' : `SOCKS5 认证方式 ${method} 不支持`)

    let addr
    if (net.isIPv4(host)) addr = Buffer.from([1, ...host.split('.').map(Number)])
    else if (net.isIPv6(host)) addr = Buffer.concat([Buffer.from([4]), ipv6Bytes(host)])
    else if (proxy.protocol === 'socks5h:') { const d = Buffer.from(host, 'utf8'); addr = Buffer.concat([Buffer.from([3, d.length]), d]) } else {
      const { address, family } = await dns.lookup(host)
      addr = family === 6 ? Buffer.concat([Buffer.from([4]), ipv6Bytes(address)]) : Buffer.from([1, ...address.split('.').map(Number)])
    }
    const portBuf = Buffer.alloc(2)
    portBuf.writeUInt16BE(port)
    sock.write(Buffer.concat([Buffer.from([5, 1, 0]), addr, portBuf]))
    const [v2, rep, , atyp] = await reader.take(4)
    if (v2 !== 5) throw codeErr('proxy-refused', 'SOCKS5 应答格式不对')
    if (rep !== 0) throw codeErr('proxy-refused', `SOCKS5 连接 ${host}:${port} 失败：${SOCKS_REPLY[rep] || rep}`)
    const n = atyp === 1 ? 4 : atyp === 4 ? 16 : (await reader.take(1))[0]
    await reader.take(n + 2)
  } finally { reader.release() }
}

function ipv6Bytes (ip) {
  const [l, r = ''] = ip.split('::')
  const L = l ? l.split(':') : []
  const R = r ? r.split(':') : []
  const parts = [...L, ...Array(8 - L.length - R.length).fill('0'), ...R]
  const b = Buffer.alloc(16)
  parts.forEach((h, i) => b.writeUInt16BE(parseInt(h || '0', 16), i * 2))
  return b
}

function tlsUpgrade (raw, servername, timeoutMs) {
  return new Promise((resolve, reject) => {
    const s = tls.connect({ socket: raw, servername: net.isIP(servername) ? undefined : servername, ALPNProtocols: ['http/1.1'] })
    const timer = setTimeout(() => { s.destroy(); reject(codeErr('tls-timeout', `与 ${servername} 的 TLS 握手超时`)) }, timeoutMs)
    s.once('secureConnect', () => { clearTimeout(timer); resolve(s) })
    s.once('error', (e) => { clearTimeout(timer); reject(e) })
  })
}

/** 握手阶段的小读取器：按字节数或分隔符取，取完把多余字节退回流里。 */
class Reader {
  constructor (sock) {
    this.sock = sock
    this.buf = Buffer.alloc(0)
    this.waiter = null
    this.err = null
    this.onData = (c) => { this.buf = Buffer.concat([this.buf, c]); this.check() }
    this.onEnd = () => { this.err = codeErr('proxy-closed', '代理在握手中断开了连接'); this.check() }
    this.onError = (e) => { this.err = e; this.check() }
    sock.on('data', this.onData)
    sock.on('end', this.onEnd)
    sock.on('error', this.onError)
  }

  check () {
    const w = this.waiter
    if (!w) return
    const n = w.n ?? (this.buf.indexOf(w.delim) >= 0 ? this.buf.indexOf(w.delim) + w.delim.length : -1)
    if (n >= 0 && this.buf.length >= n) {
      const out = this.buf.subarray(0, n)
      this.buf = this.buf.subarray(n)
      this.waiter = null
      w.resolve(out)
    } else if (this.err) { this.waiter = null; w.reject(this.err) } else if (this.buf.length > 64 * 1024) { this.waiter = null; w.reject(codeErr('proxy-refused', '代理应答过长')) }
  }

  take (n) { return new Promise((resolve, reject) => { this.waiter = { n, resolve, reject }; this.check() }) }
  until (delim) { return new Promise((resolve, reject) => { this.waiter = { delim: Buffer.from(delim), resolve, reject }; this.check() }) }

  release () {
    this.sock.off('data', this.onData)
    this.sock.off('end', this.onEnd)
    this.sock.off('error', this.onError)
    this.sock.pause()
    if (this.buf.length) this.sock.unshift(this.buf)
    this.buf = Buffer.alloc(0)
  }
}

function withSignal (p, signal, onAbort) {
  if (!signal) return p
  return new Promise((resolve, reject) => {
    const abort = () => { onAbort?.(); reject(abortError(signal)) }
    signal.addEventListener('abort', abort, { once: true })
    p.then((v) => { signal.removeEventListener('abort', abort); if (signal.aborted) { v?.destroy?.(); return } resolve(v) }, (e) => { signal.removeEventListener('abort', abort); reject(e) })
  })
}

function abortError (signal) {
  const r = signal?.reason
  if (r instanceof Error) return r
  return Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })
}

function codeErr (code, message) { return Object.assign(new Error(message), { code }) }
