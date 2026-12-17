// 个人微信 · 微信 ClawBot（腾讯 iLink Bot 协议）。
// 一手文档（腾讯官方仓库）：https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol_zh_CN.md
// 本文件按该文档实现（未复制其代码），对应的模拟服务器测试见 test/wechat-ilink.test.js。
//
//   绑定   POST get_bot_qrcode?bot_type=3 {local_token_list[, bot_spam_business_data]} → {qrcode, qrcode_img_content}
//          GET  get_qrcode_status?qrcode=…[&verify_code=…]（长轮询 35s；超时/网络错误按 wait 处理）
//               wait / scaned / need_verifycode* / verify_code_blocked / expired / scaned_but_redirect / binded_redirect / confirmed
//               expired 或 verify_code_blocked → 换码，计数 >3 停止
//   收消息 POST getupdates {get_updates_buf}（游标持久化；ret/errcode = -14 → 暂停 1 小时）
//   发消息 POST sendmessage {msg:{to_user_id, client_id, message_type:2, message_state:2, context_token, item_list:[一项]}}
//   媒体   POST getuploadurl → AES-128-ECB 加密 → POST CDN upload → 响应头 x-encrypted-param → sendmessage 引用
//          下载：full_url 优先，否则 <cdn>/download?encrypted_query_param=…；AES-128-ECB 解密
//   输入中 POST getconfig → typing_ticket；POST sendtyping {status:1|2}
//   生命周期 POST msg/notifystart · msg/notifystop
// 平台约束：只支持扫码人本人私聊；回复/推送只在用户最近一次发消息后的 24 小时窗口内（《微信ClawBot功能使用条款》）。
// channel_version 必须以 openclaw-weixin 三段版本号开头（npm latest 2.4.10），本包版本放后缀。
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { ChannelAdapter } from './base.js'
import { aesEcbEncrypt, aesEcbDecrypt, paddedSize, parseIlinkAesKey, sniffMime, isImageMime } from '../core/media.js'

export const ILINK_API = 'https://ilinkai.weixin.qq.com'
export const ILINK_CDN = 'https://novac2c.cdn.weixin.qq.com/c2c'
export const OPENCLAW_WEIXIN_VERSION = '2.4.10'
export const WINDOW_MS = 24 * 3600_000
const PKG_VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version

const ITEM = { TEXT: 1, IMAGE: 2, VOICE: 3, FILE: 4, VIDEO: 5 }
const UPLOAD_MEDIA_TYPE = { image: 1, video: 2, file: 3 }

export class WechatIlinkAdapter extends ChannelAdapter {
  static kind = 'wechat'
  static label = '微信 ClawBot'
  static maturity = 'beta'
  static textLimit = 2000
  static login = 'qr'
  static capabilities = { text: true, image: true, file: true, voice: true, video: true, stream: false, typing: true, proactive: true, group: false, window: '24h' }

  constructor (o) {
    super(o)
    const c = this.config
    this.cdnBase = (c.cdnBase || ILINK_CDN).replace(/\/$/, '')
    this.loginBase = (c.apiBase || ILINK_API).replace(/\/$/, '')
    this.channelVersion = c.channelVersion || `${OPENCLAW_WEIXIN_VERSION}/dsh-mobile-channels-${PKG_VERSION}`
    this.longPollMs = c.longPollMs ?? 35_000
    this.pauseMs = c.pauseMs ?? 3600_000
    this.backoffMin = c.backoffMinMs ?? 1000
    this.backoffMax = c.backoffMaxMs ?? 60_000
    this.windowMs = c.windowMs ?? WINDOW_MS
    this.cursor = c.cursor || ''
    this.ctxTokens = new Map(Object.entries(this.secrets.ctxTokens || {})) // userId → {token, at}
    this.typingTickets = new Map()
    this.running = false
  }

  get base () { return (this.secrets.baseUrl || this.config.apiBase || ILINK_API).replace(/\/$/, '') }

  url (base, p) {
    const u = `${base}${p}`
    const tag = this.config.routeTag
    if (!tag) return u
    return `${u}${u.includes('?') ? '&' : '?'}_cradle_hostname=${String(tag).startsWith('g') ? tag : `g${tag}`}`
  }

  appHeaders () {
    const h = { 'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': String(clientVersion(this.channelVersion)) }
    if (this.config.routeTag) h.SKRouteTag = String(this.config.routeTag)
    return h
  }

