# dsh-mobile-channels

[中文](README.md) · MIT · DSH plugin · Node.js ≥ 22 · no root needed

Bridges **WeCom smart bots, Feishu/Lark, WeChat ClawBot, DingTalk and Telegram** into DeepSeek Harness (DSH) sessions and pushes replies
(including images and files) back to the chat. When DSH needs approval for a tool call, reply **同意 (approve)** or **拒绝 (reject)** in the chat (Telegram: tap the button).
QQ is handled by Tencent's official plugin `@tencent-connect/dsh-qqbot`; this plugin only detects and reports it.
The DSH mobile app manages channels (QR login, pairing codes, allowlists, sessions, logs, pending approvals) through the mobile plugin's existing encrypted channel.

> Only **official** integrations are used (WeCom smart-bot long connection, Feishu self-built app long connection, Tencent's official WeChat ClawBot plugin / iLink, DingTalk Stream mode, Telegram Bot API long polling).
> No unofficial personal-WeChat automation. All connections are outbound: **no public IP, domain or certificate required**. Telegram needs an outbound proxy on servers in mainland China (see below).

## Features

| Channel | Status | How | Receive | Send |
| --- | --- | --- | --- | --- |
| WeCom smart bot | stable | Official long connection `wss://openws.work.weixin.qq.com` (Bot ID + Secret, or create by QR) | text / image / mixed / voice-to-text / file / video | native streaming bubble, Markdown, image, file |
| Feishu / Lark | stable | Self-built app + official SDK long connection (App ID + Secret, or one-scan app creation) | text / post / image / file / audio / video | post Markdown, image, file |
| WeChat ClawBot (iLink) | beta | Tencent's official ClawBot plugin, QR bind, HTTP long poll | private text / image / voice (with transcript) / file / video | text, image, file, within a 24 h window |
| DingTalk internal-app bot | beta | Official Stream mode long connection (AppKey + AppSecret) | private / group @: text / rich text / image; private also file / voice (with ASR text) / video | Markdown (sessionWebhook, robot OpenAPI after it expires), image, file |
| Telegram | beta | Bot API long polling `getUpdates` (@BotFather token), HTTP / SOCKS5 outbound proxy | private / group: text / photo / file / voice / video (≤20 MB) | Markdown→HTML, photo (≤10 MB), file (≤50 MB), approval buttons |
| QQ bot | external | Use the official `@tencent-connect/dsh-qqbot`; this plugin reports install/load state and the install command | — | — |
| Tencent Yuanbao bot | skeleton | Protocol not public; credential fields and status only, no messaging | — | — |

Shared features:

- **Session mapping**: one DSH session per private chat, one per group. `/new`, `/stop`, `/status`, `/whoami`, `/help`; other `/xxx` commands go to DSH.
- **Access control, fail-closed by default**: `pairing` (default) / `allowlist` / `open` / `disabled`; in groups only allowlisted members who @ the bot are answered.
  Where the scanner's identity is known (Feishu QR, WeChat ClawBot) the scanner becomes the owner; otherwise send the app-generated one-time 8-digit **pairing code** to the bot.
- **In-chat approvals**: the bot posts a prompt in the same chat; reply **同意** or **拒绝** (with the id when several are pending, e.g. `同意 ab12`; `approve`/`reject` also work),
  Telegram prompts carry inline **✅ approve / ⛔ reject** buttons; DingTalk private chats get a two-button card (typing the reply still works);
  or decide in the app under Channels → Pending approvals. **No answer within 10 minutes = reject** (`approvalTimeoutMs`). `approvalMode: reject` rejects everything.
- **Media**: inbound images/files are handed to the session; local files referenced in the reply's Markdown (inside the session cwd or the temp dir) are sent back.
- **Proactive push**: `POST /push`, plus a `ctx.reflect` service `dshMobileChannels.push(channel, target, text)` for other plugins (platform windows and rate limits apply).
- **Two run modes**: inside the DSH process (embedded, default), or `--daemon` to keep the long connections in a systemd --user service that survives DSH restarts.

## Install

Requires Node.js ≥ 22, DSH ≥ 0.2 (`dsh` on PATH) and `pnpm` (used by `dsh plugin`). Run as **the user that runs DSH**, not with sudo.

**The plugin must be installed in the same DSH profile as the DSH mobile plugin (dsh-mobile-plugin)** — the mobile plugin only looks for third-party service declarations in its own profile's `node_modules`; in the wrong profile the app shows `404 service-unknown` (see Troubleshooting). That profile isn't necessarily `web`: the headless mobile host defaults to `mobile`, the desktop app uses `desktop`.

```sh
# Recommended: install script (finds the profile(s) holding the mobile plugin and the profile the running DSH uses, installs into all of them)
curl -fsSL https://github.com/qdmz/dsh-mobile-channels/releases/latest/download/install.sh | bash

# Manual: find the mobile plugin's profile (the segment after profiles/), then install there
ls -d ~/.dsh/profiles/*/node_modules/dsh-mobile-plugin
dsh plugin --profile <name> add https://github.com/qdmz/dsh-mobile-channels/releases/download/v0.2.3/dsh-mobile-channels-0.2.3.tgz --config.strict-dep-builds=false

# Optional: daemon mode (channels in a systemd --user service bound to 127.0.0.1:18790)
curl -fsSL https://github.com/qdmz/dsh-mobile-channels/releases/latest/download/install.sh | bash -s -- --daemon
```

If GitHub Releases are slow, fetch the script from `https://cdn.jsdelivr.net/gh/qdmz/dsh-mobile-channels@v0.2.3/install.sh` or `https://raw.githubusercontent.com/qdmz/dsh-mobile-channels/v0.2.3/install.sh` (the package itself still comes from the Release; use `--from <local tgz>` to override).

`--config.strict-dep-builds=false`: recent pnpm (seen with 12.x) fails with `ERR_PNPM_IGNORED_BUILDS` over protobufjs (a Feishu SDK dependency) and DSH then does not register the plugin in the profile; the flag turns that strict check off (the protobufjs script is not needed).

Then **restart DSH** the way you normally start it (`dsh web`, `dsh mobile`, the mobile host service…). Script options: `--profile <name[,name]>` (default `auto`), `--from <local tgz|URL>`, `--dry-run` (show detection only), `--daemon`, `--port`, `--dsh-port`, `--telegram-proxy`, `--uninstall`; see `install.sh --help`.

> This package is **not published to npm** (the npm packages `dsh-channels` and `dsh-mobile-companion` belong to other people). Install from the Release URL above.

**Upgrading from 0.1.x / 0.2.0**: re-run the install script (add `--daemon` in daemon mode), then restart DSH. Channels, allowlists, sessions and credentials live in the state directory and survive the upgrade. If you followed the old 0.2.0 instructions and installed into `web` while DSH runs another profile, the script adds the right profile and tells you the `web` copy can go (keeping it is harmless). Hosts that were **fixed by hand** (a symlink in the mobile plugin's profile, or a hand-written insert in `cordis.patch.yml`) can re-run it too: the link is replaced by a proper install, a hand-written insert is only reported, never edited; even if the plugin ends up mounted twice, the single-instance lock keeps one instance running the channels.

**Two safeguards since 0.2.1**:
- Self-registration: once loaded, if the plugin isn't in the `node_modules` the mobile plugin scans (e.g. mounted from elsewhere via `--patch`), it symlinks itself there; the mobile plugin sees it on the next request, no restart.
- Single instance: when several DSH processes on one machine have the plugin, only one connects to the IMs (lock file `~/.dsh/dsh-mobile-channels/instance.lock`); the others answer admin calls with `503 standby` naming the running process, and take over within 30 s after it exits.

Uninstall: `curl -fsSL https://github.com/qdmz/dsh-mobile-channels/releases/latest/download/install.sh | bash -s -- --uninstall` (removes it from every profile and deletes self-registration links), or `dsh plugin --profile <name> remove dsh-mobile-channels`. State in `~/.dsh/dsh-mobile-channels` is kept.

## Troubleshooting

**The app's Message channels page shows `HTTP 404 · service-unknown … dsh-mobile-channels`**

The mobile plugin found no package declaring the `dsh-mobile-channels` service in **its own profile's** `node_modules`. Usual causes:

1. The plugin is in a profile DSH isn't running (most often: installed into `web` per the old instructions while DSH runs `mobile` / `desktop` / another profile). App 1.0.11+ tells "not loaded" apart from "loaded but not registered".
2. DSH wasn't restarted after installing.
3. The mobile host runs outside a profile (e.g. `/opt/dsh-mobile/host.js`, systemd unit `dsh-host`): by default it only scans the directory around its own package and can't see plugins installed in the profile. See "Mobile host outside a profile (/opt/dsh-mobile)" below.

Check:

```sh
ls -d ~/.dsh/profiles/*/node_modules/dsh-mobile-plugin     # which profile holds the mobile plugin
ls -d ~/.dsh/profiles/*/node_modules/dsh-mobile-channels   # which profile holds this plugin (they must overlap)
ps -eo args | grep -E 'dsh|host\.js' | grep -v grep       # which profile DSH was started with
curl -fsSL https://github.com/qdmz/dsh-mobile-channels/releases/latest/download/install.sh | bash -s -- --dry-run   # the script's detection
```

Fix: run the install script (or `dsh plugin --profile <mobile plugin's profile> add …tgz`), restart DSH, tap "Check again" in the app.

**Mobile host outside a profile (e.g. `/opt/dsh-mobile`, unit `dsh-host`)**

In this layout DSH loads plugins from `$DSH_HOME/profiles/<DSH_MOBILE_PROFILE, default mobile>`, but the directory where the mobile plugin looks for third-party services comes from `DSH_MOBILE_PROFILE_NODE_MODULES`; unset, it is the directory around its own package. Steps:

1. Set the variable once on the service (upgrades don't need this again):
   ```sh
   sudo mkdir -p /etc/systemd/system/dsh-host.service.d
   printf '[Service]\nEnvironment=DSH_MOBILE_PROFILE_NODE_MODULES=/home/<user>/.dsh/profiles/mobile/node_modules\n' | sudo tee /etc/systemd/system/dsh-host.service.d/dsh-channels.conf
   sudo systemctl daemon-reload
   ```
2. Run the install script as the service's user. Since 0.2.3 it reads `DSH_MOBILE_PROFILE_NODE_MODULES`, `DSH_MOBILE_PROFILE` and `DSH_HOME` from the host process (or the systemd unit's `Environment=` / `EnvironmentFile=`) and installs into that profile; if the variable is unset it prints the fix above; if it points somewhere that isn't a profile, it installs into the profile and links the package into that directory. Re-running on a host where you already set the variable changes nothing extra.
3. `sudo systemctl restart dsh-host`, then "Check again" in the app.

**The QQ bot page only says "loaded, but AppID / AppSecret not configured" with no QR code or form**: the channels plugin on the server is older than 0.2.2 (or DSH wasn't restarted after upgrading) and has no QQ config API. Upgrade with the install script and restart DSH. App 1.0.12+ shows an "upgrade needed" card with the command.

**`HTTP 404 · not-found` / `upstream-unreachable`**: the service is registered but the plugin's routes aren't there — DSH not restarted yet, or the daemon isn't running (`systemctl --user status dsh-mobile-channels`).

**`503 standby`**: another DSH process on this machine runs the channels (the message names its pid and profile). Manage them there, or stop it.

**`ERR_PNPM_IGNORED_BUILDS`**: add `--config.strict-dep-builds=false` (the script already does).

## Channel setup

> ⚠️ **One bot, one consumer.** WeCom kicks the older connection off, Feishu and DingTalk deliver each event to only one of several connections, WeChat invalidates the old host on re-scan, Telegram pollers kick each other (409).
> Never connect this plugin and OpenClaw / another IM plugin / another bridge to the **same** bot, app or WeChat account.

### WeCom smart bot

1. **Create a new smart bot.** Do not reuse a bot or app that another program (e.g. an existing muse WeCom bridge on your server) is using; they will keep kicking each other off.
2. Either scan in the app (Channels → Add → WeCom → Create by QR; uses the same endpoint as the WeCom CLI, undocumented and may change),
   or in the WeCom admin console create a smart bot → API mode → **long connection** and enter the **Bot ID** and **Secret** in the app.
3. Generate a pairing code in the app and send it to the bot in a private chat to become the owner.
4. Limits: 30 msgs/min and 1000/h per chat; media only in private chats; groups only deliver @-mentions; proactive push needs the user to have messaged the bot first.

### Feishu / Lark

1. **Create a new self-built app** (don't reuse one another program uses).
2. Either scan in the app (official SDK `registerApp`: bot capability, scopes and events preset; the scanner becomes owner),
   or create it manually on the [Feishu open platform](https://open.feishu.cn/app): add the Bot capability; scopes `im:message.p2p_msg:readonly`, `im:message.group_at_msg:readonly`,
   `im:message:send_as_bot`, `im:resource`; Events → **receive events through long connection**, subscribe `im.message.receive_v1`; publish a version; enter **App ID / App Secret**, then pair.
3. For Lark (international) set `domain: lark` in the channel config (QR creation switches automatically).
4. Feishu needs the optional dependency `@larksuiteoapi/node-sdk`; if it failed to install the channel shows `sdk-missing` and the others keep working.

### WeChat ClawBot (personal WeChat)

1. Check that WeChat **Me → Settings → Plugins** lists **ClawBot** (gradual rollout, recent client required).
2. Add WeChat ClawBot in the app, scan the QR — **preferably with a non-primary WeChat account** — and confirm in WeChat.
3. If WeChat shows a number (PIN), enter it in the app.
4. After binding, **send ClawBot one message first**; only then can it reply.
5. **24-hour window**: replies/pushes only work within 24 h of your last message; afterwards the app shows the window as closed — send another message to reopen it.
6. **One WeChat account binds one host** at a time; scanning elsewhere invalidates this one.
7. Private chats only. Tencent may limit or end the channel at any time; don't use it for marketing, support or bulk messaging.

### DingTalk internal-app bot (Stream mode)

Needs an org admin or a member with developer permission.

1. Open the [DingTalk developer console](https://open-dev.dingtalk.com) → App development → **Internal apps** → Create app (**a new one**; don't reuse an app another program is using).
2. App → Capabilities → Add capability → **Robot** → fill in name, description, avatar; set **message receiving mode to "Stream mode"** (no callback URL) → Save.
3. Under "Credentials & basic info" copy **Client ID (formerly AppKey)** and **Client Secret (formerly AppSecret)**. The robot's **RobotCode** is normally the AppKey; if it differs, set `robotCode` in the channel config.
4. Under "Permissions" enable **企业内机器人发消息权限 / send messages as internal robot** (`qyapi_robot_sendmsg`; needed for proactive sends and for downloading images/files users send).
5. "Version management & release" → create a version → choose visibility (who can find and use the bot) → **Publish**. Unpublished bots only work for the developer in test groups.
6. In the app: Channels → Add → DingTalk, enter AppKey / AppSecret (optionally robotCode) and enable; the status turns "online".
7. Search the bot in DingTalk and open a private chat (or add it to an internal group), send the app's 8-digit pairing code to become the owner.

Notes:

- Private chats are delivered directly; in groups only messages that **@ the bot** arrive, and groups can't send the bot files / voice / video (DingTalk limit).
- Replies use the message's `sessionWebhook` (Markdown) while it is valid and fall back to the robot OpenAPI after it expires; images and files always go through the OpenAPI (upload → media_id).
  DingTalk only documents doc/docx/xls/xlsx/ppt/pptx/zip/pdf/rar for file messages; other types may fail (the failure is reported in the chat).
- Approvals: in private chats a card with **Approve / Reject** buttons (a button sends "同意 <id>" for you); in groups reply **@bot 同意**.
- DingTalk allows several Stream connections per app but delivers each message to only one of them at random — connect one app to one consumer only.

### Telegram

1. In Telegram talk to **@BotFather** → `/newbot` → name it → you get a **token** (`123456789:AA…`).
2. Groups: add the bot to the group. With the default **privacy mode** the bot only receives `/commands`, messages that **@mention** it and **replies** to it — which is all this plugin answers in groups anyway, so keep it.
   To let it see everything use @BotFather → `/setprivacy` → Disable (then remove and re-add the bot to the group).
3. **Servers in mainland China cannot reach `api.telegram.org`; configure an outbound proxy** (below).
4. In the app: Channels → Add → Telegram, enter the token (and proxy) and enable; the status shows the bot username.
5. Send the pairing code to the bot in a private chat, or open `https://t.me/<bot username>?start=<pairing code>` and tap Start.

**Outbound proxy** (channel config `proxy`, or the global env var `DSH_CHANNELS_TELEGRAM_PROXY`):

| Value | Meaning |
| --- | --- |
| `http://127.0.0.1:8888` | HTTP proxy (CONNECT tunnel), e.g. the local tinyproxy installed by the server-browser extension with `--with-proxy`, squid, or your own |
| `http://user:pass@host:port` / `https://…` | HTTP proxy with auth / TLS to the proxy itself |
| `socks5h://127.0.0.1:1080` | SOCKS5, **hostname resolved by the proxy** (recommended when local DNS is polluted) |
| `socks5://user:pass@host:port` | SOCKS5, hostname resolved locally |

- The proxy itself must be able to reach `api.telegram.org:443` (e.g. it runs abroad or forwards further). A local tinyproxy without an overseas uplink is not enough.
- A proxy URL with credentials is stored as a secret in `secrets.json`; `state.json`, the admin API and logs only show `http://***@host:port`.
- Empty `proxy` = direct; `DSH_CHANNELS_TELEGRAM_PROXY` only applies when the channel has no `proxy`. The proxy is used for Telegram only.
- When it can't connect the status is `reconnecting` with either "mainland China servers need a proxy" or the concrete proxy error (unreachable / auth failed / refused).

Limits: bots can download files up to 20 MB (larger ones are reported in the message); photos up to 10 MB (larger images are sent as documents), other files up to 50 MB.
Only one poller per token (a second one gets 409); a bot that had a webhook gets `deleteWebhook` automatically (pending updates are kept).
Long replies are split at 4096 characters; DSH Markdown is converted to Telegram HTML (bold, italic, strikethrough, code, links, quotes) with a plain-text fallback if Telegram still rejects it.

### QQ bot

Use Tencent's official plugin (MIT):

```sh
dsh plugin --profile <the mobile plugin's profile> add @tencent-connect/dsh-qqbot
```

Restart DSH. **Since 0.2.2 you can configure it in the phone app under Message channels → QQ bot** (app 1.0.11+; 1.0.12+ recommended):

- **QR binding (recommended)**: the official plugin requests a binding QR code from QQ, the app draws it on the phone, scan and confirm with mobile QQ and a bot is created and bound automatically; the plugin stores the credentials;
- **Manual**: create a bot on the [QQ open platform](https://q.qq.com), copy AppID / AppSecret from Development settings (the AppSecret is write-only and never returned by any API); add your QQ account or a test group under Sandbox before going live;
- Once bound: require @mention in groups, stream DMs, show tool results, queue/interrupt while busy, access modes for DMs / groups / slash commands (anyone / allowlist / off), owner / DM / group pair codes (send the code to the bot in QQ to join), unbind.

How it works: this plugin does not write the official plugin's config itself; it calls the config API the official plugin registers on DSH (`/api/dsh-qqbot/bind|config|account`, under the DSH session). The official plugin writes credentials into **its own profile's** `cordis.patch.yml` and hot-reloads, **no DSH restart needed** — so it works whether it lives in web or mobile, as long as the running DSH loads it. If it sits in another profile the running DSH doesn't load, the app shows the command to install it into the current one. API in [docs/API.md](docs/API.md).

### Tencent Yuanbao

Skeleton only: credentials can be saved, status reads "not supported yet".

## Mobile app integration

The app goes through the DSH mobile plugin's encrypted forwarder (paired device required):

```http
POST /api/mobile/v1/extension/data
{ "service": "dsh-mobile-channels", "method": "GET", "path": "/api/dsh-channels/v1/info" }
```

| Result | Meaning |
| --- | --- |
| `ok:true, status:200`, `apiVersion ≥ 1` in `body` | installed and usable; gate features on `features[]`; `version` is the package version |
| outer `code:"service-unknown"` | not installed, or DSH not restarted since install |
| `ok:true, status:404` | plugin present but route missing (old version / daemon not running) |
| outer `code:"permission-denied"` (non-GET) | device lacks `files.write`; app goes read-only |

`body` is the upstream JSON as a string; check it starts with `{` before `JSON.parse`.

## Admin API (`/api/dsh-channels/v1`)

Full reference: [docs/API.md](docs/API.md) (Chinese).

| Method path | Purpose |
| --- | --- |
| GET `/info` | capability probe |
| GET / POST `/channels` | list / create |
| GET / PATCH / DELETE `/channels/:id` | detail / update / delete |
| POST `/channels/:id/enable` · `/disable` · `/test` | start, stop, test push |
| POST / GET / DELETE `/channels/:id/login`, POST `/channels/:id/login/pin` | QR login, poll, PIN, cancel |
| POST `/channels/:id/pair-code` | one-time 8-digit pairing code |
| GET / PUT `/channels/:id/access`, DELETE `/channels/:id/access/:senderId` | access mode and lists |
| GET `/approvals`, POST `/approvals/:id` | pending approvals, approve/reject |
| GET / DELETE `/sessions` | session mapping |
| GET `/logs` | incremental logs (secrets masked) |
| POST `/push` | proactive push |
| GET `/integrations`, `/integrations/qqbot` | official QQ plugin state and install command |

## Configuration

Plugin `config` in the profile's `cordis.patch.yml` (or `DSH_CHANNELS_*` env vars): `approvalMode` (`im`|`reject`), `approvalTimeoutMs` (600000),
`maxInboundMB` (50), `maxOutboundMB` (20), `outboundRoots`, `stateDir` (`$DSH_HOME/dsh-mobile-channels`), `mode` (`embedded`; `bridge` is written by `install.sh --daemon`).
`DSH_CHANNELS_TELEGRAM_PROXY`: default proxy for Telegram channels without their own `proxy` (daemon mode: put it in `~/.config/dsh-mobile-channels/env`; embedded mode: set it in DSH's environment).

Per-channel settings (entered in the app, or `secrets` / `config` of `POST/PATCH /channels`):

| Channel | secrets (secrets.json only) | config |
| --- | --- | --- |
| DingTalk `dingtalk` | `appKey`, `appSecret` | `robotCode` (default = appKey) |
| Telegram `telegram` | `botToken` | `proxy` (moved to secrets when it has credentials), `parseMode` (`html` default / `plain`) |

## Security

- The admin API lives on DSH's own web port behind **DSH's login**; the app reaches it through the mobile plugin's encrypted envelope. No extra port is opened.
- In daemon mode the admin port and the session bridge **bind to 127.0.0.1 only** and require random Bearer tokens (`~/.config/dsh-mobile-channels/env`, mode 0600); the bridge also rejects non-loopback peers.
  Never expose port 18790 or `/api/dsh-channels/bridge/*` to the internet or LAN.
- Credentials live in `$DSH_HOME/dsh-mobile-channels/secrets.json` (0600); `state.json` holds no secrets (proxy URLs with credentials are stored as secrets too); the API never returns plaintext credentials; secret-like log fields are masked.
- Fail-closed: strangers get a "not authorized" hint in private chats and silence in groups; approvals time out to reject.
- Only files inside allowed directories can be sent back to a chat.
- Root is neither needed nor recommended.

## Development

```sh
npm test        # node --test test/*.test.js
```

## License

MIT © qdmz. Design informed by Tencent's official `dsh-qqbot`, the `openclaw-weixin` protocol docs and several MIT community DSH plugins; no code copied.
