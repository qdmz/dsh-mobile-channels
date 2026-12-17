// 媒体小工具：MIME 嗅探、AES-128-ECB（微信 iLink CDN）、本地文件读取上限。纯 Node，无依赖。
import { createCipheriv, createDecipheriv } from 'node:crypto'
import path from 'node:path'

export const IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp']

/** 按魔数嗅探常见类型；认不出返回 null。 */
export function sniffMime (buf, name = '') {
  if (buf && buf.length >= 12) {
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png'
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
    if (buf.slice(0, 4).toString('ascii') === 'GIF8') return 'image/gif'
    if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
    if (buf.slice(0, 4).toString('ascii') === '%PDF') return 'application/pdf'
    if (buf.slice(4, 8).toString('ascii') === 'ftyp') return 'video/mp4'
  }
  return mimeFromName(name)
}

const EXT = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.json': 'application/json',
  '.zip': 'application/zip', '.mp4': 'video/mp4', '.mp3': 'audio/mpeg', '.silk': 'audio/silk', '.amr': 'audio/amr',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

export function mimeFromName (name = '') {
  return EXT[path.extname(String(name)).toLowerCase()] || null
}

export function isImageMime (m) { return IMAGE_MIMES.includes(String(m || '').toLowerCase()) }

export function extFor (mime) {
  for (const [e, m] of Object.entries(EXT)) if (m === mime) return e
  return ''
}

/** AES-128-ECB + PKCS#7（iLink CDN 上传/下载）。 */
export function aesEcbEncrypt (buf, key) {
  const c = createCipheriv('aes-128-ecb', key, null)
  return Buffer.concat([c.update(buf), c.final()])
}

export function aesEcbDecrypt (buf, key) {
  const d = createDecipheriv('aes-128-ecb', key, null)
  return Buffer.concat([d.update(buf), d.final()])
}

/** PKCS#7 填充后的密文长度。 */
export function paddedSize (n) { return (Math.floor(n / 16) + 1) * 16 }

/**
 * 解析 iLink 媒体密钥。协议文档「CDN 媒体引用」：aes_key 是 base64，
 * 内容可能是 16 字节原始密钥，也可能是 32 位十六进制字符串；image_item.aeskey 直接是 32 位 hex。
 */
export function parseIlinkAesKey ({ hex, b64 } = {}) {
  if (hex && /^[0-9a-f]{32}$/i.test(hex)) return Buffer.from(hex, 'hex')
  if (!b64) return null
  const raw = Buffer.from(b64, 'base64')
  if (raw.length === 16) return raw
  const s = raw.toString('ascii')
  if (/^[0-9a-f]{32}$/i.test(s)) return Buffer.from(s, 'hex')
  throw new Error('无法识别的 aes_key')
}
