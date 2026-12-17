#!/usr/bin/env bash
# dsh-mobile-channels 一键安装（以「运行 DSH 的那个用户」执行，不需要 root）
#
#   curl -fsSL https://raw.githubusercontent.com/qdmz/dsh-mobile-channels/main/install.sh | bash
#   curl -fsSL …/install.sh | bash -s -- --daemon            # 另装 systemd --user 守护进程（只绑 127.0.0.1）
#
# 选项：
#   --profile <name>      装进哪个 DSH profile；可用逗号写多个（web,mobile）。默认 auto：
#                         自动找出装了 dsh-mobile-plugin 的 profile（DSH_HOME/profiles/*）以及正在运行的 DSH 用的 profile，
#                         全部装上；一个都找不到才退回 web。桌面版 profile 是 desktop（需先完全退出桌面版）
#   --version <x.y.z>     安装的版本（默认 0.2.3）
#   --from <spec>         自定义来源：本地 .tgz 路径、.tgz 的 URL，或 git URL（默认 GitHub Release 里的 tgz）
#   --daemon              守护进程形态：通道长连接跑在 systemd --user 服务里，DSH 插件只开会话桥
#   --port <n>            守护进程管理口（默认 18790，只绑 127.0.0.1）
#   --dsh-port <n>        DSH web 端口（默认 3080，守护进程经它的会话桥进会话）
#   --telegram-proxy <u>  守护进程形态下 Telegram 默认出站代理（http://… / socks5h://…），写进守护进程 env；
#                         嵌入模式请在 App 的 Telegram 通道里填「代理」
#   --uninstall           卸载（默认从所有装过本插件的 profile 卸掉，并删掉自登记链接；保留状态目录）
#   --dry-run             只打印检测结果和将执行的命令
#
# 移动宿主在 profile 外运行（例如 /opt/dsh-mobile/host.js + systemd 服务 dsh-host）时：脚本读宿主进程 / systemd 单元的
# DSH_MOBILE_PROFILE_NODE_MODULES、DSH_MOBILE_PROFILE、DSH_HOME，装进宿主真正加载、且移动端插件扫描的那个 profile；
# 没设 DSH_MOBILE_PROFILE_NODE_MODULES 时打印一条 systemd drop-in 修复命令（脚本不改系统服务）。重复运行是幂等的。
#   -h, --help
set -euo pipefail

REPO="qdmz/dsh-mobile-channels"
PKG="dsh-mobile-channels"
VERSION="0.2.3"
PROFILE="auto"
DRY=0
FROM=""
DAEMON=0
PORT=18790
DSH_PORT=3080
UNINSTALL=0
TG_PROXY=""

say() { printf '\033[1;36m[dsh-mobile-channels]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[dsh-mobile-channels] %s\033[0m\n' "$*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --profile) PROFILE="$2"; shift ;;
    --profile=*) PROFILE="${1#*=}" ;;
    --version) VERSION="$2"; shift ;;
    --version=*) VERSION="${1#*=}" ;;
    --from) FROM="$2"; shift ;;
    --from=*) FROM="${1#*=}" ;;
    --daemon) DAEMON=1 ;;
    --port) PORT="$2"; shift ;;
    --port=*) PORT="${1#*=}" ;;
    --dsh-port) DSH_PORT="$2"; shift ;;
    --dsh-port=*) DSH_PORT="${1#*=}" ;;
    --telegram-proxy) TG_PROXY="$2"; shift ;;
    --telegram-proxy=*) TG_PROXY="${1#*=}" ;;
    --uninstall) UNINSTALL=1 ;;
    --dry-run) DRY=1 ;;
    -h|--help) sed -n '2,28p' "$0" 2>/dev/null || true; exit 0 ;;
    *) die "未知参数：$1（--help 查看用法）" ;;
  esac
  shift
done


TGZ_URL="https://github.com/${REPO}/releases/download/v${VERSION}/${PKG}-${VERSION}.tgz"
SPEC="${FROM:-$TGZ_URL}"
DSH_HOME_DIR="${DSH_HOME:-$HOME/.dsh}"
DSH_HOME_FROM_ENV="${DSH_HOME:+1}"
PROFILES_ROOT="$DSH_HOME_DIR/profiles"
PROFILE_DIR=""; PATCH_FILE=""   # 由 use_profile 设置
use_profile() { PROFILE_DIR="$PROFILES_ROOT/$1"; PATCH_FILE="$PROFILE_DIR/cordis.patch.yml"; }
APP_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/dsh-mobile-channels/app"
CONF_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/dsh-mobile-channels"
STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/dsh-mobile-channels"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
MARK_BEGIN="# >>> dsh-mobile-channels (install.sh) >>>"
MARK_END="# <<< dsh-mobile-channels (install.sh) <<<"

