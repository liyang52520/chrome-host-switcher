# AGENTS.md

Guidance for AI coding agents working in this repository.

## Project Overview

Host Switcher is a Chrome extension (Manifest V3) + Node.js SOCKS5 proxy that rewrites TCP connections based on `host:port` rules. It works at the connection level (not HTTP level), so the URL bar stays unchanged and HTTPS certificate validation works normally.

**Architecture:** Chrome extension ↔ Node.js SOCKS5 proxy (`proxy/proxy.js`)

- Popup manages groups in a SwitchHost-style UI → `chrome.storage.local` → `background.js` compiles enabled groups and pushes rules to the proxy admin HTTP API (`127.0.0.1:1081/rules`) → sets Chrome's SOCKS5 proxy (`127.0.0.1:1080`)
- Proxy matches `host:port` against its rule table → matched rules connect directly to the rewritten target
- Unmatched traffic goes to an upstream (SOCKS5 or HTTP CONNECT) when configured; on macOS it follows the system proxy by default (`auto`), so a VPN/Clash system proxy keeps working. `HOSTSWITCHER_UPSTREAM=off` forces direct connections
- Rules are persisted by the proxy to `~/.hostswitcher/rules.json`, and the extension re-pushes on recovery/version mismatch

## Directory Structure

```
extension/                     ← Chrome extension (load this dir in chrome://extensions)
├── manifest.json              ← MV3; permissions: proxy, storage, alarms; host_permissions: http://127.0.0.1:1081/*
├── background.js              ← Service worker: proxy switch, rule push, health monitor
├── popup.html
├── popup.js                   ← UI logic (groups, editor, status bar, conflict info)
├── popup.css
├── lib/
│   └── parser.js              ← Pure parsing + highlighting functions (browser & Node dual-mode)
└── icons/
    ├── icon.svg
    └── icon_16.png / icon_48.png / icon_128.png

proxy/                         ← Node.js SOCKS5 proxy
├── proxy.js                   ← SOCKS5 server + admin HTTP + rule persistence
├── start-proxy.sh             ← Foreground launcher
├── install-launchd.sh         ← macOS launchd service installer
└── uninstall-launchd.sh

test/
├── parser.test.js             ← parser.js unit tests (105 assertions)
└── proxy-upstream.test.js     ← upstream chaining integration tests (74 assertions), spawns proxy.js with mock SOCKS5/HTTP upstreams

AGENTS.md
README.md
```

## Key Files

- `extension/manifest.json` — MV3, name "Host Switcher", permissions `proxy`, `storage`, `alarms`; `host_permissions` only `http://127.0.0.1:1081/*`; service worker `background.js`; action popup `popup.html`.
- `extension/background.js`
  - Storage keys: `hostSwitcherGroups`, `hostSwitcherGlobalEnabled`, `hostSwitcherAutoDisabled`; legacy keys `hostSwitcherRules` / `hostSwitcherToken` are removed once in `onInstalled`.
  - Proxy config: `fixed_servers` → SOCKS5 `127.0.0.1:1080`; admin base URL `http://127.0.0.1:1081`.
  - Message handlers: `save` (persist groups + push compiled rules + ensure proxy enabled if requested), `getState` (status + auto-disable/re-enable reconciliation), `pushRules`, `setEnabled` (enable requires proxy running).
  - Health monitor: `chrome.alarms` every 0.5 min as wake-up fallback, plus a self-rescheduling `setTimeout` chain with adaptive intervals (`HEALTH_INTERVAL_OK=30000`, `HEALTH_INTERVAL_RECOVERED=2000`, `HEALTH_INTERVAL_FAIL=10000`; 5 tight recovery pulses).
  - Auto-disable: if the proxy is down while enabled, clears Chrome proxy settings and sets `hostSwitcherAutoDisabled=true` + `hostSwitcherGlobalEnabled=false`; when the proxy returns, re-enables both automatically. A user-initiated disable clears `autoDisabled`.
  - Version sync: each push increments an in-memory `rulesVersion`; `/status` returns proxy-side `rulesVersion`; on dead→alive transition or version mismatch, re-pushes active rules with retries (5 × 500ms).
  - `onInstalled` / `onStartup`: always clear Chrome proxy settings if the proxy is unreachable (Chrome persists extension proxy settings and would otherwise point at a dead port), create the alarm, and push rules if enabled.
