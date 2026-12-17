// 模拟出站代理：HTTP CONNECT 与 SOCKS5（可选账号密码）。记录每次隧道的目标，供测试断言「确实走了代理」。
import net from 'node:net'
import http from 'node:http'

export async function startConnectProxy ({ username, password } = {}) {
  const tunnels = []
  const server = http.createServer((req, res) => { res.writeHead(405); res.end() })
  server.on('connect', (req, client, head) => {
    if (username) {
      const want = 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64')
      if (req.headers['proxy-authorization'] !== want) { client.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n'); return }
    }
    const [host, port] = splitHostPort(req.url)
    tunnels.push({ host, port })
    const up = net.connect(port, host, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head?.length) up.write(head)
      up.pipe(client); client.pipe(up)
    })
    up.on('error', () => client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'))
    client.on('error', () => up.destroy())
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { url: `http://${username ? `${encodeURIComponent(username)}:${encodeURIComponent(password)}@` : ''}127.0.0.1:${server.address().port}`, port: server.address().port, tunnels, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r) }) }
}

export async function startSocks5Proxy ({ username, password } = {}) {
  const tunnels = []
  const sockets = new Set()
  const server = net.createServer((c) => {
    sockets.add(c)
    c.on('close', () => sockets.delete(c))
    c.on('error', () => {})
    let buf = Buffer.alloc(0)
    let stage = 'greet'
    const onData = (d) => {
      buf = Buffer.concat([buf, d])
      for (;;) {
        if (stage === 'greet') {
          if (buf.length < 2 || buf.length < 2 + buf[1]) return
          const methods = [...buf.subarray(2, 2 + buf[1])]
          buf = buf.subarray(2 + buf[1])
          if (username) {
            if (!methods.includes(2)) { c.end(Buffer.from([5, 0xff])); return }
            c.write(Buffer.from([5, 2])); stage = 'auth'
          } else { c.write(Buffer.from([5, 0])); stage = 'req' }
        } else if (stage === 'auth') {
          if (buf.length < 2) return
          const ul = buf[1]
          if (buf.length < 3 + ul) return
          const pl = buf[2 + ul]
          if (buf.length < 3 + ul + pl) return
          const u = buf.subarray(2, 2 + ul).toString()
          const p = buf.subarray(3 + ul, 3 + ul + pl).toString()
          buf = buf.subarray(3 + ul + pl)
          if (u !== username || p !== password) { c.end(Buffer.from([1, 1])); return }
          c.write(Buffer.from([1, 0])); stage = 'req'
        } else if (stage === 'req') {
          if (buf.length < 5) return
          const atyp = buf[3]
          let host, end
          if (atyp === 1) { if (buf.length < 10) return; host = [...buf.subarray(4, 8)].join('.'); end = 8 } else if (atyp === 3) { const l = buf[4]; if (buf.length < 7 + l) return; host = buf.subarray(5, 5 + l).toString(); end = 5 + l } else { c.end(Buffer.from([5, 8, 0, 1, 0, 0, 0, 0, 0, 0])); return }
          const port = buf.readUInt16BE(end)
          const rest = buf.subarray(end + 2)
          c.off('data', onData)
          tunnels.push({ host, port, atyp })
          const target = host === 'telegram.test' ? '127.0.0.1' : host // 测试里的假域名 → 本机
          const up = net.connect(port, target, () => {
            c.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]))
            if (rest.length) up.write(rest)
            up.pipe(c); c.pipe(up)
          })
          up.on('error', () => c.end(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0])))
          return
        }
      }
    }
    c.on('data', onData)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  return { port, url: (scheme = 'socks5') => `${scheme}://${username ? `${username}:${password}@` : ''}127.0.0.1:${port}`, tunnels, close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(r) }) }
}

function splitHostPort (s) {
  const m = /^\[?([^\]]+?)\]?:(\d+)$/.exec(s)
  return [m[1], Number(m[2])]
}
