// 谁能驱动 DSH：默认 fail-closed（pairing）。
//   pairing   —— 只有 ownerIds + allow 里的人能用；陌生人私聊发送当前配对码即加入 allow（码用一次即废）。
//   allowlist —— 只认名单，不接受配对码（名单由 App 管理页维护）。
//   open      —— 任何人（App 上要红字提示：等于把这台电脑的 agent 交给所有能找到机器人的人）。
//   disabled  —— 私聊全部忽略。
// 群聊：groupMode = 'mention'（必须 @ 机器人，且发言人在名单内）| 'off'。
import { newPairCode } from './util.js'

export const PAIR_TTL_MS = 30 * 60 * 1000

export function decide (channel, msg) {
  const a = channel.access || {}
  const sender = String(msg.senderId || '')
  if (!sender) return { allow: false, reason: 'no-sender' }
  const known = (a.ownerIds || []).includes(sender) || (a.allow || []).includes(sender)

  if (msg.chatType === 'group') {
    if ((a.groupMode || 'mention') === 'off') return { allow: false, reason: 'group-off', silent: true }
    if (!msg.mentioned) return { allow: false, reason: 'not-mentioned', silent: true }
    if (a.mode === 'open' || known) return { allow: true }
    return { allow: false, reason: 'group-sender-not-allowed', silent: true }
  }

  switch (a.mode || 'pairing') {
    case 'disabled': return { allow: false, reason: 'dm-disabled', silent: true }
    case 'open': return { allow: true }
    case 'allowlist': return known ? { allow: true } : { allow: false, reason: 'not-in-allowlist' }
    case 'pairing':
    default: {
      if (known) return { allow: true }
      const code = channel.pair?.code
      const fresh = code && (!channel.pair.expiresAt || channel.pair.expiresAt > Date.now())
      const text = String(msg.text || '').trim().replace(/^\/pair\s+/i, '')
      if (fresh && text === code) return { allow: false, pair: true, reason: 'paired' }
      return { allow: false, reason: 'not-paired' }
    }
  }
}

/** 生成/轮换配对码；单通道同一时刻只有一个有效码。 */
export function issuePairCode (store, channelId, ttlMs = PAIR_TTL_MS) {
  const pair = { code: newPairCode(), expiresAt: Date.now() + ttlMs }
  store.upsertChannel(channelId, { pair })
  return pair
}

/** 配对成功：发言人进 allow，码作废（第一个配对的人同时成为 owner，若 owner 为空）。 */
export function acceptPair (store, channelId, senderId, senderName) {
  const ch = store.channel(channelId)
  const access = { ...ch.access }
  access.allow = Array.from(new Set([...(access.allow || []), senderId]))
  if (!access.ownerIds || access.ownerIds.length === 0) access.ownerIds = [senderId]
  access.names = { ...(access.names || {}), [senderId]: senderName || access.names?.[senderId] || null }
  store.upsertChannel(channelId, { access, pair: null })
}