- `extension/popup.js` — Group list + editor. Incremental `renderGroups()` reuses `<li>` elements (preserves focus and dblclick target). `initPromise` gates all user actions until `getState` resolves. Textarea edits debounce 400ms; renames (dblclick on group name) save immediately; saves are serialized via `saving`/`saveQueued`; `pagehide` flushes pending rename/edit. Status is polled every 1500ms; opening the popup or proxy becoming available triggers a rule push. Group toggles are disabled while global switch is off. Status bar shows running state, enabled group count, and unmatched-traffic exit (`其余流量 → scheme://host:port`, `其余流量直连`, or `系统代理探测失败` with details on hover).
- `extension/lib/parser.js` — Pure functions, exposed as globals in browser and via `module.exports` in Node: `parseBatchLine`, `parseBatchText`, `compileActiveRules`, `countGroup`, `highlightHostsLine`, `highlightHostsText`, `visibleLineCount`.
  - `parseBatchLine`: blank / comment (line starts with `#` or `//`) / rule / error. Exactly 2 whitespace-separated columns; ports must be digits; both target and match hosts validated by `looksLikeHostOrIP` (IPv4 0–255 without leading zeros, `localhost`, or domain/single-label host; labels 1–63 chars, start/end alphanumeric, `-`/`_` allowed inside, total ≤ 253). Target may be IPv4 or hostname; match host is exact only (no wildcards).
  - `compileActiveRules`: only `enabled === true` groups, first-wins dedup by `matchHost|matchPort`, attaches `id` (`groupId_matchHost_matchPort`) and `groupId`, collects parse errors with group info.
  - `highlightHostsText`: emits HTML whose visible characters are byte-for-byte identical to the input (escape + span only, never reflow whitespace); classes `hl-ip`, `hl-host`, `hl-port`, `hl-comment`, `hl-error`.
  - `visibleLineCount`: returns the last non-blank line number, minimum 1.
- `proxy/proxy.js` — Single-file Node server:
  - SOCKS5 on `127.0.0.1:1080` (no-auth greeting, CONNECT only — other commands reply `0x07`; IPv4 + domain ATYP supported, IPv6 ATYP replies `0x08`). Matched rules (`enabled !== false`, exact `matchHost`, empty `matchPort` matches any port; first match wins) connect directly to `targetHost:targetPort` (empty `targetPort` keeps original port). Unmatched traffic uses the current upstream or dials direct. Logs use `✓` (matched), `⇢` (via upstream), space (direct).
  - Admin HTTP on `127.0.0.1:1081`: `GET /status` (`running`, `rulesCount`, `rulesVersion`, `socksPort`, `upstream: {enabled, mode, scheme, host, port, fallback, probe}`; `probe` only in `auto`), `GET /rules` (`{version, rules}`), `POST /rules` (accepts `{version, rules}` or a bare array; returns `{ok, count, version}`; 400 on invalid JSON/shape, 413 above `HOSTSWITCHER_ADMIN_BODY_LIMIT`). CORS origin reflected only for `chrome-extension://<id>`; `OPTIONS` returns 200; unknown paths 404. No authentication.
  - Rules persisted to `$DATA_DIR/rules.json` (`{version, rules, savedAt}`, mode `0600`, dir `0700`) on every POST and synchronously on SIGINT/SIGTERM; loaded at startup.
  - Outbound dialing: direct `net.connect`; upstream SOCKS5 with optional RFC 1929 username/password; upstream HTTP CONNECT with optional Basic auth (407 maps to SOCKS reply `0x02`). Upstream hostnames are forwarded unresolved (`ATYP=0x03`) so the upstream does DNS/rules. In-flight dials are aborted when the browser side closes.
  - Upstream failure: `HOSTSWITCHER_UPSTREAM_FALLBACK=fail` (default) returns a SOCKS5 error; `direct` retries the target directly.

## Health Monitoring & Auto-disable