command -v node >/dev/null || die "没找到 node（需要 Node.js ≥ 22）"
[ "$DRY" = "1" ] || node -e 'process.exit(Number(process.versions.node.split(".")[0])>=22?0:1)' || die "需要 Node.js ≥ 22，当前 $(node -v)"
[ "$DRY" = "1" ] || command -v dsh >/dev/null || die "没找到 dsh 命令。先安装 DSH：npm i -g @deepseek-ai/dsh（或把 dsh 所在目录加进 PATH）"
[ "$DRY" = "1" ] || command -v pnpm >/dev/null || die "dsh plugin 依赖 pnpm：npm i -g pnpm（无 root 可先 npm config set prefix ~/.local）"

run() { if [ "$DRY" = "1" ]; then printf '  (dry-run) %s\n' "$*"; else "$@"; fi; }

# ── profile 检测 ──
# 移动端插件（dsh-mobile-plugin）只在「它自己所在 profile 的 node_modules」里找第三方插件声明的数据服务，
# 所以本插件必须和它装在同一个 profile，App 才不会报 404 service-unknown。
profiles_with() {  # $1 = 包名 → 每行一个 profile 名
  [ -d "$PROFILES_ROOT" ] || return 0
  for d in "$PROFILES_ROOT"/*/; do
    d="${d%/}"; [ -f "$d/node_modules/$1/package.json" ] && basename "$d"
  done
  return 0
}
profiles_declaring() {  # 在 package.json 依赖里写了 $1 的 profile
  [ -d "$PROFILES_ROOT" ] || return 0
  for d in "$PROFILES_ROOT"/*/; do
    d="${d%/}"; [ -f "$d/package.json" ] && grep -q "\"$1\"" "$d/package.json" && basename "$d"
  done
  return 0
}
# 正在运行的 DSH 进程用的 profile：dsh <name> / dsh --profile <name> / 移动宿主 host.js（DSH_MOBILE_PROFILE，默认 mobile）。
running_profiles() {
  command -v ps >/dev/null || return 0
  ps -eo args= 2>/dev/null | node -e '
    const fs = require("fs"); const path = require("path")
    const root = process.argv[1]; const out = new Set()
    const known = (n) => n && /^[A-Za-z0-9._-]+$/.test(n) && fs.existsSync(path.join(root, n))
    for (const line of fs.readFileSync(0, "utf8").split("\n")) {
      const a = line.trim().split(/\s+/)
      const i = a.findIndex((x) => /(^|\/)dsh$/.test(x) || /@deepseek-ai\/dsh\/lib\/bin\.js$/.test(x))
      if (i >= 0 && a[i + 1] !== "plugin") {
        const p = a.indexOf("--profile", i)
        const name = p > 0 ? a[p + 1] : (a.slice(i + 1).find((x) => !x.startsWith("-")) || "")
        if (known(name)) out.add(name)
      }
      if (a.some((x) => /dsh-mobile-plugin\/host\.js$/.test(x))) {
        const hit = line.match(/\/profiles\/([^/\s]+)\/node_modules\/dsh-mobile-plugin\/host\.js/)
        if (hit && known(hit[1])) out.add(hit[1]); else if (known("mobile")) out.add("mobile")
      }
    }
    process.stdout.write([...out].join("\n"))
  ' "$PROFILES_ROOT" 2>/dev/null || true
}
uniq_lines() { awk 'NF && !seen[$0]++'; }

