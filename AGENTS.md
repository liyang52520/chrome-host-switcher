# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Host Switcher is a Chrome extension + Node.js SOCKS5 proxy that rewrites TCP connections based on host:port rules. It works at the connection level (not HTTP-level), so the URL bar stays unchanged and HTTPS certificate validation works normally.

**Architecture:** Chrome extension (Manifest V3) ↔ Node.js SOCKS5 proxy (proxy/proxy.js)

- Chrome extension manages rules in a SwitchHost-style UI → saves to chrome.storage.local → pushes to proxy's admin HTTP API → sets Chrome's SOCKS5 proxy
- Node.js proxy receives SOCKS5 connections → matches host:port against rules → rewrites target if matched
- Unmatched traffic is chained to an upstream (SOCKS5 or HTTP CONNECT) — on macOS it follows the system proxy by default, so a VPN/Clash system proxy keeps working; `HOSTSWITCHER_UPSTREAM=off` forces direct connections

## Directory Structure

```
extension/                     ← Chrome 扩展（加载此目录到 chrome://extensions）
├── manifest.json
├── background.js              ← Service worker
├── popup.html
├── popup.js                   ← UI 逻辑（DOM、事件、渲染）
├── popup.css
├── lib/
│   └── parser.js              ← 纯解析函数（浏览器 & Node.js 双模）
└── icons/
    └── icon.svg

proxy/                         ← Node.js SOCKS5 代理
├── proxy.js
└── start-proxy.sh

test/
├── parser.test.js             ← parser.js 的自动化测试
└── proxy-upstream.test.js     ← 上游串联（Clash 等）集成测试，自带 mock SOCKS5 上游

CLAUDE.md
README.md
```

## Key Files

- `extension/manifest.json` — Chrome extension manifest V3, permissions: proxy + storage
- `extension/background.js` — Service worker: manages Chrome proxy settings via `chrome.proxy.settings`, pushes compiled rules to proxy admin endpoint (`127.0.0.1:1081/rules`), persists rules to `chrome.storage.local`
- `extension/popup.js` — Popup UI logic (group list + hosts text editor), debounce auto-save, inline rename via dblclick
- `extension/lib/parser.js` — Pure parsing functions (`parseBatchLine`, `parseBatchText`, `compileActiveRules`, `countGroup`), works in both browser `<script>` and Node.js `require()`
- `proxy/proxy.js` — Node.js SOCKS5 proxy (net.createServer) on 127.0.0.1:1080, admin HTTP server on 127.0.0.1:1081, rules stored in memory (lost on restart, re-pushed by extension on startup/health-check recovery). Matched rules connect directly to the rewritten target; unmatched traffic either connects directly or is chained through an upstream SOCKS5 (`HOSTSWITCHER_UPSTREAM`), forwarding the hostname unresolved (ATYP=0x03) so the upstream does DNS and can apply its own domain rules.

## Upstream Chaining (Clash interop)

Chrome's extension-level proxy settings outrank the OS system proxy, so while Host Switcher is on, the VPN/Clash system proxy is ignored for Chrome. **On macOS the proxy therefore defaults to `auto`** (`HOSTSWITCHER_UPSTREAM` unset ⇒ `auto`); otherwise unmatched traffic would become a bare direct connection and sites like Google would break whenever the extension is on.

Three modes:

```bash
# auto (macOS default): follow the system proxy — VPN/Clash toggling its system proxy chains/un-chains automatically
HOSTSWITCHER_UPSTREAM=auto ./start-proxy.sh

# fixed: pin an explicit upstream (SOCKS5 or HTTP CONNECT)
HOSTSWITCHER_UPSTREAM=socks5://127.0.0.1:7890 ./start-proxy.sh
HOSTSWITCHER_UPSTREAM=http://127.0.0.1:7890 ./start-proxy.sh

# off: force direct connections, ignore the system proxy
HOSTSWITCHER_UPSTREAM=off ./start-proxy.sh
```

- Matched rules stay **direct** (intranet/test targets must not be re-proxied)
- Unmatched traffic goes to the upstream; `HOSTSWITCHER_UPSTREAM=off` (or unset on non-macOS) keeps direct behavior
- Domains are passed through to the upstream unresolved, so upstream DNS/rules apply (also avoids local `/etc/hosts` and local DNS poisoning)

### auto mode

Reads the macOS system proxy config via `scutil --proxy`. Detection is **event-driven**, not poll-driven: `fs.watch` on `/Library/Preferences/SystemConfiguration` (configd rewrites `preferences.plist` on every proxy change) triggers a re-probe, debounced ~100ms with a 600ms confirmation pass, so a Clash toggle is picked up in ~150ms. Two fallbacks cover missed events: an mtime+size stamp checked on each new SOCKS5 CONNECT (re-probes synchronously only when the stamp changed), and a slow timer (`HOSTSWITCHER_UPSTREAM_REFRESH_MS`, default 15000ms, minimum 50). Startup still probes synchronously via `execFileSync`. Clash/FlClash set http/https/socks together when their system proxy is enabled, so `SOCKSEnable/SOCKSProxy/SOCKSPort` is the source of truth; an HTTP-only system proxy is used as an HTTP CONNECT upstream.