The extension must never leave Chrome pointed at a dead local proxy:

- Proxy unreachable while `globalEnabled=true` → clear Chrome proxy, set `autoDisabled=true`, `globalEnabled=false`. Popup shows `代理未运行 — 恢复后将自动启用`.
- Proxy returns while `autoDisabled=true` → re-enable Chrome proxy, clear `autoDisabled`, re-push rules.
- User-initiated disable sets `autoDisabled=false` so the extension does not fight the user.
- Three detection layers: `chrome.alarms` (30s minimum), worker-lifetime `setTimeout` chain (30s healthy / 2s after recovery / 10s after cleanup failure), and immediate check on `getState` when the popup opens.
- Version mismatch (`status.rulesVersion !== local rulesVersion`) or dead→alive transition triggers `pushActiveRulesWithRetry()`.

## Upstream Chaining (Clash interop)

Chrome's extension-level proxy settings outrank the OS system proxy, so while Host Switcher is on, the VPN/Clash system proxy is ignored for Chrome. **On macOS the proxy therefore defaults to `auto`** (`HOSTSWITCHER_UPSTREAM` unset ⇒ `auto`); otherwise unmatched traffic would become a bare direct connection and sites like Google would break whenever the extension is on. Unset on non-macOS ⇒ `off`.

Modes:

```bash
# auto (macOS default): follow the system proxy — VPN/Clash toggling its system proxy chains/un-chains automatically
HOSTSWITCHER_UPSTREAM=auto ./start-proxy.sh

# fixed: pin an explicit upstream (SOCKS5 or HTTP CONNECT, optional user:pass@)
HOSTSWITCHER_UPSTREAM=socks5://127.0.0.1:7890 ./start-proxy.sh
HOSTSWITCHER_UPSTREAM=http://127.0.0.1:7890 ./start-proxy.sh

# off: force direct connections, ignore the system proxy
HOSTSWITCHER_UPSTREAM=off ./start-proxy.sh
```

- Accepted syntax: `socks5://`, `socks5h://` (alias), `http://`, `https://` (alias), optional `user:pass@` (URL-decoded), bracketed IPv6 host `[::1]:1080`; bare `host:port` defaults to SOCKS5. `none` / `direct` are aliases for `off`. Invalid scheme/port exits(1) at startup with a config error.
- Matched rules stay **direct** (intranet/test targets must not be re-proxied).
- Unmatched traffic goes to the upstream; `off` (or unset on non-macOS) keeps direct behavior.
- Domains are passed through to the upstream unresolved, so upstream DNS/rules apply (also avoids local `/etc/hosts` and local DNS poisoning).

### auto mode

Reads the macOS system proxy config via `scutil --proxy`. Detection is **event-driven**, not poll-driven: `fs.watch` on `HOSTSWITCHER_SYSCONF_DIR` (default `/Library/Preferences/SystemConfiguration`; configd rewrites `preferences.plist` on every proxy change) triggers a re-probe, debounced 100ms with a 600ms confirmation pass, so a Clash toggle is picked up in ~150ms. Two fallbacks cover missed events: an mtime+size stamp checked on each new SOCKS5 CONNECT (re-probes synchronously only when the stamp changed), and a slow timer (`HOSTSWITCHER_UPSTREAM_REFRESH_MS`, default 15000ms, minimum 50; invalid values fall back to 15000). Startup probes synchronously via `execFileSync`.

- `parseScutilProxy`: `SOCKSEnable=1` + `SOCKSProxy`/`SOCKSPort` is the source of truth (Clash/FlClash enable http/https/socks together); `ProxyAutoConfigEnable=1` yields an unsupported PAC notice (falls back to direct); HTTP-only proxies (`HTTPEnable`/`HTTPSEnable` + host/port) become HTTP CONNECT upstreams.
- `scutil` is resolved to an absolute path: `HOSTSWITCHER_SCUTIL` override → `/usr/sbin/scutil` → `/usr/bin/scutil` → bare `scutil`. A bare lookup fails with ENOENT under launchd, whose PATH lacks `/usr/sbin` — that silently degraded auto mode to direct.
- Detection result changes are logged; unchanged results are not (avoids log spam).
- If the detected proxy points at this proxy's own `SOCKS_PORT`/`ADMIN_PORT` on loopback it is ignored (loop prevention).
- `scutil` failure keeps the previous result rather than breaking traffic; the failure is reported via `GET /status` → `upstream.probe` (`{ok, error, at}`).
- macOS-only (needs `scutil`).

