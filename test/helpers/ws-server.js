// 极简 RFC 6455 服务端（只处理文本帧、单帧消息），用来在沙箱里模拟企业微信长连接网关。
import http from 'node:http'
import { createHash } from 'node:crypto'

export async function startWsServer (onConnection) {
  const server = http.createServer((_, res) => { res.writeHead(426); res.end() })
  const sockets = new Set()
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    sockets.add(socket)
    const conn = {
      received: [],
      send (obj) {
        const payload = Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj))
        let header
        if (payload.length < 126) header = Buffer.from([0x81, payload.length])
        else if (payload.length < 65536) { header = Buffer.alloc(4); header[0] = 0x81; header[1] = 126; header.writeUInt16BE(payload.length, 2) } else { header = Buffer.alloc(10); header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(payload.length), 2) }
        socket.write(Buffer.concat([header, payload]))
      },
      close () { try { socket.write(Buffer.from([0x88, 0])); socket.end() } catch {} },
      onMessage: null,
    }
    let buf = Buffer.alloc(0)
    socket.on('data', (d) => {
      buf = Buffer.concat([buf, d])
      while (buf.length >= 2) {
        const op = buf[0] & 0x0f
        let len = buf[1] & 0x7f
        let off = 2
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4 } else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10 }
        const masked = buf[1] & 0x80
        const need = off + (masked ? 4 : 0) + len
        if (buf.length < need) return
        let payload = buf.subarray(off + (masked ? 4 : 0), need)
        if (masked) { const mask = buf.subarray(off, off + 4); payload = Buffer.from(payload.map((b, i) => b ^ mask[i % 4])) }
        buf = buf.subarray(need)
        if (op === 0x8) { socket.end(); return }
        if (op === 0x9) { socket.write(Buffer.from([0x8a, 0])); continue }
        if (op === 0x1) {
          const text = payload.toString('utf8')
          let obj = text
          try { obj = JSON.parse(text) } catch {}
          conn.received.push(obj)
          conn.onMessage?.(obj)
        }
      }
    })
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    conn.url = req.url
    onConnection(conn, req)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return {
    url: `ws://127.0.0.1:${server.address().port}`,
    close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(r) }),
  }
}