  headers (auth = true) {
    return {
      'content-type': 'application/json',
      AuthorizationType: 'ilink_bot_token',
      'X-WECHAT-UIN': Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64'),
      ...this.appHeaders(),
      ...(auth && this.secrets.botToken ? { Authorization: `Bearer ${this.secrets.botToken}` } : {}),
    }
  }

  baseInfo () { return { channel_version: this.channelVersion, bot_agent: `dsh-mobile-channels/${PKG_VERSION}` } }

  /** 鉴权 Bot API：POST + base_info。timeoutMs 到点视为空结果（长轮询语义）由调用方决定。 */
  async api (p, body = {}, { timeoutMs = 15_000, signal } = {}) {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(new Error('timeout')), timeoutMs)
    const onAbort = () => ac.abort(signal.reason)
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      return await this.jsonFetch(this.url(this.base, p), { method: 'POST', headers: this.headers(true), body: { ...body, base_info: this.baseInfo() }, signal: ac.signal })
    } catch (e) {
      if (ac.signal.aborted && !signal?.aborted) throw Object.assign(new Error('timeout'), { code: 'timeout' })
      throw e
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort) }
  }

  // ── 生命周期 ──────────────────────────────────────────────────────────────
  async start () {
    if (!this.secrets.botToken) { this.setState('needs_login', { hint: '用已开通 ClawBot 插件的微信扫码绑定' }); return }
    this.running = true
    this.abort = new AbortController()
    this.setState('connecting')
    this.api('/ilink/bot/msg/notifystart', {}, { timeoutMs: 5000 }).catch((e) => this.log?.warn(this.id, 'notifystart-failed', { error: e }))
    this.loopDone = this.loop()
  }

  async stop () {
    const was = this.running
    this.running = false
    this.abort?.abort()
    if (was && this.secrets.botToken) await this.api('/ilink/bot/msg/notifystop', {}, { timeoutMs: 3000 }).catch(() => {})
    this.flushTokens()
    this.setState('stopped')
  }

  async loop () {
    let backoff = this.backoffMin
    while (this.running) {
      let r
      try {
        r = await this.api('/ilink/bot/getupdates', { get_updates_buf: this.cursor }, { timeoutMs: this.longPollMs + 5000, signal: this.abort.signal })
      } catch (e) {
        if (!this.running) break
        if (e.code === 'timeout') continue // 客户端超时 = 空结果
        if (e.status === 401 || e.status === 403) {
          this.running = false
          this.setState('needs_login', { hint: '微信凭据失效（可能在别处重新扫码绑定了），请重新扫码', error: e.message })
          break
        }
        this.setState('reconnecting', { error: e.message, retryInMs: backoff })
        await this.sleep(backoff)
        backoff = Math.min(backoff * 2, this.backoffMax)
        continue
      }
      const code = r?.ret || r?.errcode || 0
      if (code === -14) {
        this.setState('paused', { hint: '微信侧暂停了该会话（-14），1 小时后自动恢复', resumeAt: Date.now() + this.pauseMs })
        await this.sleep(this.pauseMs)
        continue
      }
      if (code !== 0) {
        this.setState('reconnecting', { error: `getupdates ret=${r?.ret} errcode=${r?.errcode} ${r?.errmsg || ''}`.trim(), retryInMs: backoff })
        await this.sleep(backoff)
        backoff = Math.min(backoff * 2, this.backoffMax)
        continue
      }
      backoff = this.backoffMin
      if (this.state.state !== 'online') this.setState('online', { botId: this.secrets.botId || null })
      if (r.get_updates_buf) {
        this.cursor = r.get_updates_buf
        this.store?.upsertChannel(this.id, { config: { cursor: this.cursor } })
      }
      if (r.longpolling_timeout_ms > 0) this.longPollMs = Math.min(r.longpolling_timeout_ms, 120_000)
      for (const m of r.msgs || []) {
        try { this.onMsg(m) } catch (e) { this.log?.warn(this.id, 'parse-failed', { error: e }) }
      }
    }
  }

  sleep (ms) {
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms)
      this.abort?.signal.addEventListener('abort', () => { clearTimeout(t); resolve() }, { once: true })
    })
  }

  // ── 入站 ──────────────────────────────────────────────────────────────────
  onMsg (m) {
    if (m.message_type !== 1) return // 只要用户消息（2 = Bot 自己）
    if (m.group_id) { this.log?.info(this.id, 'group-ignored', {}); return } // ClawBot 不支持群聊
    const from = m.from_user_id
    let text = ''
    const attachments = []
    for (const it of m.item_list || []) {
      if (it.type === ITEM.TEXT) text += it.text_item?.text || ''
      else if (it.type === ITEM.VOICE) {
        if (it.voice_item?.text) text += it.voice_item.text
        else { text += '[语音]'; if (it.voice_item?.media) attachments.push({ kind: 'voice', name: 'voice.silk', mime: 'audio/silk', fetch: () => this.downloadMedia(it.voice_item.media) }) }
      } else if (it.type === ITEM.IMAGE) {
        attachments.push({ kind: 'image', name: 'image', fetch: () => this.downloadMedia(it.image_item?.media, it.image_item?.aeskey, true) })
      } else if (it.type === ITEM.FILE) {
        attachments.push({ kind: 'file', name: it.file_item?.file_name || 'file', size: Number(it.file_item?.len) || null, fetch: () => this.downloadMedia(it.file_item?.media) })
      } else if (it.type === ITEM.VIDEO) {
        attachments.push({ kind: 'video', name: 'video.mp4', mime: 'video/mp4', fetch: () => this.downloadMedia(it.video_item?.media) })
      }
      if (it.ref_msg && it.type === ITEM.TEXT) { /* 引用内容只读正文，避免把对方旧消息再喂一次 */ }
    }
    if (!text.trim() && attachments.length) text = attachments.map((a) => a.kind === 'image' ? '[图片]' : a.kind === 'file' ? `[文件] ${a.name}` : a.kind === 'video' ? '[视频]' : '[语音]').join(' ')
    if (m.context_token) this.rememberToken(from, m.context_token)
    this.emit('message', {
      id: String(m.message_id ?? m.seq ?? m.client_id ?? randomUUID()),
      chatType: 'p2p',
      chatId: from,
      senderId: from,
      text: text.trim(),
      mentioned: true,
      attachments,
      replyCtx: { userId: from, contextToken: m.context_token || null, at: Date.now() },
      raw: m,
    })
  }

  rememberToken (userId, token) {
    this.ctxTokens.set(userId, { token, at: Date.now() })
    clearTimeout(this.tokenSave)
    this.tokenSave = setTimeout(() => this.flushTokens(), 200)
    this.tokenSave.unref?.()
  }

  flushTokens () {
    clearTimeout(this.tokenSave)
    if (!this.store) return
    const obj = Object.fromEntries(this.ctxTokens)
    this.secrets.ctxTokens = obj
    this.store.setSecret(this.id, { ctxTokens: obj })
  }

  /** 24 小时窗口：最近一次入站时间 + 24h。App 详情页显示它。 */
  windowOf (userId) {
    const t = this.ctxTokens.get(userId)
    if (!t) return { open: false, expiresAt: null }
    const expiresAt = t.at + this.windowMs
    return { open: expiresAt > Date.now(), expiresAt }
  }

  status () {
    const owner = this.secrets.ownerUserId
    return { ...this.state, ...(owner ? { window: this.windowOf(owner) } : {}) }
  }

  async downloadMedia (media, hexKey, isImage = false) {
    if (!media) throw new Error('消息里没有媒体引用')
    const url = media.full_url || `${this.cdnBase}/download?encrypted_query_param=${encodeURIComponent(media.encrypt_query_param || '')}`
    const res = await this.fetch(url)
    if (!res.ok) throw new Error(`微信 CDN 下载失败 HTTP ${res.status}`)
    const buf = Buffer.from(await res.arrayBuffer())
    const key = parseIlinkAesKey({ hex: hexKey, b64: media.aes_key })
    if (!key) {
      if (isImage) return buf // 文档：图片没有密钥时按明文
      throw new Error('媒体缺少 aes_key')
    }
    return aesEcbDecrypt(buf, key)
  }

  // ── 出站 ──────────────────────────────────────────────────────────────────
  /** 选 context_token，并按 24 小时窗口把关。 */
  tokenFor (userId, preferred) {
    const t = this.ctxTokens.get(userId)
    if (!t || Date.now() - t.at > this.windowMs) {
      throw Object.assign(new Error('已超过微信 24 小时回复窗口（或对方从未发过消息），请先在微信里给 ClawBot 发一条消息'), { code: 'window-expired' })
    }
    return preferred || t.token
  }

  async reply (msg, { text }) { return this.sendItem(msg.replyCtx.userId, { type: ITEM.TEXT, text_item: { text } }, msg.replyCtx.contextToken) }

  /** 主动推送：target.userId 缺省 = 绑定的主人。 */
  async send (target, { text }) {
    const userId = target?.userId || target?.openId || this.secrets.ownerUserId
    if (!userId) throw Object.assign(new Error('没有可推送的微信用户（请先扫码绑定）'), { code: 'no-target' })
    return this.sendItem(userId, { type: ITEM.TEXT, text_item: { text } })
  }

  async sendItem (userId, item, contextToken) {
    const token = this.tokenFor(userId, contextToken)
    const r = await this.api('/ilink/bot/sendmessage', {
      msg: { from_user_id: '', to_user_id: userId, client_id: randomUUID(), message_type: 2, message_state: 2, context_token: token, item_list: [item] },
    })
    if (r?.ret && r.ret !== 0) throw Object.assign(new Error(`微信 sendmessage ret=${r.ret} ${r.errmsg || ''}`.trim()), { code: r.ret === -14 ? 'paused' : 'send-failed' })
    return r
  }

  /**
   * 回推图片/文件/视频。media = {kind:'image'|'file'|'video', buffer, name, mime}
   * 走 getuploadurl → AES-128-ECB → CDN POST → x-encrypted-param → sendmessage。
   */
  async sendMedia (msg, media) {
    const userId = msg.replyCtx?.userId || msg.userId
    this.tokenFor(userId) // 先把关窗口，避免白上传
    const kind = media.kind === 'image' || isImageMime(media.mime || sniffMime(media.buffer, media.name)) ? 'image' : media.kind === 'video' ? 'video' : 'file'
    const up = await this.upload(media.buffer, userId, kind)
    const ref = { encrypt_query_param: up.downloadParam, aes_key: Buffer.from(up.aeskeyHex).toString('base64'), encrypt_type: 1 }
    const item = kind === 'image'
      ? { type: ITEM.IMAGE, image_item: { media: ref, mid_size: up.filesize } }
      : kind === 'video'
        ? { type: ITEM.VIDEO, video_item: { media: ref, video_size: up.filesize } }
        : { type: ITEM.FILE, file_item: { media: ref, file_name: media.name || 'file', len: String(up.rawsize) } }
    return this.sendItem(userId, item, msg.replyCtx?.contextToken)
  }

  async upload (buf, toUserId, kind) {
    const filekey = randomBytes(16).toString('hex')
    const key = randomBytes(16)
    const aeskeyHex = key.toString('hex')
    const rawsize = buf.length
    const filesize = paddedSize(rawsize)
    const r = await this.api('/ilink/bot/getuploadurl', {
      filekey, media_type: UPLOAD_MEDIA_TYPE[kind], to_user_id: toUserId, rawsize,
      rawfilemd5: createHash('md5').update(buf).digest('hex'), filesize, no_need_thumb: true, aeskey: aeskeyHex,
    })
    const target = r?.upload_full_url?.trim() || (r?.upload_param ? `${this.cdnBase}/upload?encrypted_query_param=${encodeURIComponent(r.upload_param)}&filekey=${encodeURIComponent(filekey)}` : null)
    if (!target) throw new Error('getuploadurl 没有返回上传地址')
    const cipher = aesEcbEncrypt(buf, key)
    let lastErr
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await this.fetch(target, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: cipher })
        if (res.status >= 400 && res.status < 500) throw Object.assign(new Error(`CDN 上传被拒 HTTP ${res.status} ${res.headers.get('x-error-message') || ''}`.trim()), { fatal: true })
        if (res.status !== 200) throw new Error(`CDN 上传失败 HTTP ${res.status}`)
        const downloadParam = res.headers.get('x-encrypted-param')
        if (!downloadParam) throw new Error('CDN 响应缺少 x-encrypted-param')
        return { downloadParam, aeskeyHex, rawsize, filesize, filekey }
      } catch (e) {
        lastErr = e
        if (e.fatal) throw e
      }
    }
    throw lastErr
  }

  /** 「正在输入」：getconfig 拿 typing_ticket（缓存 10 分钟）再 sendtyping。失败不影响主流程。 */
  async typing (msg, on) {
    const userId = msg.replyCtx?.userId
    if (!userId) return
    try {
      let t = this.typingTickets.get(userId)
      if (!t || Date.now() - t.at > 600_000) {
        const r = await this.api('/ilink/bot/getconfig', { ilink_user_id: userId, context_token: msg.replyCtx.contextToken || undefined }, { timeoutMs: 5000 })
        if (!r?.typing_ticket) return
        t = { ticket: r.typing_ticket, at: Date.now() }
        this.typingTickets.set(userId, t)
      }
      await this.api('/ilink/bot/sendtyping', { ilink_user_id: userId, typing_ticket: t.ticket, status: on ? 1 : 2 }, { timeoutMs: 5000 })
    } catch (e) { this.log?.info(this.id, 'typing-failed', { error: e }) }
  }

  // ── 扫码绑定 + PIN ─────────────────────────────────────────────────────────
  /**
   * 开始扫码。返回给 App 的 login：
   *   {state, qrContent, url, expiresAt, refreshes, hint}
   *   qrContent = get_bot_qrcode 的 qrcode_img_content（App 本地画成二维码；它本身可能是 URL）。
   * state：waiting → scanned → (needs_pin → scanned) → confirmed；expired / error / already_bound 终止。
   */
  async login () {
    this.cancelLogin()
    const ac = new AbortController()
    this.loginAbort = ac
    this._login = { state: 'starting', refreshes: 0 }
    this.pin = null
    const deadline = Date.now() + (this.config.loginTimeoutMs ?? 480_000)
    const qr = await this.fetchQr()
    this._login = { state: 'waiting', qrContent: qr.qrcode_img_content, url: qr.qrcode_img_content, expiresAt: deadline, refreshes: 0, hint: '用手机微信扫码，并在微信里确认' }
    this.pollLogin(qr.qrcode, ac.signal, deadline).catch((e) => { if (!ac.signal.aborted) this._login = { ...this._login, state: 'error', error: e.message } })
    return this.loginStatus()
  }

  loginStatus () {
    const l = this._login || { state: 'idle' }
    return { ...l }
  }

  /** App 输入手机微信上显示的数字。下一次轮询带上 verify_code。 */
  submitPin (pin) {
    if (!this._login || !['needs_pin', 'pin_submitted', 'scanned', 'waiting'].includes(this._login.state)) throw Object.assign(new Error('当前没有等待 PIN 的扫码'), { code: 'no-pending-login' })
    const p = String(pin || '').trim()
    if (!/^\d{4,8}$/.test(p)) throw Object.assign(new Error('PIN 应为 4–8 位数字'), { code: 'bad-pin' })
    this.pin = p
    this._login = { ...this._login, state: 'pin_submitted', hint: '已提交，等待微信确认' }
    this.wakeLogin?.()
    return this.loginStatus()
  }

  cancelLogin () {
    this.loginAbort?.abort()
    this.loginAbort = null
    if (this._login && !['confirmed', 'expired', 'error', 'already_bound'].includes(this._login.state)) this._login = { state: 'cancelled' }
  }

  async fetchQr () {
    const body = { local_token_list: this.secrets.botToken ? [this.secrets.botToken] : [] }
    if (this.config.verifyPin) body.bot_spam_business_data = Buffer.from(JSON.stringify({ verify_pin: 1 })).toString('base64')
    const r = await this.jsonFetch(this.url(this.loginBase, '/ilink/bot/get_bot_qrcode?bot_type=3'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', AuthorizationType: 'ilink_bot_token', 'X-WECHAT-UIN': Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64'), ...this.appHeaders() },
      body,
    })
    if (!r?.qrcode) throw new Error(`get_bot_qrcode 没有返回二维码 ${r?.errmsg || ''}`.trim())
    return r
  }

  async pollLogin (qrcode, signal, deadline) {
    let host = this.loginBase
    let pinSent = null
    const pollMs = this.config.qrPollTimeoutMs ?? 35_000
    while (!signal.aborted) {
      if (Date.now() > deadline) { this._login = { state: 'expired', hint: '扫码超时，请重新开始' }; return }
      let s
      const ac = new AbortController()
      const onAbort = () => ac.abort()
      signal.addEventListener('abort', onAbort, { once: true })
      // PIN 提交后立刻发下一次轮询，而不是等当前 35 秒长轮询结束。
      this.wakeLogin = () => ac.abort()
      const timer = setTimeout(() => ac.abort(), pollMs)
      const usePin = this.pin
      try {
        const q = `qrcode=${encodeURIComponent(qrcode)}${usePin ? `&verify_code=${encodeURIComponent(usePin)}` : ''}`
        s = await this.jsonFetch(this.url(host, `/ilink/bot/get_qrcode_status?${q}`), { method: 'GET', headers: this.appHeaders(), signal: ac.signal })
      } catch { s = { status: 'wait' } } finally { clearTimeout(timer); signal.removeEventListener('abort', onAbort); this.wakeLogin = null }
      if (signal.aborted) return
      if (usePin) pinSent = usePin
      const st = String(s?.status || 'wait')
      if (st === 'wait') {
        // 真服务端是长轮询；这里只防「立即返回 wait / 网络错误」时空转。刚提交 PIN 的不等。
        if (!(this.pin && this.pin !== usePin)) await sleepPlain(this.config.qrIdleMs ?? 500)
        continue
      }
      if (st.includes('need_verifycode')) {
        const wrong = !!pinSent
        this.pin = null; pinSent = null
        this._login = { ...this._login, state: 'needs_pin', hint: wrong ? '数字不对，请重新输入手机微信上显示的数字' : '请输入手机微信上显示的数字' }
        // 等 App 提交 PIN（submitPin 会唤醒）；最多等一个轮询周期再查一次状态。
        await new Promise((resolve) => {
          const t = setTimeout(resolve, pollMs)
          this.wakeLogin = () => { clearTimeout(t); resolve() }
          signal.addEventListener('abort', () => { clearTimeout(t); resolve() }, { once: true })
        })
        this.wakeLogin = null
        continue
      }
      if (st === 'scaned') {
        this.pin = null; pinSent = null
        this._login = { ...this._login, state: 'scanned', hint: '已扫码，请在手机微信上确认' }
        continue
      }
      if (st === 'scaned_but_redirect') { if (s.redirect_host) host = `${this.config.redirectScheme || 'https'}://${s.redirect_host}`; continue }
      if (st === 'expired' || st === 'verify_code_blocked') {
        const n = (this._login.refreshes || 0) + 1
        this.pin = null; pinSent = null
        if (n > 3) { this._login = { state: 'expired', refreshes: n, hint: st === 'expired' ? '二维码多次过期，请稍后重新开始' : '数字错误次数过多，请稍后重新开始' }; return }
        const qr = await this.fetchQr()
        qrcode = qr.qrcode
        host = this.loginBase
        this._login = { ...this._login, state: 'waiting', qrContent: qr.qrcode_img_content, url: qr.qrcode_img_content, refreshes: n, hint: st === 'expired' ? '二维码已过期，已自动换新码' : '数字错误次数过多，已换新码' }
        continue
      }
      if (st === 'binded_redirect') {
        this._login = this.secrets.botToken
          ? { state: 'confirmed', hint: '这个微信已绑定到本宿主，沿用现有凭据' }
          : { state: 'already_bound', hint: '这个微信已绑定到别的宿主，平台不再签发新凭证；请先在那边解绑' }
        return
      }
      if (st === 'confirmed') {
        const sec = { botToken: s.bot_token, botId: s.ilink_bot_id, baseUrl: s.baseurl || ILINK_API, ownerUserId: s.ilink_user_id || null }
        Object.assign(this.secrets, sec)
        this.emit('credentials', sec)
        if (s.ilink_user_id) this.emit('owner', s.ilink_user_id) // 扫码人即主人
        this._login = { state: 'confirmed', hint: '绑定成功' }
        this.emit('login-confirmed', sec)
        return
      }
      this.log?.info(this.id, 'qr-status-unknown', { status: st })
    }
  }
}

/** iLink-App-ClientVersion：0x00MMNNPP 的十进制。 */
export function clientVersion (v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/i.exec(String(v))
  if (!m) return 0
  return ((Number(m[1]) & 0xff) << 16) | ((Number(m[2]) & 0xff) << 8) | (Number(m[3]) & 0xff)
}

const sleepPlain = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