- `scutil` is invoked via absolute path (`/usr/sbin/scutil`, override with `HOSTSWITCHER_SCUTIL`). A bare `scutil` lookup fails with ENOENT under launchd, whose PATH lacks `/usr/sbin` — that silently degraded auto mode to direct.
- Detection result changes are logged; unchanged results are not (avoids log spam)
- If the detected proxy points at this proxy's own `SOCKS_PORT`/`ADMIN_PORT` it is ignored (loop prevention)
- PAC system proxies log a notice and fall back to direct
- `scutil` failure keeps the previous result rather than breaking traffic; the failure is reported via `GET /status` → `upstream.probe`
- macOS-only (needs `scutil`)

Other knobs:

- `HOSTSWITCHER_UPSTREAM_FALLBACK=direct` falls back to a direct connection when the upstream is unreachable; default `fail` returns a SOCKS5 error to the client
- `GET /status` reports `upstream: {enabled, mode, scheme, host, port, fallback, probe}` (never credentials). The popup status bar renders this as the unmatched-traffic exit, e.g. `其余流量 → socks5://127.0.0.1:7890`.

## Rule Format

Each line in a group: `<targetIP[:port]>  <matchHost[:port]>` (space-separated, like /etc/hosts).
- `#` and `//` for comments
- Only exact host matches (no wildcards/patterns), matchPort empty = match any port
- Groups can be toggled on/off; rules deduplicated across enabled groups (first wins)

## Common Commands

```bash
# Run tests
node test/parser.test.js          # 纯函数单测
node test/proxy-upstream.test.js  # 上游串联集成测试（自带 mock SOCKS5/HTTP 上游，无需 Clash）

# Start the proxy (foreground)
cd proxy && ./start-proxy.sh

# Start the proxy chained to Clash's mixed-port (fixed upstream)
cd proxy && HOSTSWITCHER_UPSTREAM=socks5://127.0.0.1:7890 ./start-proxy.sh

# Start the proxy auto-following the macOS system proxy (this is the default on macOS)
cd proxy && HOSTSWITCHER_UPSTREAM=auto ./start-proxy.sh

# Force direct connections for unmatched traffic
cd proxy && HOSTSWITCHER_UPSTREAM=off ./start-proxy.sh

# Install as a launchd service (auto-start / auto-restart). HOSTSWITCHER_* set in
# the current shell are baked into the generated plist.
cd proxy && ./install-launchd.sh

# Load extension in Chrome
# 1. Go to chrome://extensions
# 2. Enable Developer mode
# 3. Click "Load unpacked" → select extension/ directory
```

## Environment Variables (proxy/proxy.js)

- `HOSTSWITCHER_SOCKS_PORT` — SOCKS5 listen port (default: 1080)
- `HOSTSWITCHER_ADMIN_PORT` — Admin HTTP server port (default: 1081)
- `HOSTSWITCHER_ADMIN_BODY_LIMIT` — Admin POST body size limit (default: 100MB)
- `HOSTSWITCHER_DATA_DIR` — Data directory for `rules.json` (default: `~/.hostswitcher`). Used by tests to avoid touching the real state.
- `HOSTSWITCHER_UPSTREAM` — Upstream for unmatched traffic: `socks5://[user:pass@]host:port`, `http://[user:pass@]host:port` (HTTP CONNECT), `auto` (follow the macOS system proxy), or `off` (force direct). **Unset on macOS = `auto`**; unset elsewhere = `off`. An invalid scheme/port makes the proxy exit with a config error at startup.
- `HOSTSWITCHER_UPSTREAM_FALLBACK` — `fail` (default) returns a SOCKS5 error when the upstream is unreachable; `direct` falls back to a direct connection.
- `HOSTSWITCHER_UPSTREAM_REFRESH_MS` — `auto` mode **fallback** re-detection interval (default: 15000, minimum 50). The primary path is the `fs.watch` event channel, so raising this does not slow down detection.
- `HOSTSWITCHER_SYSCONF_DIR` — Directory watched for system-proxy changes (default `/Library/Preferences/SystemConfiguration`). Tests point this at a temp dir to exercise the event channel deterministically.
- `HOSTSWITCHER_SCUTIL` — Path to the `scutil` binary used by `auto` mode (default `/usr/sbin/scutil`). Tests inject a fake one here.

## Persistence & Auth

- **Rules**: Proxy persists rules to `~/.hostswitcher/rules.json` (JSON: `{version, rules, savedAt}`). On restart, rules are loaded from disk. The extension also re-pushes rules on health-check recovery (dead→alive transition) or version mismatch.
- **No auth**: The admin API is unauthenticated. The tool is local-only, so a token was only extra setup friction; it has been removed (proxy, extension settings UI, and storage key). `/rules` GET/POST require no headers. Localhost binding (`127.0.0.1`) plus the `chrome-extension://`-only CORS reflection are the remaining boundary.
- **Version sync**: Each rule push includes an incrementing version number. `GET /status` returns the current `rulesVersion`. The extension's health check compares versions and re-pushes on mismatch, preventing silent rule loss after proxy restart.

## Editor

- The textarea is transparent and sits above a `<pre>` highlight layer (`highlightHostsText()` in `lib/parser.js`) plus a line-number gutter. All three must share identical font metrics, padding, and border widths or the text will drift out of alignment; the gutter uses a smaller font (11px) but pins each row to the body line height (19.375px) with flex centering.
- The gutter only numbers up to the last non-blank line (`visibleLineCount()`), so pressing Enter at the end does not grow the numbers.
- No import/export: rules are edited in place and persisted via `chrome.storage.local`; the JSON import/export buttons were removed.

## Conflict Visualization

- When multiple enabled groups define rules for the same `matchHost[:port]`, the editor's parse-info bar shows how many rules in the current group are shadowed by earlier groups (first-wins dedup).