# ── 移动宿主（dsh-mobile-plugin 的 host.js）检测 ──
# 典型布局：
#   a) profile 里的移动端插件：~/.dsh/profiles/mobile/node_modules/dsh-mobile-plugin/host.js
#   b) 移动端插件放在 profile 外（例如 /opt/dsh-mobile/host.js，systemd 服务 dsh-host），
#      并用环境变量 DSH_MOBILE_PROFILE_NODE_MODULES=<DSH_HOME>/profiles/<名字>/node_modules 告诉它去哪个目录找第三方服务。
#      这时本插件必须装进那个 profile；没设这个变量时它只扫自己包外面的目录，App 会一直 service-unknown。
# 信息来源：/proc/<pid>/cmdline + cwd + environ（同用户可读）、/proc/<pid>/cgroup 里的 systemd 单元、
#           systemctl show <单元> -p Environment / EnvironmentFiles（读不到进程环境时），以及本 shell 自己的环境变量。
# 输出「键<TAB>值」行：HOST（每个宿主一行描述）、TARGET <home>|<profile>、LINKDIR <目录>、UNIT <单元>|<system|user>、
#                       NEEDENV <单元或 pid>|<建议的 DSH_MOBILE_PROFILE_NODE_MODULES>、ROOTHOST 1、RUNNING <profile>
detect_hosts() {
  node - "$DSH_HOME_DIR" "${DSH_CHANNELS_PROC_ROOT:-/proc}" "${DSH_CHANNELS_SYSTEMCTL:-systemctl}" <<'JS' 2>/dev/null || true
const fs = require('fs'); const path = require('path'); const cp = require('child_process')
const [defHome, procRoot, systemctl] = process.argv.slice(2)
const out = []; const emit = (k, v) => out.push(`${k}\t${v}`)
const read = (f) => { try { return fs.readFileSync(f, 'utf8') } catch { return null } }
const pkgName = (dir) => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).name } catch { return null } }
const parseEnvText = (t, into) => {   // systemd Environment= 值：空格分隔，可带引号
  if (!t) return into
  for (const m of t.matchAll(/(?:"([^"]*)"|'([^']*)'|(\S+))/g)) {
    const kv = m[1] ?? m[2] ?? m[3]; const i = kv.indexOf('=')
    if (i > 0) into[kv.slice(0, i)] = kv.slice(i + 1)
  }
  return into
}
const parseEnvFile = (t, into) => {
  if (!t) return into
  for (const line of t.split('\n')) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/)
    if (m) into[m[1]] = m[2].trim().replace(/^(['"])(.*)\1$/, '$2')
  }
  return into
}
const sysShow = (unit, scope, prop) => {
  try {
    const args = [...(scope === 'user' ? ['--user'] : []), 'show', unit, '-p', prop, '--value']
    return cp.execFileSync(systemctl, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 4000 }).trim()
  } catch { return '' }
}
const unitEnv = (unit, scope) => {
  const env = parseEnvText(sysShow(unit, scope, 'Environment'), {})
  for (const line of sysShow(unit, scope, 'EnvironmentFiles').split('\n')) {
    const f = line.trim().split(/\s+\(/)[0]; if (f) parseEnvFile(read(f), env)
  }
  return env
}
const profileOf = (nm) => {   // <home>/profiles/<name>/node_modules → [home, name]
  if (!nm) return null
  const n = path.resolve(nm).replace(/\/+$/, '')
  if (path.basename(n) !== 'node_modules') return null
  const pdir = path.dirname(n)
  if (path.basename(path.dirname(pdir)) !== 'profiles') return null
  return [path.dirname(path.dirname(pdir)), path.basename(pdir)]
}
const hosts = []; const running = new Set()
let pids = []
try { pids = fs.readdirSync(procRoot).filter((x) => /^\d+$/.test(x)) } catch {}
for (const pid of pids) {
  const raw = read(path.join(procRoot, pid, 'cmdline')); if (!raw) continue
  const args = raw.split('\0').filter(Boolean); if (!args.length) continue
  let cwd = null; try { cwd = fs.readlinkSync(path.join(procRoot, pid, 'cwd')) } catch {}
  const env = parseEnvFile(null, {})
  const envRaw = read(path.join(procRoot, pid, 'environ'))
  const envReadable = envRaw !== null
  if (envRaw) for (const kv of envRaw.split('\0')) { const i = kv.indexOf('='); if (i > 0) env[kv.slice(0, i)] = kv.slice(i + 1) }
  // dsh CLI：dsh <profile> / dsh --profile <name>
  const ci = args.findIndex((x) => /(^|\/)dsh$/.test(x) || /@deepseek-ai\/dsh\/lib\/bin\.js$/.test(x))
  if (ci >= 0 && args[ci + 1] !== 'plugin') {
    const p = args.indexOf('--profile', ci)
    const name = p > 0 ? args[p + 1] : (args.slice(ci + 1).find((x) => !x.startsWith('-')) || '')
    const home = env.DSH_HOME || defHome
    if (/^[A-Za-z0-9._-]+$/.test(name) && fs.existsSync(path.join(home, 'profiles', name))) running.add(`${home}|${name}`)
  }
  // 移动宿主：某个参数是 host.js，且它所在包的 package.json 名为 dsh-mobile-plugin
  for (const a of args) {
    if (!/(^|\/)host\.(c|m)?js$/.test(a)) continue
    const abs = path.isAbsolute(a) ? a : (cwd ? path.resolve(cwd, a) : null)
    const dir = abs ? path.dirname(abs) : null
    if (!(dir && pkgName(dir) === 'dsh-mobile-plugin') && !/dsh-mobile-plugin\/host\.(c|m)?js$/.test(a)) continue
    const cg = read(path.join(procRoot, pid, 'cgroup')) || ''
    const um = cg.match(/\/user@\d+\.service\/(?:[^\n]*\/)?([^/\n]+\.service)/) || null
    const sm = um ? null : cg.match(/\/system\.slice\/(?:[^\n]*\/)?([^/\n]+\.service)/)
    const unit = um ? um[1] : sm ? sm[1] : null
    const scope = um ? 'user' : 'system'
    let e = env; let envSource = envReadable ? 'process' : null
    if (!envReadable && unit) { e = unitEnv(unit, scope); envSource = 'systemd' }
    const st = read(path.join(procRoot, pid, 'status')) || ''
    const uid = (st.match(/^Uid:\s+(\d+)/m) || [])[1] ?? null
    hosts.push({ pid, dir: dir || path.dirname(a), unit, scope, envSource, uid, env: e })
    break
  }
}
// 没找到进程时也看一眼常见单元名（服务停着 / /proc 不可读的平台）
if (!hosts.length) {
  for (const [unit, scope] of [['dsh-host.service', 'system'], ['dsh-host.service', 'user'], ['dsh-mobile.service', 'system'], ['dsh-mobile.service', 'user']]) {
    const exec = sysShow(unit, scope, 'ExecStart'); if (!exec || !/host\.(c|m)?js/.test(exec)) continue
    const m = exec.match(/path=(\S+)/) ; const argv = exec.match(/argv\[\]=([^;]*)/)
    const hostArg = ((argv && argv[1]) || '').split(/\s+/).find((x) => /host\.(c|m)?js$/.test(x)) || (m && m[1]) || ''
    hosts.push({ pid: null, dir: hostArg ? path.dirname(hostArg) : '?', unit, scope, envSource: 'systemd', uid: null, env: unitEnv(unit, scope) })
    break
  }
}
const self = process.env.DSH_MOBILE_PROFILE_NODE_MODULES
for (const h of hosts) {
  const home = h.env.DSH_HOME || (h.uid === '0' ? '/root/.dsh' : defHome)
  const prof = h.env.DSH_MOBILE_PROFILE || 'mobile'
  const nm = h.env.DSH_MOBILE_PROFILE_NODE_MODULES || null
  const inProfile = /\/profiles\/[^/]+\/node_modules\/dsh-mobile-plugin$/.test(path.resolve(h.dir)) || /\/\.pnpm\//.test(h.dir)
  emit('HOST', `pid ${h.pid ?? '-'}${h.unit ? `，服务 ${h.unit}${h.scope === 'user' ? '（--user）' : ''}` : ''}，目录 ${h.dir}${nm ? `，DSH_MOBILE_PROFILE_NODE_MODULES=${nm}` : ''}${h.envSource === 'systemd' ? '（取自 systemd 配置）' : h.envSource ? '' : '（读不到进程环境）'}`)
  if (h.unit) emit('UNIT', `${h.unit}|${h.scope}`)
  if (h.uid === '0') emit('ROOTHOST', '1')
  const pr = profileOf(nm)
  if (pr) emit('TARGET', `${pr[0]}|${pr[1]}`)
  else if (nm) { emit('TARGET', `${home}|${prof}`); emit('LINKDIR', path.resolve(nm)) }   // 自定义扫描目录：装进 profile，再在扫描目录放链接
  else {
    emit('TARGET', `${home}|${prof}`)       // 宿主加载的 profile（DSH_MOBILE_PROFILE，默认 mobile）
    if (!inProfile) emit('NEEDENV', `${h.unit || 'pid ' + h.pid}|${path.join(home, 'profiles', prof, 'node_modules')}`)
  }
}
if (self) { const pr = profileOf(self); if (pr) emit('TARGET', `${pr[0]}|${pr[1]}`); else emit('LINKDIR', path.resolve(self)) }
for (const r of running) emit('RUNNING', r)
process.stdout.write(out.join('\n') + (out.length ? '\n' : ''))
JS
}
pick() { printf '%s\n' "$DETECT" | awk -F '\t' -v k="$1" '$1 == k { print $2 }' | uniq_lines; }

