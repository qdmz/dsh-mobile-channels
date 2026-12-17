# dsh-mobile-channels

[中文](README.md) · MIT · DSH plugin · Node.js ≥ 22 · no root needed

Bridges **WeCom smart bots, Feishu/Lark and WeChat ClawBot** into DeepSeek Harness (DSH) sessions and pushes replies
(including images and files) back to the chat. When DSH needs approval for a tool call, reply **同意 (approve)** or **拒绝 (reject)** in the chat.
QQ is handled by Tencent's official plugin `@tencent-connect/dsh-qqbot`; this plugin only detects and reports it.
The DSH mobile app manages channels (QR login, pairing codes, allowlists, sessions, logs, pending approvals) through the mobile plugin's existing encrypted channel.

> Only **official** integrations are used (WeCom smart-bot long connection, Feishu self-built app long connection, Tencent's official WeChat ClawBot plugin / iLink).
> No unofficial personal-WeChat automation. All connections are outbound: **no public IP, domain or certificate required**.

## Features

| Channel | Status | How | Receive | Send |
| --- | --- | --- | --- | --- |
| WeCom smart bot | stable | Official long connection `wss://openws.work.weixin.qq.com` (Bot ID + Secret, or create by QR) | text / image / mixed / voice-to-text / file / video | native streaming bubble, Markdown, image, file |
| Feishu / Lark | stable | Self-built app + official SDK long connection (App ID + Secret, or one-scan app creation) | text / post / image / file / audio / video | post Markdown, image, file |
| WeChat ClawBot (iLink) | beta | Tencent's official ClawBot plugin, QR bind, HTTP long poll | private text / image / voice (with transcript) / file / video | text, image, file, within a 24 h window |
| QQ bot | external | Use the official `@tencent-connect/dsh-qqbot`; this plugin reports install/load state and the install command | — | — |
| Tencent Yuanbao bot | skeleton | Protocol not public; credential fields and status only, no messaging | — | — |

Shared features:

- **Session mapping**: one DSH session per private chat, one per group. `/new`, `/stop`, `/status`, `/whoami`, `/help`; other `/xxx` commands go to DSH.
- **Access control, fail-closed by default**: `pairing` (default) / `allowlist` / `open` / `disabled`; in groups only allowlisted members who @ the bot are answered.
  Where the scanner's identity is known (Feishu QR, WeChat ClawBot) the scanner becomes the owner; otherwise send the app-generated one-time 8-digit **pairing code** to the bot.
- **In-chat approvals**: the bot posts a prompt in the same chat; reply **同意** or **拒绝** (with the id when several are pending, e.g. `同意 ab12`; `approve`/`reject` also work),
  or decide in the app under Channels → Pending approvals. **No answer within 10 minutes = reject** (`approvalTimeoutMs`). `approvalMode: reject` rejects everything.
- **Media**: inbound images/files are handed to the session; local files referenced in the reply's Markdown (inside the session cwd or the temp dir) are sent back.
- **Proactive push**: `POST /push`, plus a `ctx.reflect` service `dshMobileChannels.push(channel, target, text)` for other plugins (platform windows and rate limits apply).
- **Two run modes**: inside the DSH process (embedded, default), or `--daemon` to keep the long connections in a systemd --user service that survives DSH restarts.

## Install

Requires Node.js ≥ 22, DSH ≥ 0.2 (`dsh` on PATH) and `pnpm` (used by `dsh plugin`). Run as **the user that runs DSH**, not with sudo.

```sh
# Option 1: DSH's own plugin command (use --profile desktop for the desktop app)
dsh plugin --profile web add https://github.com/qdmz/dsh-mobile-channels/releases/download/v0.1.0/dsh-mobile-channels-0.1.0.tgz --config.strict-dep-builds=false

# Option 2: install script (same thing, plus environment checks)
curl -fsSL https://raw.githubusercontent.com/qdmz/dsh-mobile-channels/v0.1.0/install.sh | bash

# Optional: daemon mode (channels in a systemd --user service bound to 127.0.0.1:18790)
curl -fsSL https://raw.githubusercontent.com/qdmz/dsh-mobile-channels/v0.1.0/install.sh | bash -s -- --daemon
```

`--config.strict-dep-builds=false`: recent pnpm (seen with 12.x) fails with `ERR_PNPM_IGNORED_BUILDS` over protobufjs (a Feishu SDK dependency) and DSH then does not register the plugin in the profile; the flag turns that strict check off (the protobufjs script is not needed).

Then **restart DSH** (`dsh web`). Script options: `--profile <name>`, `--from <local tgz|URL>`, `--port`, `--dsh-port`, `--uninstall`; see `install.sh --help`.

> This package is **not published to npm** (the npm packages `dsh-channels` and `dsh-mobile-companion` belong to other people). Install from the Release URL above.

Uninstall: `dsh plugin --profile web remove dsh-mobile-channels` or `bash install.sh --uninstall`. State in `~/.dsh/dsh-mobile-channels` is kept.

## Channel setup

> ⚠️ **One bot, one consumer.** WeCom kicks the older connection off, Feishu delivers each event to only one of several connections, WeChat invalidates the old host on re-scan.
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

### QQ bot

Use Tencent's official plugin (MIT):

```sh
dsh plugin --profile web add @tencent-connect/dsh-qqbot
```

Restart DSH and configure AppID/AppSecret per its docs on the [QQ open platform](https://q.qq.com). `/integrations/qqbot` reports whether it is installed, loaded and enabled.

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

## Security

- The admin API lives on DSH's own web port behind **DSH's login**; the app reaches it through the mobile plugin's encrypted envelope. No extra port is opened.
- In daemon mode the admin port and the session bridge **bind to 127.0.0.1 only** and require random Bearer tokens (`~/.config/dsh-mobile-channels/env`, mode 0600); the bridge also rejects non-loopback peers.
  Never expose port 18790 or `/api/dsh-channels/bridge/*` to the internet or LAN.
- Credentials live in `$DSH_HOME/dsh-mobile-channels/secrets.json` (0600); `state.json` holds no secrets; the API never returns plaintext credentials; secret-like log fields are masked.
- Fail-closed: strangers get a "not authorized" hint in private chats and silence in groups; approvals time out to reject.
- Only files inside allowed directories can be sent back to a chat.
- Root is neither needed nor recommended.

## Development

```sh
npm test        # node --test test/*.test.js
```

## License

MIT © qdmz. Design informed by Tencent's official `dsh-qqbot`, the `openclaw-weixin` protocol docs and several MIT community DSH plugins; no code copied.
