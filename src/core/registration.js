// 让 DSH 移动端插件「看见」本插件声明的数据服务（package.json → dshMobileDataServices）。
//
// 移动端插件（dsh-mobile-plugin）只扫**它自己所在 profile** 的 node_modules 来登记第三方服务
// （运行时快照 dshMobilePluginRuntime.status().profileNodeModules）。本插件如果装在另一个 profile
// （例如按旧说明装进了 web，而 DSH 实际跑的是 mobile / desktop profile），或经 --patch 从别处挂进来，
// App 经 /api/mobile/v1/extension/data 访问时就会得到 404 service-unknown。
//
// 这里在本插件已被加载的前提下做「自登记」：在移动端插件扫描的那个 node_modules 里放一个指向本包的
// 符号链接（Windows 用 junction）。移动端插件每次请求都重新扫目录，所以链接一建好立刻生效、不用重启。
// 只做这一件事：不改别的包、不写 package.json；那个目录里已经有同名包（正常安装）就什么都不动。
//
// 纯 Node，无 cordis 依赖；测试可以注入 getRuntime / pkgDir。
import fs from 'node:fs'
import path from 'node:path'

/** 运行时快照里移动端插件扫描的目录；拿不到返回 null。 */
export function mobileScanRoot (getRuntime) {
  try {
    const runtime = typeof getRuntime === 'function' ? getRuntime() : null
    const status = runtime && typeof runtime.status === 'function' ? runtime.status() : null
    const nm = status && typeof status.profileNodeModules === 'string' ? status.profileNodeModules : null
    return nm || null
  } catch {
    return null
  }
}

/** node_modules 的上一层是 profile 目录；目录名就是 profile 名（DSH_HOME/profiles/<name>/node_modules）。 */
export function profileNameOf (nodeModulesDir) {
  if (!nodeModulesDir) return null
  const profileDir = path.dirname(nodeModulesDir)
  return path.basename(path.dirname(profileDir)) === 'profiles' ? path.basename(profileDir) : null
}

function readManifest (dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) } catch { return null }
}

function realOrSelf (p) { try { return fs.realpathSync(p) } catch { return p } }

/**
 * 检查一次，必要时建链接。返回：
 *   { state: 'no-runtime' }                         移动端插件没加载，或它是「源码树直挂」（没有外壳运行时，任何第三方服务都登记不了）
 *   { state: 'installed', scanRoot, profile, version, self }  扫描目录里本来就装着本包（self=是不是同一份）
 *   { state: 'linked', scanRoot, profile, link }    这次新建了链接
 *   { state: 'link-failed', scanRoot, profile, error }
 */
export function ensureRegistered ({ getRuntime, pkgDir, name = 'dsh-mobile-channels', platform = process.platform } = {}) {
  const scanRoot = mobileScanRoot(getRuntime)
  if (!scanRoot) return { state: 'no-runtime' }
  const profile = profileNameOf(scanRoot)
  const target = path.join(scanRoot, name)
  const existing = readManifest(target)
  if (existing && existing.name === name) {
    return { state: 'installed', scanRoot, profile, version: existing.version || null, self: realOrSelf(target) === realOrSelf(pkgDir) }
  }
  try {
    // 坏掉的旧链接（指向已删除的目录）先摘掉；真实目录 / 别的包一律不动。
    let st = null
    try { st = fs.lstatSync(target) } catch {}
    if (st) {
      if (!st.isSymbolicLink()) return { state: 'link-failed', scanRoot, profile, error: `${target} 已存在且不是本插件` }
      fs.unlinkSync(target)
    }
    fs.mkdirSync(scanRoot, { recursive: true })
    fs.symlinkSync(realOrSelf(pkgDir), target, platform === 'win32' ? 'junction' : 'dir')
    return { state: 'linked', scanRoot, profile, link: target }
  } catch (e) {
    return { state: 'link-failed', scanRoot, profile, error: e?.message || String(e) }
  }
}

/**
 * 移动端插件可能比本插件晚加载：按退避重试几次，登记上（installed / linked）就停。
 * 返回 { current(): 最近一次结果, stop() }。
 */
export function startRegistration ({ getRuntime, pkgDir, name, log, delays = [0, 1000, 3000, 10000, 30000, 60000, 180000], schedule = setTimeout, cancel = clearTimeout } = {}) {
  let last = { state: 'pending' }
  let timer = null
  let stopped = false
  let i = 0
  const step = () => {
    timer = null
    if (stopped) return
    const r = ensureRegistered({ getRuntime, pkgDir, name })
    const changed = r.state !== last.state
    last = r
    if (changed && log) {
      if (r.state === 'linked') log.info?.(null, 'registered-link', { scanRoot: r.scanRoot, profile: r.profile })
      else if (r.state === 'link-failed') log.error?.(null, 'register-failed', { scanRoot: r.scanRoot, error: r.error })
    }
    if (r.state === 'installed' || r.state === 'linked') return
    i += 1
    if (i < delays.length) timer = schedule(step, delays[i])
    else if (r.state === 'no-runtime' && log) log.warn?.(null, 'register-no-runtime', { hint: '移动端插件未加载或为源码树直挂（无外壳），无法登记数据服务' })
  }
  timer = schedule(step, delays[0])
  return {
    current: () => last,
    stop: () => { stopped = true; if (timer) cancel(timer) },
  }
}