DETECT="$(detect_hosts)"
LINK_DIRS="$(pick LINKDIR)"
HOST_UNITS="$(pick UNIT)"
NEED_ENV="$(pick NEEDENV)"
if [ -n "$(pick HOST)" ]; then
  say "检测到移动宿主（dsh-mobile-plugin）："
  pick HOST | while IFS= read -r l; do say "  · $l"; done
fi
# 宿主用的 DSH_HOME 与本 shell 不同（例如服务设了 DSH_HOME）：跟随宿主（没显式设 DSH_HOME 时）。
HOST_HOMES="$( (pick TARGET; pick RUNNING) | cut -d'|' -f1 | uniq_lines)"
if [ -z "$DSH_HOME_FROM_ENV" ] && [ "$(printf '%s\n' "$HOST_HOMES" | grep -c .)" = "1" ] && [ "$HOST_HOMES" != "$DSH_HOME_DIR" ]; then
  say "宿主使用的 DSH 数据目录是 $HOST_HOMES（不是 $DSH_HOME_DIR），按宿主的来。"
  DSH_HOME_DIR="$HOST_HOMES"; PROFILES_ROOT="$DSH_HOME_DIR/profiles"; export DSH_HOME="$DSH_HOME_DIR"
fi

if [ "$(id -u)" = "0" ] && [ -z "${DSH_CHANNELS_ALLOW_ROOT:-}" ] && [ -z "$(pick ROOTHOST)" ]; then
  die "请用运行 DSH 的普通用户执行（不要 sudo）。插件装在该用户的 DSH profile 里。（宿主确实以 root 运行时可加 DSH_CHANNELS_ALLOW_ROOT=1）"