Other knobs:

- `HOSTSWITCHER_UPSTREAM_FALLBACK=direct` falls back to a direct connection when the upstream is unreachable; default `fail` returns a SOCKS5 error to the client.
- `GET /status` reports `upstream: {enabled, mode, scheme, host, port, fallback, probe}` (never credentials). The popup status bar renders this as the unmatched-traffic exit, e.g. `其余流量 → socks5://127.0.0.1:7890`.

## Rule Format

Each line in a group: `<targetIP-or-host[:port]>  <matchHost[:port]>` (exactly two whitespace-separated columns, like /etc/hosts).
- Whole-line `#` and `//` comments only (inline comments are parsed as extra fields and rejected)
- Only exact host matches (no wildcards/patterns); `matchPort` empty = match any port; `targetPort` empty = keep original port
- Target may be IPv4 or a domain/single-label host; IPv4 octets 0–255 with no leading zeros; host labels 1–63 chars, total ≤ 253, `-`/`_` allowed inside labels
- Groups can be toggled on/off; only enabled groups compile; rules deduplicated across enabled groups by `matchHost|matchPort` (first wins)
- Invalid lines are reported in the editor info bar and skipped; valid lines in the same group still apply

## Common Commands

```bash
# Run tests
node test/parser.test.js          # pure-function unit tests (105 assertions)
node test/proxy-upstream.test.js  # upstream chaining integration tests (74 assertions; mock SOCKS5/HTTP upstreams, no Clash needed)

# Start the proxy (foreground; macOS defaults to auto)
cd proxy && ./start-proxy.sh

# Start the proxy chained to Clash's mixed-port (fixed upstream)
cd proxy && HOSTSWITCHER_UPSTREAM=socks5://127.0.0.1:7890 ./start-proxy.sh

# Start the proxy auto-following the macOS system proxy
cd proxy && HOSTSWITCHER_UPSTREAM=auto ./start-proxy.sh

# Force direct connections for unmatched traffic
cd proxy && HOSTSWITCHER_UPSTREAM=off ./start-proxy.sh

# Inspect proxy status / upstream probe
curl -s http://127.0.0.1:1081/status | jq .
curl -s http://127.0.0.1:1081/rules | jq .

# Install as a launchd service (auto-start / auto-restart). HOSTSWITCHER_* set in
# the current shell are baked into the generated plist; logs go to ~/.hostswitcher/logs/.
cd proxy && ./install-launchd.sh
cd proxy && ./uninstall-launchd.sh

# Load extension in Chrome
# 1. Go to chrome://extensions
# 2. Enable Developer mode
# 3. Click "Load unpacked" → select extension/ directory
```

Note: the extension hardcodes SOCKS port 1080 and admin port 1081 (`PROXY_CONFIG` / `ADMIN_URL` in `extension/background.js`); changing `HOSTSWITCHER_SOCKS_PORT` / `HOSTSWITCHER_ADMIN_PORT` requires updating the extension too.

## Environment Variables (proxy/proxy.js)

