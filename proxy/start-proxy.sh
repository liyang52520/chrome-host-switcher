#!/bin/bash
# start-proxy.sh - 启动 Host Switcher SOCKS5 代理（前台运行）
# 用法：./start-proxy.sh
# 停止：Ctrl+C
#
# 常用环境变量（会原样传给 proxy.js）：
#   （默认）                                          macOS 上自动跟随系统代理（Clash/FlClash 开关系统代理即自动串上/断开）
#   HOSTSWITCHER_UPSTREAM=auto                      显式开启自动跟随（等价于默认）
#   HOSTSWITCHER_UPSTREAM=off                       强制直连，未命中流量不走任何上游
#   HOSTSWITCHER_UPSTREAM=socks5://127.0.0.1:7890   指定固定的上游
#   HOSTSWITCHER_UPSTREAM_FALLBACK=direct           上游挂了就回退直连
#   HOSTSWITCHER_SOCKS_PORT=1080                    监听端口

set -e
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

if [ ! -f proxy.js ]; then
  echo "ERROR: proxy.js not found in $SCRIPT_DIR" >&2
  exit 1
fi

# 检查 node
if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: node not found. Install Node.js first (brew install node)." >&2
  exit 1
fi

echo "[start-proxy] launching proxy.js"
echo "[start-proxy] press Ctrl+C to stop"
echo
exec node proxy.js
