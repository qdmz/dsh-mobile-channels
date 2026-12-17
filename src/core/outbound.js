// 回复里的文件 → 可回推 IM 的媒体。来源（由后端收集）：
//   · DSH present 工具的交付物（session 事件 deliverables/presented，trusted：DSH 已校验是常规文件）
//   · assistant 消息里的 image 块（DSH 附件库路径，trusted）
//   · 回复 Markdown 里引用的本地路径 ![](/abs/x.png)、[报告](/abs/r.pdf)（不 trusted：只允许 roots 内）
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { sniffMime, isImageMime } from './media.js'

/** 从 Markdown 里挑出「本地绝对路径」的图片与链接。 */
export function localRefsFromMarkdown (text) {
  const out = []
  const re = /(!?)\[([^\]]*)\]\(\s*<?((?:file:\/\/)?\/[^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g
  let m
  while ((m = re.exec(String(text || '')))) {
    let p = m[3]
    if (p.startsWith('file://')) p = decodeURIComponent(p.slice(7))
    out.push({ path: p, name: path.basename(p), kind: m[1] ? 'image' : null, source: 'markdown' })
  }
  return out
}

function within (p, roots) {
  const rp = path.resolve(p)
  return roots.some((r) => {
    if (!r) return false
    const rr = path.resolve(r)
    return rp === rr || rp.startsWith(rr.endsWith(path.sep) ? rr : rr + path.sep)
  })
}

/**
 * 读一个待回推文件。roots 为 null 表示可信来源（不限目录）。
 * @returns {Promise<{kind, buffer, name, mime, path}|null>}
 */
export async function readOutboundFile (f, { maxBytes = 20 * 1024 * 1024, roots = null } = {}) {
  const p = f.path
  if (!path.isAbsolute(p)) throw new Error('不是绝对路径')
  let allowed = null
  if (roots) {
    allowed = [...roots.filter(Boolean), os.tmpdir()]
    if (!within(p, allowed)) throw new Error('不在允许回传的目录内')
    allowed = await Promise.all(allowed.map((r) => fs.realpath(r).catch(() => r)))
  }
  const real = await fs.realpath(p)
  if (allowed && !within(real, allowed)) throw new Error('符号链接指向允许目录之外')
  const st = await fs.stat(real)
  if (!st.isFile()) throw new Error('不是常规文件')
  if (st.size > maxBytes) throw new Error(`文件过大（${Math.round(st.size / 1048576)} MB，上限 ${Math.round(maxBytes / 1048576)} MB）`)
  const buffer = await fs.readFile(real)
  const name = f.name || path.basename(p)
  const mime = f.mime || sniffMime(buffer, name) || 'application/octet-stream'
  const kind = f.kind === 'image' || isImageMime(mime) ? 'image' : (String(mime).startsWith('video/') ? 'video' : 'file')
  return { kind, buffer, name, mime, path: p }
}