fi
if [ "$(id -u)" != "0" ] && [ -n "$(pick ROOTHOST)" ]; then
  say "注意：移动宿主以 root 运行，它的 profile 在 root 的 DSH 数据目录里；若下面安装报权限错误，请用 sudo -E bash 重跑（脚本会自动放行 root）。"
fi

if [ "$PROFILE" = "auto" ]; then
  WITH_MOBILE="$(profiles_with dsh-mobile-plugin | uniq_lines)"
  FROM_HOSTS="$( (pick TARGET; pick RUNNING) | awk -F'|' -v h="$DSH_HOME_DIR" '$1 == h { print $2 }' | uniq_lines)"
  if [ -d "${DSH_CHANNELS_PROC_ROOT:-/proc}/1" ]; then PS_RUNNING=""; else PS_RUNNING="$(running_profiles)"; fi   # 没有 /proc 的平台才退回 ps
  RUNNING="$(printf '%s\n%s\n' "$PS_RUNNING" "$FROM_HOSTS" | uniq_lines)"
  TARGETS="$(printf '%s\n%s\n' "$FROM_HOSTS" "$WITH_MOBILE" | uniq_lines)"
  TARGETS="$(printf '%s\n%s\n' "$TARGETS" "$RUNNING" | uniq_lines)"
  say "DSH 数据目录：$DSH_HOME_DIR"
  say "装了 dsh-mobile-plugin 的 profile：$( [ -n "$WITH_MOBILE" ] && echo $WITH_MOBILE | tr ' ' ',' || echo 无)"
  say "正在运行的 DSH / 移动宿主用的 profile：$( [ -n "$RUNNING" ] && echo $RUNNING | tr ' ' ',' || echo 未检测到)"
  if [ -z "$TARGETS" ]; then
    TARGETS="web"
    say "没检测到移动端插件所在的 profile，按默认装进 web。若你的 DSH 用别的 profile，请加 --profile <名字> 重跑。"
  fi
else
  TARGETS="$(printf '%s\n' "$PROFILE" | tr ',' '\n' | uniq_lines)"
fi
for p in $TARGETS; do
  case "$p" in *[!A-Za-z0-9._-]*|"") die "非法的 profile 名：$p" ;; esac
done
FIRST_PROFILE="$(printf '%s\n' $TARGETS | head -n 1)"

