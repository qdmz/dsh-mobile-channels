// 同一个状态目录只允许一个 DSH 进程跑通道长连接。
//
// 插件可能同时装在好几个 profile 里（安装脚本会装进所有带移动端插件的 profile），如果这台机器上
// 同时跑着两个 DSH（例如 dsh web 和移动宿主），两边都连同一个机器人会互相顶号、重复回消息，
// 两边还会同时写 state.json。所以嵌入模式启动通道前先抢这把锁：抢到的那个进程跑通道，
// 其余进程进入 standby（管理接口回 503 standby，并说明是哪个进程在跑），每 30 秒再试一次，
// 持锁进程退出后自动接管。锁文件放在状态目录里：{pid, hostname, profile, startedAt}。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const LOCK_FILE = 'instance.lock'

/** Linux：进程启动时刻（/proc/<pid>/stat 第 22 列），用来识别「pid 被别的进程复用」（容器重启后很常见）。 */
export function procStart (pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    return rest[19] || null // 第 3 列起算，第 22 列 starttime
  } catch { return null }
}

function alive (pid, start) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0) } catch (e) { if (e?.code !== 'EPERM') return false }
  if (start) { const now = procStart(pid); if (now && now !== start) return false }
  return true
}

export class InstanceLock {
  constructor (dir, { pid = process.pid, hostname = os.hostname(), profile = null, isAlive = alive } = {}) {
    this.file = dir ? path.join(dir, LOCK_FILE) : null
    this.me = { pid, hostname, profile, startedAt: Date.now(), procStart: pid === process.pid ? procStart(pid) : null }
    this.isAlive = isAlive
    this.held = false
  }

  /** 读锁文件；没有 / 坏了返回 null。 */
  holder () {
    if (!this.file) return null
    try { return JSON.parse(fs.readFileSync(this.file, 'utf8')) } catch { return null }
  }

  /** 抢锁。返回 { held: true } 或 { held: false, holder }。没有状态目录（纯内存测试）恒为持有。 */
  tryAcquire () {
    if (!this.file) { this.held = true; return { held: true } }
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
        const fd = fs.openSync(this.file, 'wx', 0o600)
        try { fs.writeSync(fd, JSON.stringify(this.me)) } finally { fs.closeSync(fd) }
        this.held = true
        return { held: true }
      } catch (e) {
        if (e?.code !== 'EEXIST') throw e
      }
      const h = this.holder()
      if (h && h.pid === this.me.pid && h.hostname === this.me.hostname && (!h.procStart || !this.me.procStart || h.procStart === this.me.procStart)) { this.held = true; return { held: true } }
      // 持锁进程还活着（且是这台机器上的）→ 让它跑。别的机器（共享目录）的锁无法判断存活，也当它活着。
      if (h && (h.hostname !== this.me.hostname || this.isAlive(h.pid, h.procStart))) { this.held = false; return { held: false, holder: h } }
      // 过期锁（进程已退出 / 文件损坏）：摘掉再抢一次。
      try { fs.unlinkSync(this.file) } catch {}
    }
    this.held = false
    return { held: false, holder: this.holder() }
  }

  release () {
    if (!this.file || !this.held) return
    const h = this.holder()
    if (h && h.pid === this.me.pid && h.hostname === this.me.hostname) { try { fs.unlinkSync(this.file) } catch {} }
    this.held = false
  }
}
