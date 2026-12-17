// 第三方/官方插件探测。目前只有 QQ：腾讯官方 @tencent-connect/dsh-qqbot。
// 信息来源（按可靠性）：
//   1) 运行时：ctx.get('loader').entries() —— 与 DSH 自己的 pluginInventory 同源（entry.options.name / disabled / fiber.state）
//   2) 磁盘：profile 目录 package.json 的 dependencies + node_modules/<pkg>/package.json 的版本
// 不读取、不返回任何凭据，只报告 appId 是否已配置。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { QQBOT_PACKAGE } from '../adapters/qq.js'

const FIBER_PHASE = { 0: 'pending', 1: 'loading', 2: 'active', 3: 'failed', 4: null, 5: 'unloading' }

export function dshHome (env = process.env) { return env.DSH_HOME || path.join(os.homedir(), '.dsh') }

/** 找 profile 目录：显式配置 > ctx.baseUrl > $DSH_HOME/profiles/<web|desktop|…> 里装了该包的那个。 */
export function profileDirs ({ ctx, profileDir, env = process.env } = {}) {
  const dirs = []
  if (profileDir) dirs.push(profileDir)
  try {
    const b = ctx?.baseUrl
    if (b) dirs.push(typeof b === 'string' && b.startsWith('file:') ? fileURLToPath(b) : String(b))
  } catch {}
  const root = path.join(dshHome(env), 'profiles')
  try { for (const d of fs.readdirSync(root)) dirs.push(path.join(root, d)) } catch {}
  return [...new Set(dirs.map((d) => d.replace(/\/$/, '')))]
}

function readJson (f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return null } }

export function detectQqbot ({ ctx = null, profileDir = null, env = process.env, profileName = 'web', runningProfile = null } = {}) {
  const out = {
    id: 'qqbot',
    package: QQBOT_PACKAGE,
    installed: false,
    version: null,
    profile: null,
    loaded: false,
    enabled: false,
    phase: null,
    configured: null,
    diagnostic: null,
    runtimeChecked: false, // true = 读到了 DSH loader（结果可信）；false = 只看了磁盘
    source: [],
  }
  // 1) 运行时
  try {
    const loader = ctx?.get?.('loader') || ctx?.loader
    const entries = loader?.entries ? [...loader.entries()] : []
    if (loader?.entries) out.runtimeChecked = true
    const e = entries.find((x) => x?.options?.name === QQBOT_PACKAGE)
    if (e) {
      out.loaded = true
      out.installed = true
      out.enabled = !e.disabled
      out.phase = e.fiber ? (FIBER_PHASE[e.fiber.state] ?? null) : null
      const cfg = e.options?.config || {}
      const fromEnv = (v, k) => (v && v !== '__FROM_ENV__') || !!env[k]
      out.configured = fromEnv(cfg.appId, 'QQBOT_APPID') && fromEnv(cfg.appSecret, 'QQBOT_SECRET')
      out.source.push('loader')
    }
  } catch (e) { out.diagnostic = `loader: ${e.message}` }
  // 2) 磁盘
  const dirs = profileDirs({ ctx, profileDir, env })
  if (runningProfile) dirs.sort((a, b) => (path.basename(b) === runningProfile) - (path.basename(a) === runningProfile))
  for (const dir of dirs) {
    const pkg = readJson(path.join(dir, 'package.json'))
    const dep = pkg?.dependencies?.[QQBOT_PACKAGE] || pkg?.devDependencies?.[QQBOT_PACKAGE]
    const mod = readJson(path.join(dir, 'node_modules', ...QQBOT_PACKAGE.split('/'), 'package.json'))
    if (dep || mod) {
      out.installed = true
      out.version = mod?.version || out.version
      out.profile = path.basename(dir)
      out.source.push('profile')
      break
    }
  }
  out.runningProfile = runningProfile
  // 装在了别的 profile、当前 DSH 没加载：命令指向当前 DSH 用的 profile。
  const profile = (out.installed && !out.loaded && runningProfile) ? runningProfile : (out.profile || runningProfile || profileName)
  out.state = !out.installed ? 'not-installed' : !out.loaded ? 'installed-not-loaded' : !out.enabled ? 'disabled' : out.phase === 'failed' ? 'failed' : out.configured === false ? 'needs-config' : out.phase === 'active' ? 'active' : (out.phase || 'unknown')
  out.install = {
    command: `dsh plugin --profile ${profile} add ${QQBOT_PACKAGE}`,
    commandMirror: `dsh plugin --profile ${profile} add ${QQBOT_PACKAGE} --registry https://registry.npmmirror.com`,
    script: 'curl -fsSL https://raw.githubusercontent.com/tencent-connect/dsh-qqbot/main/install.sh | sh',
    then: '重启 DSH；然后在 App「消息通道 → QQ」里扫码绑定，或填 QQ 开放平台（q.qq.com）机器人的 AppID / AppSecret（保存后官方插件自动重载）',
    docs: 'https://github.com/tencent-connect/dsh-qqbot',
    platform: 'https://q.qq.com',
  }
  out.hint = {
    'not-installed': '未安装官方 QQ 插件，复制下方命令在电脑端执行后重启 DSH',
    'installed-not-loaded': '已安装但当前 DSH 进程没加载，重启 DSH',
    disabled: '已安装但被禁用，在 DSH 插件管理里启用',
    failed: '官方插件加载失败，查看 DSH 日志',
    'needs-config': '已加载，但还没配置 AppID / AppSecret',
    active: '官方 QQ 插件运行中',
  }[out.state] || null
  return out
}