# 去掉 profile 补丁里本脚本写入的段落。
strip_patch() {
  [ -f "$PATCH_FILE" ] || return 0
  node - "$PATCH_FILE" "$MARK_BEGIN" "$MARK_END" <<'JS'
const fs = require('fs'); const [f, b, e] = process.argv.slice(2)
let s = fs.readFileSync(f, 'utf8'); const i = s.indexOf(b); const j = s.indexOf(e)
if (i >= 0 && j > i) { s = s.slice(0, i) + s.slice(j + e.length).replace(/^\n/, ''); if (!s.replace(/#.*$/gm, '').trim()) s += '[]\n'; fs.writeFileSync(f, s) }
JS
}

# 往 profile 补丁写「本插件切到 bridge 模式」的覆盖条目（id 定向覆盖 config）。
write_bridge_patch() {
  local bt="$1" at="$2"
  mkdir -p "$PROFILE_DIR"; [ -f "$PATCH_FILE" ] || printf '[]\n' > "$PATCH_FILE"
  strip_patch
  node - "$PATCH_FILE" "$MARK_BEGIN" "$MARK_END" "$bt" "$at" "$PORT" <<'JS'
const fs = require('fs'); const [f, b, e, bt, at, port] = process.argv.slice(2)
let s = fs.readFileSync(f, 'utf8')
const block = `${b}\n- id: dsh-mobile-channels\n  config:\n    mode: bridge\n    bridgeToken: ${bt}\n    daemonUrl: http://127.0.0.1:${port}\n    daemonToken: ${at}\n${e}\n`
const body = s.replace(/#.*$/gm, '').trim()
if (body === '[]' || body === '') s = s.replace(/^\s*\[\]\s*$/m, '') + block
else if (body.startsWith('[')) { console.error('profile 补丁是单行数组写法，无法自动追加；请手动加入：\n' + block); process.exit(3) }
else s = s.replace(/\n*$/, '\n') + block
fs.writeFileSync(f, s, { mode: 0o600 })
JS
}

if [ "$UNINSTALL" = "1" ]; then
  if [ "$PROFILE" = "auto" ]; then UN_TARGETS="$(printf '%s\n%s\n' "$(profiles_declaring "$PKG")" "$(profiles_with "$PKG")" | uniq_lines)"; else UN_TARGETS="$TARGETS"; fi
  for p in $UN_TARGETS; do
    use_profile "$p"
    if [ -L "$PROFILE_DIR/node_modules/$PKG" ]; then
      say "删除自登记链接（profile: $p）"; run rm -f "$PROFILE_DIR/node_modules/$PKG"
    else
      say "卸载插件（profile: $p）"; run dsh plugin --profile "$p" remove "$PKG" || true
    fi
    [ "$DRY" = "1" ] || strip_patch
  done
  for d in $LINK_DIRS; do [ -L "$d/$PKG" ] && { say "删除扫描目录里的链接 $d/$PKG"; run rm -f "$d/$PKG"; }; done
  # 其它 profile 里本插件运行时自建的链接
  if [ -d "$PROFILES_ROOT" ]; then
    for l in "$PROFILES_ROOT"/*/node_modules/"$PKG"; do [ -L "$l" ] && { say "删除自登记链接 $l"; run rm -f "$l"; }; done
  fi
  if command -v systemctl >/dev/null && [ -f "$UNIT_DIR/dsh-mobile-channels.service" ]; then
    run systemctl --user disable --now dsh-mobile-channels 2>/dev/null || true
    run rm -f "$UNIT_DIR/dsh-mobile-channels.service"; run systemctl --user daemon-reload 2>/dev/null || true
  fi
  run rm -rf "$APP_DIR"
  say "已卸载。状态目录保留：$DSH_HOME_DIR/dsh-mobile-channels、$STATE_DIR（不需要可手动删除）。重启 DSH 生效。"
  exit 0
fi

say "DSH: $( [ "$DRY" = "1" ] && echo dry-run || dsh --version 2>/dev/null || echo 未知)  用户: $(id -un)  目标 profile: $(echo $TARGETS | tr ' ' ',')"
say "安装来源：$SPEC"
FAILED=""
for p in $TARGETS; do
  use_profile "$p"
  # 运行时自登记留下的链接会挡住正式安装：先摘掉（只摘链接，不碰真实目录）。
  [ -L "$PROFILE_DIR/node_modules/$PKG" ] && run rm -f "$PROFILE_DIR/node_modules/$PKG"
  say "安装到 profile: $p"
  # 较新的 pnpm（实测 12.x）默认 strict-dep-builds：飞书 SDK 依赖 protobufjs 的构建脚本被忽略时会报 ERR_PNPM_IGNORED_BUILDS，
  # 导致 dsh 不把插件登记进 profile bundles。protobufjs 的脚本不是必需的，这里关掉严格检查。
  run dsh plugin --profile "$p" add "$SPEC" --config.strict-dep-builds=false || { FAILED="$FAILED $p"; continue; }
  if [ "$DRY" != "1" ]; then
    if [ -f "$PROFILE_DIR/node_modules/$PKG/package.json" ] && grep -q "\"$PKG\"" "$PROFILE_DIR/package.json"; then
      say "  ✓ $p：已装 $(node -p "require('$PROFILE_DIR/node_modules/$PKG/package.json').version" 2>/dev/null)，已写入 profile bundles"
    else
      FAILED="$FAILED $p"; say "  ✗ $p：安装后没在 node_modules / package.json 里找到插件"
    fi
  fi
done
# 已手工修过的宿主：profile 补丁里另有一行手写的 insert（不在本脚本的标记段里）会和 bundle 再挂一次。
# 不替用户改文件，只提示；插件自身的单实例锁保证同一进程里即使挂两次也只有一个实例连 IM。
for p in $TARGETS; do
  use_profile "$p"; [ -f "$PATCH_FILE" ] || continue
  if node -e '
    const s = require("fs").readFileSync(process.argv[1], "utf8"); const b = process.argv[2], e = process.argv[3]
    const i = s.indexOf(b), j = s.indexOf(e); const rest = i >= 0 && j > i ? s.slice(0, i) + s.slice(j) : s
    process.exit(/^\s*-?\s*(id|name):\s*[^\n]*dsh-mobile-channels/m.test(rest.replace(/#.*$/gm, "")) && /insert/.test(rest) ? 0 : 1)
  ' "$PATCH_FILE" "$MARK_BEGIN" "$MARK_END" 2>/dev/null; then
    say "注意：$PATCH_FILE 里有手写的 dsh-mobile-channels 条目（可能是之前手工修复留下的）。"
    say "      插件现在已通过 profile bundles 加载；若那是一条 insert，建议删掉它，免得同一个插件被挂两次（不删也只会有一个实例运行通道）。"
  fi
done
[ -n "$FAILED" ] && die "这些 profile 安装失败：$FAILED（看上面 pnpm 的报错；常见是网络或 pnpm 版本问题）"
# 装进了不带移动端插件、也没在运行的 profile（例如按 0.2.0 的旧说明装进了 web）：无害（同一时刻只有一个 DSH 进程会跑通道），提示一下。
if [ "$PROFILE" = "auto" ]; then
  for p in $(profiles_with "$PKG"); do
    printf '%s\n' $TARGETS | grep -qx "$p" && continue
    say "提示：profile $p 里也装着本插件（不是移动端插件所在的 profile）。不影响使用；不需要可执行：dsh plugin --profile $p remove $PKG"
  done
fi
PROFILE="$FIRST_PROFILE"; use_profile "$PROFILE"

# 移动宿主用 DSH_MOBILE_PROFILE_NODE_MODULES 指到了一个不是 profile 的目录：在那里放一个指向已装插件的链接，
# 移动端插件每次请求都重扫该目录，链接即时生效（与插件运行时的自登记相同；已有真实目录则不动）。
for d in $LINK_DIRS; do
  [ -f "$d/$PKG/package.json" ] && [ ! -L "$d/$PKG" ] && { say "扫描目录 $d 里已有 $PKG（真实目录），不动它"; continue; }
  say "在移动宿主的扫描目录放链接：$d/$PKG → $PROFILE_DIR/node_modules/$PKG"
  run mkdir -p "$d"; run ln -sfn "$PROFILE_DIR/node_modules/$PKG" "$d/$PKG" || say "  ✗ 建链接失败（权限？）——可手动执行：ln -sfn $PROFILE_DIR/node_modules/$PKG $d/$PKG"
done

# 移动宿主在 profile 外运行、又没设 DSH_MOBILE_PROFILE_NODE_MODULES：插件会被加载，但移动端插件看不见它（App 显示 service-unknown）。
# 本脚本不改系统服务（不需要 root），只给出确切的修复命令；已经设好的（比如之前手工加过）会被识别，不会重复提示。
if [ -n "$NEED_ENV" ]; then
  printf '%s
' "$NEED_ENV" | while IFS='|' read -r who nm; do
    say "注意：移动宿主（$who）在 profile 外运行，且没设 DSH_MOBILE_PROFILE_NODE_MODULES，App 会找不到本插件（service-unknown）。"
    case "$who" in
      *.service)
        say "  修复（一次即可，之后升级不用再做）："
        say "    sudo mkdir -p /etc/systemd/system/$who.d"
        say "    printf '[Service]\\nEnvironment=DSH_MOBILE_PROFILE_NODE_MODULES=$nm\\n' | sudo tee /etc/systemd/system/$who.d/dsh-channels.conf"
        say "    sudo systemctl daemon-reload && sudo systemctl restart ${who%.service}"
        say "  （用户级服务把路径换成 ~/.config/systemd/user/$who.d/ 并去掉 sudo、加 --user）" ;;
      *) say "  修复：启动移动宿主前 export DSH_MOBILE_PROFILE_NODE_MODULES=$nm" ;;
    esac
  done
fi
[ "$DRY" = "1" ] && { say "dry-run 结束（未做任何改动）"; exit 0; }

if [ "$DAEMON" = "1" ]; then
  say "守护进程形态：管理口 127.0.0.1:$PORT"
  rand() { node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("base64url"))'; }
  BRIDGE_TOKEN="$(rand)"; ADMIN_TOKEN="$(rand)"
  TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
  case "$SPEC" in
    http*://*.tgz|http*://*.tar.gz) curl -fsSL "$SPEC" -o "$TMP/pkg.tgz" ;;
    *.tgz|*.tar.gz) cp "$SPEC" "$TMP/pkg.tgz" ;;
    *) (cd "$TMP" && npm pack "$SPEC" --silent >/dev/null && mv ./*.tgz pkg.tgz) ;;
  esac
  rm -rf "$APP_DIR"; mkdir -p "$APP_DIR"
  tar xzf "$TMP/pkg.tgz" -C "$APP_DIR" --strip-components=1
  (cd "$APP_DIR" && npm install --omit=dev --no-audit --no-fund --silent) || say "可选依赖（飞书 SDK）安装失败，飞书通道将不可用，其余不受影响"
  mkdir -p "$CONF_DIR" "$STATE_DIR"; chmod 700 "$CONF_DIR" "$STATE_DIR"
  # 重跑（升级）时保留之前写过的 Telegram 代理，除非这次显式给了 --telegram-proxy。
  if [ -z "$TG_PROXY" ] && [ -f "$CONF_DIR/env" ]; then TG_PROXY="$(sed -n 's/^DSH_CHANNELS_TELEGRAM_PROXY=//p' "$CONF_DIR/env" | tail -n 1)"; fi
  umask 077
  cat > "$CONF_DIR/env" <<ENV
DSH_CHANNELS_ADMIN_TOKEN=$ADMIN_TOKEN
DSH_CHANNELS_BRIDGE_TOKEN=$BRIDGE_TOKEN
DSH_CHANNELS_PORT=$PORT
DSH_CHANNELS_HOME=$STATE_DIR
DSH_BRIDGE_URL=http://127.0.0.1:$DSH_PORT/api/dsh-channels/bridge/v1
ENV
  [ -n "$TG_PROXY" ] && printf 'DSH_CHANNELS_TELEGRAM_PROXY=%s\n' "$TG_PROXY" >> "$CONF_DIR/env"
  umask 022
  for p in $TARGETS; do use_profile "$p"; write_bridge_patch "$BRIDGE_TOKEN" "$ADMIN_TOKEN"; done; use_profile "$PROFILE"
  if command -v systemctl >/dev/null && systemctl --user show-environment >/dev/null 2>&1; then
    mkdir -p "$UNIT_DIR"
    sed -e "s#@APP_DIR@#$APP_DIR#g" -e "s#@ENV_FILE@#$CONF_DIR/env#g" -e "s#@NODE@#$(command -v node)#g" \
      "$APP_DIR/deploy/dsh-mobile-channels.user.service" > "$UNIT_DIR/dsh-mobile-channels.service"
    systemctl --user daemon-reload
    systemctl --user enable --now dsh-mobile-channels
    say "已启动 systemd --user 服务 dsh-mobile-channels。想在未登录时也运行：loginctl enable-linger $(id -un)（这一步可能要管理员执行）"
  else
    say "没有可用的 systemd --user。手动启动：set -a; . $CONF_DIR/env; set +a; nohup node $APP_DIR/src/daemon.js >> $STATE_DIR/daemon.log 2>&1 &"
  fi
fi

RESTART_HINT=""
for u in $HOST_UNITS; do
  n="${u%%|*}"; n="${n%.service}"
  case "$u" in *"|user") RESTART_HINT="$RESTART_HINT systemctl --user restart $n；" ;; *) RESTART_HINT="$RESTART_HINT sudo systemctl restart $n；" ;; esac
done
if [ -n "$RESTART_HINT" ]; then
  say "完成。请重启移动宿主让插件生效：$RESTART_HINT 然后在 App「消息通道」下拉刷新 / 点「重新检测」。"
else
  say "完成。请重启 DSH（用你平时启动它的那条命令，例如 dsh web / 移动宿主服务）让插件生效，然后在 App「消息通道」点「重新检测」。"
fi
say "仍显示 service-unknown？见 README「排错」一节（https://github.com/$REPO#排错）。"
say "然后在手机 DSH App「消息通道」里添加飞书 / 企业微信 / 微信 ClawBot / 钉钉 / Telegram（中国大陆服务器的 Telegram 要填代理）；QQ 用腾讯官方插件（dsh plugin --profile $PROFILE add @tencent-connect/dsh-qqbot），装好后在 App「消息通道 → QQ 机器人」扫码或填 AppID 绑定"
