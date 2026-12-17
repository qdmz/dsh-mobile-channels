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
#   --version <x.y.z>     安装的版本（默认 0.2.2）
#   --from <spec>         自定义来源：本地 .tgz 路径、.tgz 的 URL，或 git URL（默认 GitHub Release 里的 tgz）
#   --daemon              守护进程形态：通道长连接跑在 systemd --user 服务里，DSH 插件只开会话桥
#   --port <n>            守护进程管理口（默认 18790，只绑 127.0.0.1）
#   --dsh-port <n>        DSH web 端口（默认 3080，守护进程经它的会话桥进会话）
#   --telegram-proxy <u>  守护进程形态下 Telegram 默认出站代理（http://… / socks5h://…），写进守护进程 env；
#                         嵌入模式请在 App 的 Telegram 通道里填「代理」
#   --uninstall           卸载（默认从所有装过本插件的 profile 卸掉，并删掉自登记链接；保留状态目录）
#   --dry-run             只打印检测结果和将执行的命令
#   -h, --help
set -euo pipefail

REPO="qdmz/dsh-mobile-channels"
PKG="dsh-mobile-channels"
VERSION="0.2.2"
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
    -h|--help) sed -n '2,24p' "$0" 2>/dev/null || true; exit 0 ;;
    *) die "未知参数：$1（--help 查看用法）" ;;
  esac
  shift
done

[ "$(id -u)" = "0" ] && [ -z "${DSH_CHANNELS_ALLOW_ROOT:-}" ] && die "请用运行 DSH 的普通用户执行（不要 sudo）。插件装在该用户的 DSH profile 里。"

TGZ_URL="https://github.com/${REPO}/releases/download/v${VERSION}/${PKG}-${VERSION}.tgz"
SPEC="${FROM:-$TGZ_URL}"
DSH_HOME_DIR="${DSH_HOME:-$HOME/.dsh}"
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
# 移动端插件以「源码树直挂」（不在任何 profile 里）方式运行：这时它没有外壳运行时，任何第三方数据服务都登记不了。
mobile_outside_profile() {
  command -v ps >/dev/null || return 0
  ps -eo args= 2>/dev/null | grep -E 'dsh-mobile-plugin/host\.js' | grep -v '/profiles/[^/ ]*/node_modules/dsh-mobile-plugin/' | head -n 1 || true
}
uniq_lines() { awk 'NF && !seen[$0]++'; }

if [ "$PROFILE" = "auto" ]; then
  WITH_MOBILE="$(profiles_with dsh-mobile-plugin | uniq_lines)"
  RUNNING="$(running_profiles | uniq_lines)"
  TARGETS="$(printf '%s\n%s\n' "$WITH_MOBILE" "$RUNNING" | uniq_lines)"
  say "DSH 数据目录：$DSH_HOME_DIR"
  say "装了 dsh-mobile-plugin 的 profile：$( [ -n "$WITH_MOBILE" ] && echo $WITH_MOBILE | tr ' ' ',' || echo 无)"
  say "正在运行的 DSH 用的 profile：$( [ -n "$RUNNING" ] && echo $RUNNING | tr ' ' ',' || echo 未检测到)"
  OUTSIDE="$(mobile_outside_profile)"
  if [ -n "$OUTSIDE" ]; then
    say "注意：发现移动端插件以源码树方式运行（$OUTSIDE）。这种方式没有插件外壳，App 访问任何第三方服务都会是 service-unknown。"
    say "      请先把它装进 profile：dsh plugin --profile mobile add dsh-mobile-plugin，再用 profile 里的那份启动。"
  fi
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

say "完成。请重启 DSH（用你平时启动它的那条命令，例如 dsh web / 移动宿主服务）让插件生效，然后在 App「消息通道」点「重新检测」。"
say "仍显示 service-unknown？见 README「排错」一节（https://github.com/$REPO#排错）。"
say "然后在手机 DSH App「消息通道」里添加飞书 / 企业微信 / 微信 ClawBot / 钉钉 / Telegram（中国大陆服务器的 Telegram 要填代理）；QQ 用腾讯官方插件（dsh plugin --profile $PROFILE add @tencent-connect/dsh-qqbot），装好后在 App「消息通道 → QQ 机器人」扫码或填 AppID 绑定"
