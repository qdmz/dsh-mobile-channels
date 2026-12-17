// 调用腾讯官方 QQ 插件 @tencent-connect/dsh-qqbot 自己的配置 RPC（不改它、不自己写它的配置文件）。
//
// 官方插件在 DSH 宿主的共享连接通道上注册了三个 POST 端点（宿主负责来源围栏与登录态）：
//   /api/dsh-qqbot/bind     bind.state / bind.refresh / bind.manual {appId, appSecret} / bind.unbind
//   /api/dsh-qqbot/config   config.get / config.set（白名单字段；凭据只能走 bind.*）
//   /api/dsh-qqbot/account  pair.status / pair.issue / pair.end / pair.manual / pair.rename / pair.revoke
// 信封：{ type:'client-request', rpcId, method:'dsh-qqbot/<端点>', payload:{ method, payload } }
//   →   { type:'server-response', rpcId, result:{ ok, value | error:{code,message} } }
// 凭据写入官方插件「自己所在 profile」的 cordis.patch.yml 并触发热重载，所以无论它装在 web 还是 mobile，
// 只要被当前 DSH 加载就能配置；不需要重启。
import http from 'node:http'
import { randomUUID } from 'node:crypto'

export const QQ_ENDPOINTS = {
  bind: new Set(['bind.state', 'bind.refresh', 'bind.manual', 'bind.unbind']),
  config: new Set(['config.get', 'config.set', 'model.options']),
  account: new Set(['pair.status', 'pair.issue', 'pair.end', 'pair.manual', 'pair.rename', 'pair.revoke']),
}

/** 发一次 RPC。返回 { ok:true, value } | { ok:false, error:{ code, message }, httpStatus? }。不抛错。 */
export function callQqbot ({ port, cookie, endpoint, method, payload = {}, timeoutMs = 15000, host = '127.0.0.1' }) {
  if (!QQ_ENDPOINTS[endpoint]?.has(method)) return Promise.resolve({ ok: false, error: { code: 'qqbot/method-not-allowed', message: `不允许的方法 ${endpoint}/${method}` } })
  const rpcId = randomUUID()
  const body = JSON.stringify({ type: 'client-request', rpcId, method: `dsh-qqbot/${endpoint}`, payload: { method, payload } })
  return new Promise((resolve) => {
    const req = http.request({
      host, port, method: 'POST', path: `/api/dsh-qqbot/${endpoint}`, timeout: timeoutMs,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), host: `127.0.0.1:${port}`, ...(cookie ? { cookie } : {}) },
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        if (res.statusCode === 404) return resolve({ ok: false, httpStatus: 404, error: { code: 'qqbot/not-loaded', message: '当前 DSH 没有加载官方 QQ 插件（或版本太旧，没有配置接口）' } })
        if (res.statusCode === 401 || res.statusCode === 403) return resolve({ ok: false, httpStatus: res.statusCode, error: { code: 'qqbot/unauthorized', message: `DSH 拒绝了配置请求（HTTP ${res.statusCode}）` } })
        let j = null
        try { j = JSON.parse(text) } catch {}
        const result = j?.result
        if (!result || typeof result !== 'object') return resolve({ ok: false, httpStatus: res.statusCode, error: { code: 'qqbot/bad-response', message: `官方插件返回了无法识别的结果（HTTP ${res.statusCode}）` } })
        if (result.ok) return resolve({ ok: true, value: result.value })
        resolve({ ok: false, error: { code: result.error?.code || 'qqbot/error', message: result.error?.message || '官方插件返回错误' } })
      })
    })
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', (e) => resolve({ ok: false, error: { code: 'qqbot/unreachable', message: e.message } }))
    req.end(body)
  })
}

/** 从任何返回值里剔掉凭据字段（官方插件本身就不回 appSecret，这里再兜一层）。 */
export function stripSecrets (v) {
  if (Array.isArray(v)) return v.map(stripSecrets)
  if (!v || typeof v !== 'object') return v
  const out = {}
  for (const [k, val] of Object.entries(v)) {
    if (/secret|token|password/i.test(k) && k !== 'accessRevision') continue
    out[k] = stripSecrets(val)
  }
  return out
}
