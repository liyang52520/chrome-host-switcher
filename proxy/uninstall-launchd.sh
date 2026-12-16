#!/bin/bash
# uninstall-launchd.sh - 卸载 Host Switcher 代理服务
# 卸载后代理进程停止，重启电脑后也不会再自动拉起。
# 规则数据 ~/.hostswitcher/rules.json 保留（可手动删除整个目录）。
#
# 用法：./uninstall-launchd.sh

set -e

LABEL="com.hostswitcher.proxy"
PLIST="$HOME/Library/LaunchAgents/${LABEL}.plist"

if [ ! -f "$PLIST" ]; then
  echo "[uninstall] plist not found at $PLIST"
  echo "[uninstall] service is not installed, nothing to do."
  exit 0
fi

echo "[uninstall] unloading $LABEL..."
launchctl unload "$PLIST" 2>/dev/null || true

rm -f "$PLIST"
echo "[uninstall] removed plist: $PLIST"

# 确认进程已停
if pgrep -f "proxy.js" >/dev/null 2>&1; then
  echo "[uninstall] process still running, killing..."
  pkill -f "proxy.js" 2>/dev/null || true
fi

echo "[uninstall] Done. ~/.hostswitcher/ data left untouched."
