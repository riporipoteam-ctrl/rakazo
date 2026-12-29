---
title: Jolts Computer
emoji: 🖥️
colorFrom: blue
colorTo: indigo
sdk: docker
app_port: 7860
pinned: false
---

# Jolts Computer (Hugging Face Space)

Per-bot computer + browser service for Jolts (Rakazo). One pooled host gives every
bot:

- its own headless Chromium process with a **separate browser profile directory**
  (cookies/logins/history never shared between bots),
- its own **workspace directory** (files, shell working directory, downloads),
- navigate / snapshot (read page + interactive elements) / click / type / press /
  scroll actions, screenshots, and a live view (CDP screencast over WebSocket,
  still-frame polling fallback),
- take-over: while a user holds control, bot input is refused (HTTP 423) and the
  viewer's pointer/keyboard input drives the page,
- shell commands in the workspace (argv, timeout + output caps, secret scrubbed
  from the environment), file list/read/write/export/import, workspace snapshots.

## Honest limits - read before relying on this

- **This is one pooled machine, not one machine per bot.** Bots are isolated by
  browser profile, workspace directory and process. They share one container, one
  uid, one CPU/RAM budget. A bot running shell commands can in principle read
  another bot's files on the same host (same uid) - do not treat this as a
  security boundary between mutually untrusted users. It is a free-tier computer
  for your own bots.
- **Free Spaces sleep when idle** and take a while to wake; the first request
  after sleep is slow and may time out once - retry.
- **The filesystem is not persistent storage.** Without paid persistent storage,
  a Space restart/rebuild can wipe profiles and workspaces. Jolts keeps the
  authoritative home on the server and syncs via export/import; treat anything
  only on this host as cache.
- **Concurrency is capped** (default 3 active browsers,
  `COMPUTER_MAX_ACTIVE_BROWSERS`). Beyond the cap, starting a browser returns
  HTTP 429 instead of OOM-killing everyone. Idle browsers are reaped after
  10 minutes (`COMPUTER_IDLE_BROWSER_MS`); profiles/workspaces stay.
- No desktop, no GUI apps: the "screen" is the browser viewport (1280×800).
  Browser `run` scripts (Python Playwright), purchase checks and imported
  session hydration are reported as unavailable, never faked.

## Configuration

Required Space secret:

| Variable | Meaning |
| --- | --- |
| `COMPUTER_SERVICE_SECRET` | Shared secret (≥ 24 chars). Every API call needs `Authorization: Bearer <secret>`. The service refuses to start without it. Set the same value in the Jolts API environment. |

Optional variables (defaults in `server.mjs`): `COMPUTER_MAX_ACTIVE_BROWSERS` (3),
`COMPUTER_MAX_BOTS` (64), `COMPUTER_IDLE_BROWSER_MS` (600000),
`COMPUTER_EXEC_TIMEOUT_CAP_MS` (120000), `COMPUTER_MAX_FILE_BYTES` (25 MiB),
`COMPUTER_MAX_WORKSPACE_BYTES` (512 MiB), `COMPUTER_VIEWER_TOKEN_TTL_MS` (1 h).

Never put the secret in this repo or in the Space's public variables - use
**Settings → Variables and secrets** on the Space.

## API sketch

All routes need the bearer secret except `GET /healthz` (returns only
`{ok:true}`) and the token-scoped viewer.

```
POST   /v1/bots/:botId/provision     create/reconnect dirs -> {providerRef, fresh, running}
GET    /v1/bots/:botId/status
POST   /v1/bots/:botId/prepare|keepalive|stop|destroy|snapshot
POST   /v1/bots/:botId/exec          {argv, cwd, env, timeoutMs} -> NDJSON ProcessEvents
POST   /v1/bots/:botId/browser       PageBrowserCommand -> PageBrowserResult
POST   /v1/bots/:botId/observe|act|input|control|screen-token
GET    /v1/bots/:botId/files?path=   list workspace folder
GET|PUT /v1/bots/:botId/file?path=   read/write one file
GET    /v1/bots/:botId/export        NDJSON {path, contentBase64, executable}
POST   /v1/bots/:botId/import        same NDJSON shape
GET    /viewer?token=...             live view (HMAC token from screen-token)
WS     /viewer/ws?token=...          screencast frames + user input
```

Navigation refuses loopback/private/metadata addresses. Workspace paths are
confined to the bot's directory. The service secret is scrubbed from every
child process environment.

## Run locally

```sh
COMPUTER_SERVICE_SECRET=$(openssl rand -hex 32) node server.mjs
# or: docker build -t jolts-computer . && docker run -p 7860:7860 \
#       -e COMPUTER_SERVICE_SECRET=... jolts-computer
```