- `HOSTSWITCHER_SOCKS_PORT` — SOCKS5 listen port (default: 1080)
- `HOSTSWITCHER_ADMIN_PORT` — Admin HTTP server port (default: 1081)
- `HOSTSWITCHER_ADMIN_BODY_LIMIT` — Admin POST body size limit in bytes (default: 100MB); larger requests get 413
- `HOSTSWITCHER_DATA_DIR` — Data directory for `rules.json` (default: `~/.hostswitcher`). Used by tests to avoid touching the real state.
- `HOSTSWITCHER_UPSTREAM` — Upstream for unmatched traffic: `socks5://[user:pass@]host:port`, `socks5h://`, `http://[user:pass@]host:port`, `https://`, `auto` (follow the macOS system proxy), or `off`/`none`/`direct`. **Unset on macOS = `auto`**; unset elsewhere = `off`. An invalid scheme/port makes the proxy exit with a config error at startup.
- `HOSTSWITCHER_UPSTREAM_FALLBACK` — `fail` (default) returns a SOCKS5 error when the upstream is unreachable; `direct` falls back to a direct connection.
- `HOSTSWITCHER_UPSTREAM_REFRESH_MS` — `auto` mode **fallback** re-detection interval (default: 15000, minimum 50; out-of-range values use 15000). The primary path is the `fs.watch` event channel, so raising this does not slow down detection.
- `HOSTSWITCHER_SYSCONF_DIR` — Directory watched for system-proxy changes (default `/Library/Preferences/SystemConfiguration`). Tests point this at a temp dir to exercise the event channel deterministically.
- `HOSTSWITCHER_SCUTIL` — Path to the `scutil` binary used by `auto` mode (default `/usr/sbin/scutil`, then `/usr/bin/scutil`). Tests inject a fake one here.

`install-launchd.sh` bakes these into the plist when set: `HOSTSWITCHER_UPSTREAM`, `HOSTSWITCHER_UPSTREAM_FALLBACK`, `HOSTSWITCHER_UPSTREAM_REFRESH_MS`, `HOSTSWITCHER_SOCKS_PORT`, `HOSTSWITCHER_ADMIN_PORT`, `HOSTSWITCHER_DATA_DIR`, `HOSTSWITCHER_SCUTIL` (not `SYSCONF_DIR` or `ADMIN_BODY_LIMIT`).

## Persistence & Auth

- **Rules**: Proxy persists rules to `~/.hostswitcher/rules.json` (JSON: `{version, rules, savedAt}`, file mode `0600`, data dir `0700`). Written on every POST and synchronously on SIGINT/SIGTERM; loaded from disk at startup. The extension also re-pushes rules on health-check recovery (dead→alive transition) or version mismatch.
- **No auth**: The admin API is unauthenticated. The tool is local-only, so a token was only extra setup friction; it has been removed (proxy, extension settings UI, and storage key). `/rules` GET/POST require no headers. Localhost binding (`127.0.0.1`) plus the `chrome-extension://`-only CORS reflection are the remaining boundary. Requests without an `Origin` header (curl, extension service worker) are allowed.
- **Version sync**: Each rule push includes an incrementing version number (in-memory in the service worker, so it resets on worker restart). `GET /status` returns the proxy's current `rulesVersion`. The extension's health check compares versions and re-pushes on mismatch, preventing silent rule loss after proxy restart.

## Editor

- The textarea is transparent and sits above a `<pre>` highlight layer (`#groupHighlight`) plus a line-number gutter (`#groupGutter`). All three must share identical font metrics, padding, and border widths or the text will drift out of alignment. Shared text metrics: `12.5px/1.55` monospace (= 19.375px line height), padding `11px 12px`; the gutter uses `11px/19.375px` and pins each row to `height: 19.375px` with flex centering.
- `renderHighlight()` appends a trailing `\n` because `<pre>` swallows the final newline, which would make the overlay one line shorter than the textarea.
- `highlightHostsText()` must keep the visible characters identical to the raw line (escape + span only, never reflow whitespace), otherwise the caret and colored text misalign. Classes: `hl-ip`, `hl-host`, `hl-port`, `hl-comment`, `hl-error`.
- The gutter only numbers up to the last non-blank line (`visibleLineCount()`, minimum 1), so pressing Enter at the end does not grow the numbers.
- `syncHighlightScroll()` copies the textarea's `scrollTop`/`scrollLeft` to the highlight layer and gutter on every scroll event.
- No import/export: rules are edited in place and persisted via `chrome.storage.local`; the JSON import/export buttons were removed.

## Conflict Visualization

- When multiple enabled groups define rules for the same `matchHost[:port]`, the editor's parse-info bar (`#parseInfo`) shows how many rules in the current group are shadowed by earlier groups (first-wins dedup). Only computed when the current group is enabled.
- The same bar reports total valid rules and parse errors (first two shown as `L<line>: <message>`), with classes `ok` / `warn` / `conflict`.
