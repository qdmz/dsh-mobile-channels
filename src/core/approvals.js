// IM 内审批：外部通道驱动的 DSH 会话遇到需要审批的操作时，
//   1) 在该会话对应的 IM 对话里发审批提示，主人回复「同意 / 拒绝」；
//   2) 同时出现在管理接口 GET /v1/approvals，App 可直接处理；
//   3) 超时（默认 10 分钟）按「拒绝」处理；DSH 侧取消（signal abort）按 cancelled 收尾。
// 只有 allowed-once 是授权；任何异常都 fail-closed 为 rejected。
import { randomBytes } from 'node:crypto'

export const APPROVE_WORDS = ['同意', '批准', '允许', 'yes', 'y', 'ok', 'approve', 'allow']
export const REJECT_WORDS = ['拒绝', '不同意', '不行', '不要', '否', 'no', 'n', 'reject', 'deny']

/**
 * 解析 IM 回复：「同意」「拒绝」「同意 ab12」「/approve ab12」「拒绝 #ab12」。
 * @returns {{decision:'approve'|'reject', ref:string|null}|null}
 */
export function parseDecision (text) {
  const t = String(text || '').trim().replace(/^\//, '').replace(/[。！!.，,]+$/u, '')
  const m = /^(\S+?)\s*#?([0-9a-z]{4})?$/iu.exec(t)
  if (!m) return null
  const w = m[1].toLowerCase()
  const ref = m[2] ? m[2].toLowerCase() : null
  if (APPROVE_WORDS.includes(w)) return { decision: 'approve', ref }
  if (REJECT_WORDS.includes(w)) return { decision: 'reject', ref }
  return null
}

export class ApprovalCenter {
  constructor ({ log, timeoutMs = 10 * 60_000, onChange } = {}) {
    this.log = log
    this.timeoutMs = timeoutMs
    this.pending = new Map() // id → entry
    this.history = []        // 最近 50 条已决
    this.onChange = onChange
  }

  /**
   * 登记一条待审批，返回 {entry, promise}。promise 解析为 DSH 的 ApprovalOutcome。
   * @param o {channelId, routeKey, sessionId, toolName, reason, callId, signal, timeoutMs}
   */
  open (o) {
    const id = newRef(this.pending)
    const timeoutMs = o.timeoutMs ?? this.timeoutMs
    const entry = {
      id,
      channelId: o.channelId || null,
      routeKey: o.routeKey || null,
      sessionId: o.sessionId,
      toolName: o.toolName || null,
      reason: o.reason || null,
      callId: o.callId || null,
      createdAt: Date.now(),
      expiresAt: Date.now() + timeoutMs,
    }
    let resolve
    const promise = new Promise((r) => { resolve = r })
    const timer = setTimeout(() => this.settle(id, 'rejected', 'timeout'), timeoutMs)
    const onAbort = () => this.settle(id, 'cancelled', 'dsh-cancelled')
    o.signal?.addEventListener?.('abort', onAbort, { once: true })
    this.pending.set(id, { entry, resolve, timer, signal: o.signal, onAbort })
    this.log?.info(entry.channelId, 'approval-asked', { approvalId: id, sessionId: entry.sessionId, toolName: entry.toolName })
    this.onChange?.('asked', entry)
    if (o.signal?.aborted) onAbort()
    return { entry, promise }
  }

  /** 决定一条：decision ∈ approve|reject（或直接给 outcome）。by = 'im:<senderId>' | 'app' | 'timeout'。 */
  decide (id, decision, by = 'app') {
    const outcome = decision === 'approve' || decision === 'allowed-once' ? 'allowed-once' : 'rejected'
    return this.settle(id, outcome, by)
  }

  settle (id, outcome, by) {
    const p = this.pending.get(id)
    if (!p) return null
    this.pending.delete(id)
    clearTimeout(p.timer)
    p.signal?.removeEventListener?.('abort', p.onAbort)
    const done = { ...p.entry, outcome, decidedBy: by, decidedAt: Date.now() }
    this.history.push(done)
    if (this.history.length > 50) this.history.shift()
    this.log?.info(done.channelId, 'approval-decided', { approvalId: id, outcome, by })
    p.resolve(outcome)
    this.onChange?.('decided', done)
    return done
  }

  list ({ channelId } = {}) {
    return [...this.pending.values()].map((p) => p.entry).filter((e) => !channelId || e.channelId === channelId)
  }

  forRoute (routeKey) {
    return [...this.pending.values()].map((p) => p.entry).filter((e) => e.routeKey === routeKey)
  }

  /** 进程退出：全部按拒绝收尾，不让 DSH 的 turn 挂着。 */
  rejectAll (by = 'shutdown') {
    for (const id of [...this.pending.keys()]) this.settle(id, 'rejected', by)
  }
}

function newRef (map) {
  for (;;) {
    const id = randomBytes(3).toString('hex').slice(0, 4)
    if (!map.has(id)) return id
  }
}

export function approvalPrompt (entry, { ttlMin }) {
  const lines = ['🔐 DSH 请求审批']
  if (entry.toolName) lines.push(`操作：${entry.toolName}`)
  if (entry.reason) lines.push(`说明：${String(entry.reason).slice(0, 500)}`)
  lines.push(`回复「同意」或「拒绝」（编号 ${entry.id}；有多条待审批时请带编号，如「同意 ${entry.id}」）。`)
  lines.push(`${ttlMin} 分钟内无回复按拒绝处理；也可以在 DSH App 的「消息通道 → 待审批」里处理。`)
  return lines.join('\n')
}
