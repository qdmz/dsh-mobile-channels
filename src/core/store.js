// 网关状态：通道配置、白名单、配对码、会话映射。一个 JSON 文件（0600），原子写。
// 凭据与普通状态分开：插件模式下凭据优先交给 DSH 的 ctx.credentials（见 plugin.js），
// 独立模式落 secrets.json（0600）。state.json 里永远不出现 secret。
import fs from 'node:fs'
import path from 'node:path'

const EMPTY = () => ({
  version: 1,
  channels: {},      // id → { kind, enabled, label, config:{非敏感}, access:{ownerIds,allow,mode,groupMode}, pair:{code,expiresAt} }
  sessions: {},      // routeKey → { sessionId, createdAt, lastAt, title }
})

export class Store {
  /** dir 为空 = 纯内存（测试用）。 */
  constructor (dir = null) {
    this.dir = dir
    this.state = EMPTY()
    this.secrets = {}
    if (dir) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      this.state = readJson(path.join(dir, 'state.json')) || EMPTY()
      this.secrets = readJson(path.join(dir, 'secrets.json')) || {}
    }
  }

  /** 从盘上重读（standby 进程接管通道前调用：持锁的那个进程可能已经改过状态）。 */
  reload () {
    if (!this.dir) return
    this.state = readJson(path.join(this.dir, 'state.json')) || EMPTY()
    this.secrets = readJson(path.join(this.dir, 'secrets.json')) || {}
  }

  save () {
    if (!this.dir) return
    writeAtomic(path.join(this.dir, 'state.json'), this.state)
  }

  saveSecrets () {
    if (!this.dir) return
    writeAtomic(path.join(this.dir, 'secrets.json'), this.secrets)
  }

  channel (id) { return this.state.channels[id] || null }

  upsertChannel (id, patch) {
    const cur = this.state.channels[id] || { kind: patch.kind, enabled: false, label: id, config: {}, access: { mode: 'pairing', groupMode: 'mention', ownerIds: [], allow: [] }, pair: null }
    const next = { ...cur, ...patch, config: { ...cur.config, ...(patch.config || {}) }, access: { ...cur.access, ...(patch.access || {}) } }
    this.state.channels[id] = next
    this.save()
    return next
  }

  removeChannel (id) {
    delete this.state.channels[id]
    delete this.secrets[id]
    for (const k of Object.keys(this.state.sessions)) if (k.startsWith(`${id}:`)) delete this.state.sessions[k]
    this.save(); this.saveSecrets()
  }

  secretOf (id) { return this.secrets[id] || {} }
  setSecret (id, obj) { this.secrets[id] = { ...(this.secrets[id] || {}), ...obj }; this.saveSecrets() }

  sessionFor (routeKey) { return this.state.sessions[routeKey] || null }
  bindSession (routeKey, sessionId, title) {
    const now = Date.now()
    this.state.sessions[routeKey] = { sessionId, title: title || null, createdAt: this.state.sessions[routeKey]?.createdAt || now, lastAt: now }
    this.save()
  }

  touchSession (routeKey) {
    const s = this.state.sessions[routeKey]
    if (s) { s.lastAt = Date.now(); this.save() }
  }

  unbindSession (routeKey) { delete this.state.sessions[routeKey]; this.save() }
}

function readJson (file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

function writeAtomic (file, obj) {
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, file)
  try { fs.chmodSync(file, 0o600) } catch {}
}
