#!/bin/bash
# install-launchd.sh - 把 Host Switcher 代理注册为 macOS launchd 服务
# 装一次后：开机自启、崩溃自动重启、日志写文件。再也不用手动启动。
#
# 用法：./install-launchd.sh
# 卸载：./uninstall-launchd.sh

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROXY_JS="$SCRIPT_DIR/proxy.js"
LABEL="com.hostswitcher.proxy"
PLIST="$HOME/Library/LaunchAgents/${LABEL}.plist"
DATA_DIR="$HOME/.hostswitcher"
LOG_DIR="$DATA_DIR/logs"

# ---- 前置检查 ----
if [ ! -f "$PROXY_JS" ]; then
  echo "ERROR: proxy.js not found at $PROXY_JS" >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: node not found. Install Node.js first (brew install node)." >&2
  exit 1
fi
NODE_BIN="$(command -v node)"

# 处理 brew 装的 node 经常是 /opt/homebrew/bin/node -> 真实路径的软链
# launchd 不一定解析软链，所以 resolve 一下
NODE_REAL="$(readlink -f "$NODE_BIN" 2>/dev/null || echo "$NODE_BIN")"

mkdir -p "$LOG_DIR"
chmod 700 "$DATA_DIR" 2>/dev/null || true

echo "[install] node:        $NODE_REAL"
echo "[install] proxy.js:   $PROXY_JS"
echo "[install] logs:       $LOG_DIR/{proxy.out.log, proxy.err.log}"
echo "[install] plist:      $PLIST"

# ---- 如果已存在，先卸载旧的 ----
if [ -f "$PLIST" ]; then
  echo "[install] existing plist found, unloading first..."
  launchctl unload "$PLIST" 2>/dev/null || true
fi

# ---- 生成 plist ----
# KeepAlive=true: 进程退出后立即重启
# ThrottleInterval=10: 两次重启间隔最少 10 秒，防止崩溃风暴
# RunAtLoad=true: 加载时立即启动

# 把调用方 shell 里显式设置的 HOSTSWITCHER_* 原样写进 plist，
# 否则 launchd 启动的进程拿不到这些变量（之前只能改脚本）。
ENV_BLOCK=""
for var in HOSTSWITCHER_UPSTREAM HOSTSWITCHER_UPSTREAM_FALLBACK \
           HOSTSWITCHER_UPSTREAM_REFRESH_MS HOSTSWITCHER_SOCKS_PORT \
           HOSTSWITCHER_ADMIN_PORT HOSTSWITCHER_TOKEN HOSTSWITCHER_DATA_DIR \
           HOSTSWITCHER_SCUTIL; do
  eval "val=\${$var-}"
  if [ -n "$val" ]; then
    # XML 转义，避免 & < > 破坏 plist
    esc=$(printf '%s' "$val" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g')
    ENV_BLOCK="${ENV_BLOCK}    <key>${var}</key>
    <string>${esc}</string>
"
    echo "[install] env: ${var}=${val}"
  fi
done

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_REAL}</string>
    <string>${PROXY_JS}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${SCRIPT_DIR}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${LOG_DIR}/proxy.out.log</string>
  <key>StandardErrorPath</key>
  <string>${LOG_DIR}/proxy.err.log</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/usr/local/bin:/opt/homebrew/bin:/usr/sbin:/usr/bin:/bin</string>
${ENV_BLOCK}
  </dict>
</dict>
</plist>
EOF

chmod 644 "$PLIST"

# ---- 加载并启动 ----
launchctl load -w "$PLIST"

# 给 launchd 一点时间拉起进程
sleep 1

# ---- 状态检查 ----
if launchctl list | grep -q "$LABEL"; then
  PID="$(launchctl list "$LABEL" 2>/dev/null | awk '/"PID"/ {gsub(/[" ]/,""); print $3}')"
  if [ -n "$PID" ]; then
    echo "[install] OK. Service running, PID=$PID"
  else
    echo "[install] OK. Service loaded (process may be starting up or crashed once)."
    echo "[install] Recent error log:"
    tail -n 5 "$LOG_DIR/proxy.err.log" 2>/dev/null || true
  fi
else
  echo "[install] FAILED to load service. Check logs:"
  echo "  tail -n 20 $LOG_DIR/proxy.err.log"
  exit 1
fi

echo
echo "[install] Done."
echo "[install] SOCKS5 on 127.0.0.1:1080, admin on 127.0.0.1:1081"
echo "[install] View status:  launchctl list ${LABEL}"
echo "[install] View logs:    tail -f $LOG_DIR/proxy.out.log"
echo "[install] Stop forever: ./uninstall-launchd.sh"
