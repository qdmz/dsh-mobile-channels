#!/usr/bin/env bash
# dsh-mobile-channels 一键安装（以「运行 DSH 的那个用户」执行，不需要 root）
#
#   curl -fsSL https://raw.githubusercontent.com/qdmz/dsh-mobile-channels/main/install.sh | bash
#   curl -fsSL …/install.sh | bash -s -- --daemon            # 另装 systemd --user 守护进程（只绑 127.0.0.1）
#
# 选项：
#   --profile <name>      DSH profile（默认 web；桌面版用 desktop，需先打开过一次桌面版并完全退出）
#   --version <x.y.z>     安装的版本（默认 0.2.0）
#   --from <spec>         自定义来源：本地 .tgz 路径、.tgz 的 URL，或 git URL（默认 GitHub Release 里的 tgz）
#   --daemon              守护进程形态：通道长连接跑在 systemd --user 服务里，DSH 插件只开会话桥
#   --port <n>            守护进程管理口（默认 18790，只绑 127.0.0.1）
#   --dsh-port <n>        DSH web 端口（默认 3080，守护进程经它的会话桥进会话）
#   --telegram-proxy <u>  守护进程形态下 Telegram 默认出站代理（http://… / socks5h://…），写进守护进程 env；
#                         嵌入模式请在 App 的 Telegram 通道里填「代理」
#   --uninstall           卸载（保留状态目录）
#   -h, --help
set -euo pipefail

REPO="qdmz/dsh-mobile-channels"
PKG="dsh-mobile-channels"
VERSION="0.2.0"
PROFILE="web"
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
    -h|--help) sed -n '2,20p' "$0" 2>/dev/null || true; exit 0 ;;
    *) die "未知参数：$1（--help 查看用法）" ;;
  esac
  shift
done

[ "$(id -u)" = "0" ] && [ -z "${DSH_CHANNELS_ALLOW_ROOT:-}" ] && die "请用运行 DSH 的普通用户执行（不要 sudo）。插件装在该用户的 DSH profile 里。"

TGZ_URL="https://github.com/${REPO}/releases/download/v${VERSION}/${PKG}-${VERSION}.tgz"
SPEC="${FROM:-$TGZ_URL}"
DSH_HOME_DIR="${DSH_HOME:-$HOME/.dsh}"
PROFILE_DIR="$DSH_HOME_DIR/profiles/$PROFILE"
PATCH_FILE="$PROFILE_DIR/cordis.patch.yml"
APP_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/dsh-mobile-channels/app"
CONF_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/dsh-mobile-channels"
STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/dsh-mobile-channels"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
MARK_BEGIN="# >>> dsh-mobile-channels (install.sh) >>>"
MARK_END="# <<< dsh-mobile-channels (install.sh) <<<"

command -v node >/dev/null || die "没找到 node（需要 Node.js ≥ 22）"
node -e 'process.exit(Number(process.versions.node.split(".")[0])>=22?0:1)' || die "需要 Node.js ≥ 22，当前 $(node -v)"
command -v dsh >/dev/null || die "没找到 dsh 命令。先安装 DSH：npm i -g @deepseek-ai/dsh（或把 dsh 所在目录加进 PATH）"
command -v pnpm >/dev/null || die "dsh plugin 依赖 pnpm：npm i -g pnpm（无 root 可先 npm config set prefix ~/.local）"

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
  say "卸载插件（profile: $PROFILE）"
  dsh plugin --profile "$PROFILE" remove "$PKG" || true
  strip_patch
  if command -v systemctl >/dev/null && [ -f "$UNIT_DIR/dsh-mobile-channels.service" ]; then
    systemctl --user disable --now dsh-mobile-channels 2>/dev/null || true
    rm -f "$UNIT_DIR/dsh-mobile-channels.service"; systemctl --user daemon-reload 2>/dev/null || true
  fi
  rm -rf "$APP_DIR"
  say "已卸载。状态目录保留：$DSH_HOME_DIR/dsh-mobile-channels、$STATE_DIR（不需要可手动删除）。重启 DSH 生效。"
  exit 0
fi

say "DSH: $(dsh --version 2>/dev/null || echo 未知)  用户: $(id -un)  profile: $PROFILE"
say "安装来源：$SPEC"
# 较新的 pnpm（实测 12.x）默认 strict-dep-builds：飞书 SDK 依赖 protobufjs 的构建脚本被忽略时会报 ERR_PNPM_IGNORED_BUILDS，
# 导致 dsh 不把插件登记进 profile bundles。protobufjs 的脚本不是必需的，这里关掉严格检查。
dsh plugin --profile "$PROFILE" add "$SPEC" --config.strict-dep-builds=false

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
  write_bridge_patch "$BRIDGE_TOKEN" "$ADMIN_TOKEN"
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

say "完成。请重启 DSH（例如重新运行 dsh web）让插件生效。"
say "然后在手机 DSH App「消息通道」里添加飞书 / 企业微信 / 微信 ClawBot / 钉钉 / Telegram（中国大陆服务器的 Telegram 要填代理）；QQ 请装腾讯官方插件：dsh plugin --profile $PROFILE add @tencent-connect/dsh-qqbot"
