#!/usr/bin/env node
/**
 * Host Switcher SOCKS5 proxy
 * - 监听 127.0.0.1:1080 做 SOCKS5 代理
 * - 监听 127.0.0.1:1081 做管理 HTTP（接收扩展推送的规则）
 * - 规则命中：把 host:port 改写到 targetHost:targetPort，直连
 * - 规则未命中：配置了上游则经上游 SOCKS5 转发（可串接 Clash），否则直连原始目标
 *
 * 启动：node proxy.js
 * 环境变量：
 *   HOSTSWITCHER_SOCKS_PORT  默认 1080
 *   HOSTSWITCHER_ADMIN_PORT  默认 1081
 *   HOSTSWITCHER_ADMIN_BODY_LIMIT  管理 POST body 字节数上限，默认 100MB
 *   HOSTSWITCHER_DATA_DIR    数据目录（rules.json），默认 ~/.hostswitcher
 *   HOSTSWITCHER_UPSTREAM    上游代理，形如 socks5://[user:pass@]host:port 或 http://[user:pass@]host:port
 *                            也可以填 auto = 自动跟随 macOS 系统代理（Clash/FlClash 开关系统代理时自动串上/断开）
 *                            填 off = 强制直连；留空 = macOS 上默认 auto，其他平台默认 off
 *   HOSTSWITCHER_UPSTREAM_FALLBACK  上游不可达时的行为：fail（默认，向客户端返回失败）| direct（回退直连）
 *   HOSTSWITCHER_UPSTREAM_REFRESH_MS  auto 模式兜底轮询间隔，默认 15000ms
 *                                     （主路径是监听系统配置变化，改代理后秒级生效）
 *   HOSTSWITCHER_SYSCONF_DIR  系统代理配置所在目录，默认 /Library/Preferences/SystemConfiguration
 */
'use strict';

const net = require('net');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile, execFileSync } = require('child_process');

const SOCKS_PORT = parseInt(process.env.HOSTSWITCHER_SOCKS_PORT || '1080', 10);
const ADMIN_PORT = parseInt(process.env.HOSTSWITCHER_ADMIN_PORT || '1081', 10);
const ADMIN_BODY_LIMIT = parseInt(process.env.HOSTSWITCHER_ADMIN_BODY_LIMIT || String(100 * 1024 * 1024), 10);

const DATA_DIR = process.env.HOSTSWITCHER_DATA_DIR
  ? path.resolve(process.env.HOSTSWITCHER_DATA_DIR)
  : path.join(os.homedir(), '.hostswitcher');
const RULES_FILE = path.join(DATA_DIR, 'rules.json');

// ---- 上游代理（可选）----
// 未命中规则的流量可以交给另一个本地 SOCKS5（如 Clash 的 mixed-port）继续处理。
// 这样即使 Chrome 的代理被扩展锁定到本代理，未命中流量也不会退化成裸直连。
function parseUpstream(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return null;

  let rest = text;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(text);
  let protocol = 'socks5';
  if (scheme) {
    const name = scheme[1].toLowerCase();
    if (/^socks5h?$/.test(name)) protocol = 'socks5';
    else if (name === 'http' || name === 'https') protocol = 'http';
    else throw new Error('不支持的 upstream 协议 "' + scheme[1] + '"，目前支持 socks5:// 与 http://');
    rest = text.slice(scheme[0].length);
  }

  let user = null;
  let pass = null;
  const at = rest.lastIndexOf('@');
  if (at !== -1) {
    const cred = rest.slice(0, at);
    rest = rest.slice(at + 1);
    const colon = cred.indexOf(':');
    if (colon === -1) {
      user = decodeURIComponent(cred);
      pass = '';
    } else {
      user = decodeURIComponent(cred.slice(0, colon));
      pass = decodeURIComponent(cred.slice(colon + 1));
    }
  }

  let host;
  let portText;
  const bracketed = /^\[([^\]]+)\]:(\d+)$/.exec(rest); // [::1]:1080
  if (bracketed) {
    host = bracketed[1];
    portText = bracketed[2];
  } else {
    const colon = rest.lastIndexOf(':');
    if (colon === -1) throw new Error('upstream 缺少端口（格式 socks5://host:port）：' + text);
    host = rest.slice(0, colon);
    portText = rest.slice(colon + 1);
  }

  const port = parseInt(portText, 10);
  if (!host) throw new Error('upstream host 为空：' + text);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error('upstream 端口非法：' + text);
  }
  return { scheme: protocol, host, port, user, pass };
}

let UPSTREAM = null;
// 'off'   = 不串联，未命中直连
// 'fixed' = 固定上游，来自 HOSTSWITCHER_UPSTREAM=socks5://...
// 'auto'  = 自动跟随 macOS 系统代理（Clash/FlClash 开/关系统代理时自动串上/断开）
//
// 默认值很关键：Chrome 的扩展级代理优先级高于系统代理，所以只要本扩展开着，
// 用户 VPN 的"系统代理"就对 Chrome 完全失效。如果这里默认 off，未命中流量会变成
// 裸直连 —— 表现就是"开了插件后 Google 打不开，必须关掉插件"。因此 macOS 上默认 auto，
// 让未命中流量自动跟随系统代理；没有开系统代理时 auto 自然退化为直连，行为不变。
const IS_DARWIN = process.platform === 'darwin';
let UPSTREAM_MODE = IS_DARWIN ? 'auto' : 'off';
{
  const rawUpstream = String(process.env.HOSTSWITCHER_UPSTREAM || '').trim();
  if (!rawUpstream) {
    // 未显式配置：macOS 用 auto，其他平台保持直连
  } else if (/^auto$/i.test(rawUpstream)) {
    UPSTREAM_MODE = 'auto';
  } else if (/^(off|none|direct)$/i.test(rawUpstream)) {
    UPSTREAM_MODE = 'off';
  } else {
    UPSTREAM_MODE = 'fixed';
    try {
      UPSTREAM = parseUpstream(rawUpstream);
    } catch (e) {
      console.error('[proxy] HOSTSWITCHER_UPSTREAM 配置错误: ' + (e && e.message ? e.message : e));
      process.exit(1);
    }
  }
}
const UPSTREAM_FALLBACK =
  String(process.env.HOSTSWITCHER_UPSTREAM_FALLBACK || 'fail').trim().toLowerCase() === 'direct'
    ? 'direct'
    : 'fail';

// ---- 自动探测系统代理（HOSTSWITCHER_UPSTREAM=auto）----
// macOS 的"系统代理"就是网络服务配置里的几个开关 + host:port；Clash 开系统代理时会把
// http/https/socks 三项一起指向它的 mixed-port。所以直接读系统配置就知道该不该串、串到哪，
// 而且天然跟随用户的开关：Clash 关掉系统代理，这里也会自动退化成直连。
const AUTO_REFRESH_MS = (() => {
  // 轮询已从"唯一检测手段"降级为"兜底保险"：主路径是 fs.watch 监听系统配置变化，
  // 连接建立时还会按 mtime 做一次即时校验。因此默认间隔可以放宽到 15s，
  // 既不再靠它保证实时性，也省掉原来每 5s 起一个 scutil 进程的开销。
  const n = parseInt(process.env.HOSTSWITCHER_UPSTREAM_REFRESH_MS || '15000', 10);
  return Number.isInteger(n) && n >= 50 ? n : 15000;
})();
let autoUpstream = null;       // auto 模式下当前解析出的上游；null = 直连
let autoLastKey = '__init__';  // 只在探测结果变化时打日志，避免刷屏
// 最近一次探测的诊断信息，通过 /status 暴露给扩展，便于 popup 提示"为什么没串上"
let autoProbe = { ok: false, error: '尚未探测', at: 0 };

// 系统代理配置文件的观察点。configd 改代理时重写的是这个 plist，
// 直接 watch 目录（configd 用 rename 原子替换，监听文件本身会丢 inode）。
// 允许覆盖：测试需要把"配置文件"指到临时目录，才能确定性地验证事件通道。
const SYSCONF_DIR = process.env.HOSTSWITCHER_SYSCONF_DIR || '/Library/Preferences/SystemConfiguration';
const SYSCONF_PLIST = path.join(SYSCONF_DIR, 'preferences.plist');
let sysconfStamp = null;       // 上次成功探测时的 mtime:size，用于跳过重复探测
let watchDebounce = null;      // 变化风暴合并（configd 一次操作会连写多个文件）

// scutil 绝对路径兜底：launchd 启动的服务 PATH 只有 /usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin，
// 不含 /usr/sbin，直接 execFile('scutil') 会 ENOENT，auto 模式会静默退化成直连。
const SCUTIL_BIN = (() => {
  // 显式覆盖（测试注入假 scutil / 非标准安装路径）
  if (process.env.HOSTSWITCHER_SCUTIL) return process.env.HOSTSWITCHER_SCUTIL;
  for (const candidate of ['/usr/sbin/scutil', '/usr/bin/scutil']) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch (_) { /* 试下一个 */ }
  }
  return 'scutil'; // 最后退回 PATH 查找
})();

// 解析 `scutil --proxy` 的输出。系统代理关闭时，host/port 键可能根本不存在，
// 只有那几个 *Enable 键。
function parseScutilProxy(stdout) {
  const kv = {};
  for (const line of String(stdout).split('\n')) {
    const m = /^\s*([A-Za-z]+)\s*:\s*(.+?)\s*$/.exec(line);
    if (m) kv[m[1]] = m[2].split(/\s+/)[0]; // 形如 "HTTPProxy : 127.0.0.1 1" 的尾巴要去掉
  }

  if (kv.SOCKSEnable === '1' && kv.SOCKSProxy && kv.SOCKSPort) {
    const port = parseInt(kv.SOCKSPort, 10);
    if (Number.isInteger(port) && port > 0 && port <= 65535) {
      return { scheme: 'socks5', host: kv.SOCKSProxy, port };
    }
  }
  if (kv.ProxyAutoConfigEnable === '1') {
    return { unsupported: 'PAC（自动代理配置）' };
  }
  // 部分 VPN 只开 HTTP/HTTPS 代理（不开 SOCKS）。HTTP 代理支持 CONNECT，可以当上游用。
  const httpHost = kv.HTTPSProxy || kv.HTTPProxy;
  const httpPort = parseInt(kv.HTTPSPort || kv.HTTPPort || '', 10);
  if ((kv.HTTPEnable === '1' || kv.HTTPSEnable === '1') && httpHost && Number.isInteger(httpPort) &&
      httpPort > 0 && httpPort <= 65535) {
    return { scheme: 'http', host: httpHost, port: httpPort };
  }
  return null;
}

// 系统代理指向本代理自己的监听端口时必须忽略，否则会自环
function isSelfUpstream(host, port) {
  const h = String(host || '').toLowerCase();
  const loopback = h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '0.0.0.0';
  return loopback && (port === SOCKS_PORT || port === ADMIN_PORT);
}

function applyAutoUpstream(next) {
  const key = next == null
    ? 'off'
    : (next.unsupported
      ? 'unsupported:' + next.unsupported
      : (next.scheme || 'socks5') + '://' + next.host + ':' + next.port);
  if (key === autoLastKey) return;
  autoLastKey = key;

  if (next == null) {
    autoUpstream = null;
    console.log('[proxy] 自动探测：系统代理未开启 -> 未命中流量直连');
  } else if (next.unsupported) {
    autoUpstream = null;
    console.log('[proxy] 自动探测：系统代理已开启，但探测到 ' + next.unsupported +
      '，无法作为上游 -> 未命中流量直连');
  } else if (isSelfUpstream(next.host, next.port)) {
    autoUpstream = null;
    console.log('[proxy] 自动探测：系统代理指向本代理自己 (' + next.host + ':' + next.port +
      ')，已忽略以防自环 -> 未命中流量直连');
  } else {
    const scheme = next.scheme === 'http' ? 'http' : 'socks5';
    autoUpstream = { scheme, host: next.host, port: next.port, user: null, pass: null };
    console.log('[proxy] 自动探测：系统代理已开启 -> 上游 ' + scheme + '://' + next.host + ':' + next.port);
  }
}

function refreshAutoUpstream() {
  // 异步刷新，绝不阻塞连接处理；探测失败则保留上一次的结果
  execFile(SCUTIL_BIN, ['--proxy'], { timeout: 3000 }, (err, stdout) => {
    if (err) {
      autoProbe = { ok: false, error: err.code || err.message || String(err), at: Date.now() };
      return;
    }
    try {
      autoProbe = { ok: true, error: null, at: Date.now() };
      sysconfStamp = readSysconfStamp();
      applyAutoUpstream(parseScutilProxy(stdout));
    } catch (e) {
      autoProbe = { ok: false, error: e && e.message ? e.message : String(e), at: Date.now() };
    }
  });
}

// 读系统配置的 mtime+size。读不到（权限/平台）就返回 null，调用方退化成纯轮询。
function readSysconfStamp() {
  try {
    const st = fs.statSync(SYSCONF_PLIST);
    return st.mtimeMs + ':' + st.size;
  } catch (_) {
    return null;
  }
}

// 建立"系统代理一改就立刻重探"的事件通道。
// 为什么不直接看 watch 的回调内容：configd 落盘是一串 rename/change 风暴，
// 回调里的 filename 并不可靠，统一按"可能变了"处理，靠去抖 + stamp 去重。
function startSysconfWatch() {
  let watcher = null;
  try {
    watcher = fs.watch(SYSCONF_DIR, { persistent: false }, (_event, filename) => {
      const name = filename ? String(filename) : '';
      // 同目录还有 IPv6/网络状态等噪音文件，只关心代理所在的那份（及其锁文件）
      if (name && !/^preferences\.plist/.test(name)) return;
      scheduleAutoRefresh();
    });
  } catch (e) {
    console.log('[proxy] 自动探测：无法监听系统配置变化（' + (e && e.message ? e.message : e) +
      '），退回 ' + AUTO_REFRESH_MS + 'ms 轮询');
    return null;
  }
  watcher.on('error', (e) => {
    console.error('[proxy] 自动探测：系统配置监听出错（' + (e && e.message ? e.message : e) +
      '），后续依赖轮询兜底');
    try { watcher.close(); } catch (_) {}
  });
  return watcher;
}

// watch 事件合并。configd 一次开关会连写多个文件、并且事件可能早于落盘完成，
// 所以触发后补两拍：100ms 先探一次（大多数情况已经够），600ms 再确认一次。
function scheduleAutoRefresh() {
  if (watchDebounce) clearTimeout(watchDebounce);
  watchDebounce = setTimeout(() => {
    watchDebounce = null;
    refreshAutoUpstream();
  }, 100);
  if (watchDebounce.unref) watchDebounce.unref();

  clearTimeout(scheduleAutoRefresh.verify);
  scheduleAutoRefresh.verify = setTimeout(() => {
    scheduleAutoRefresh.verify = null;
    refreshAutoUpstream();
  }, 600);
  if (scheduleAutoRefresh.verify.unref) scheduleAutoRefresh.verify.unref();
}

if (UPSTREAM_MODE === 'auto') {
  // 启动时同步探测一次，避免最早的几条连接落到错误的出口上
  try {
    applyAutoUpstream(parseScutilProxy(execFileSync(SCUTIL_BIN, ['--proxy'], { timeout: 3000, encoding: 'utf8' })));
    autoProbe = { ok: true, error: null, at: Date.now() };
  } catch (e) {
    autoProbe = { ok: false, error: e && (e.code || e.message) ? (e.code || e.message) : String(e), at: Date.now() };
    console.log('[proxy] 自动探测：初始读取系统代理失败（' + (e && e.message ? e.message : e) +
      '），暂时按直连处理');
  }
  sysconfStamp = readSysconfStamp();
  // 主路径：系统配置一变就重探（Clash 开关系统代理是秒级可见的）
  startSysconfWatch();
  // 兜底：watch 不可用、或被系统事件遗漏时，仍按长间隔轮询
  const autoTimer = setInterval(refreshAutoUpstream, AUTO_REFRESH_MS);
  if (autoTimer.unref) autoTimer.unref();
}

// 建连时的即时校验：即便 watch 和轮询都没来得及跑，也保证"第一条连接"就用对出口。
// 平时只 stat 一次（微秒级，stamp 没变就直接用缓存）；只有 stamp 变了才同步探一次，
// 实测 scutil --proxy 约 8ms，且这个分支只在"刚切完系统代理"时才会走到。
function ensureAutoUpstreamFresh() {
  if (UPSTREAM_MODE !== 'auto') return;
  const stamp = readSysconfStamp();
  if (stamp === null || stamp === sysconfStamp) return;
  sysconfStamp = stamp;
  try {
    applyAutoUpstream(parseScutilProxy(execFileSync(SCUTIL_BIN, ['--proxy'], {
      timeout: 1000, encoding: 'utf8',
    })));
    autoProbe = { ok: true, error: null, at: Date.now() };
  } catch (e) {
    autoProbe = { ok: false, error: e && (e.code || e.message) ? (e.code || e.message) : String(e), at: Date.now() };
  }
}

function currentUpstream() {
  return UPSTREAM_MODE === 'fixed' ? UPSTREAM : autoUpstream;
}

// ---- 持久化 & 鉴权 ----
function ensureDataDir() {
  try { fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 }); } catch (_) {}
}

function loadRulesFromDisk() {
  try {
    const raw = fs.readFileSync(RULES_FILE, 'utf8');
    const data = JSON.parse(raw);
    if (Array.isArray(data.rules)) {
      return { version: Number(data.version) || 0, rules: data.rules };
    }
  } catch (_) {}
  return { version: 0, rules: [] };
}

function saveRulesToDisk(version, rulesArr) {
  try {
    fs.writeFile(
      RULES_FILE,
      JSON.stringify({ version, rules: rulesArr, savedAt: Date.now() }),
      { mode: 0o600 },
      (e) => { if (e) console.error('[proxy] saveRules failed: ' + (e.message || e)); }
    );
  } catch (e) {
    console.error('[proxy] saveRules sync failed: ' + (e.message || e));
  }
}

ensureDataDir();
const initialState = loadRulesFromDisk();
let rules = initialState.rules;
let rulesVersion = initialState.version;

function findRule(host, port) {
  for (let i = 0; i < rules.length; i++) {
    const r = rules[i];
    if (!r || r.enabled === false) continue;
    if (typeof r.matchHost !== 'string' || r.matchHost !== host) continue;
    // matchPort 为空字符串/null/undefined 视为匹配任意端口
    if (r.matchPort != null && r.matchPort !== '' && Number(r.matchPort) !== port) continue;
    return r;
  }
  return null;
}

function ipv4ToBuffer(addr) {
  // 处理可能的 IPv4-mapped IPv6（::ffff:127.0.0.1）以及 '0.0.0.0'
  let s = addr || '0.0.0.0';
  const m = s.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i);
  if (m) s = m[1];
  const parts = s.split('.').map((n) => {
    const v = parseInt(n, 10);
    return Number.isFinite(v) && v >= 0 && v <= 255 ? v : 0;
  });
  while (parts.length < 4) parts.push(0);
  return Buffer.from([parts[0], parts[1], parts[2], parts[3]]);
}

// ---- 出站连接：直连 或 经上游代理（SOCKS5 / HTTP CONNECT）----

function upstreamLabel(up) {
  return up ? (up.scheme || 'socks5') + '://' + up.host + ':' + up.port : '(none)';
}

const SOCKS5_REPLY_TEXT = {
  0x01: 'general failure',
  0x02: 'not allowed by ruleset',
  0x03: 'network unreachable',
  0x04: 'host unreachable',
  0x05: 'connection refused',
  0x06: 'TTL expired',
  0x07: 'command not supported',
  0x08: 'address type not supported',
};

function isIPv4Literal(h) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(h);
}

// 直连目标。cb(err, sock, leftover)；registerAbort 用于取消进行中的拨号
function dialDirect(host, port, cb, registerAbort) {
  let settled = false;
  const sock = net.connect(port, host);
  if (registerAbort) registerAbort(() => { try { sock.destroy(); } catch (_) {} });
  sock.on('error', (err) => {
    if (settled) return; // 已交付，后续错误交由调用方处理
    settled = true;
    try { sock.destroy(); } catch (_) {}
    cb(err);
  });
  sock.once('connect', () => {
    if (settled) return;
    settled = true;
    cb(null, sock, null);
  });
}

// 把目标封成 SOCKS5 CONNECT 请求。
// 域名保持为域名（ATYP=0x03）交给上游解析 —— 这样上游（Clash）才能按域名规则分流，
// 同时绕开本机 /etc/hosts 与本地 DNS 的污染。
function buildSocks5ConnectRequest(host, port) {
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(port, 0);
  if (isIPv4Literal(host)) {
    return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x01]), ipv4ToBuffer(host), portBuf]);
  }
  const h = Buffer.from(String(host), 'utf8');
  if (h.length === 0 || h.length > 255) throw new Error('目标域名长度非法');
  return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, h.length]), h, portBuf]);
}

// 经上游 SOCKS5 建隧道（含 RFC1929 用户名/密码认证）。cb(err, sock, leftover)
function dialViaSocks5(up, host, port, cb, registerAbort) {
  const sock = net.connect(up.port, up.host);
  if (registerAbort) registerAbort(() => { try { sock.destroy(); } catch (_) {} });
  let settled = false;
  let buf = Buffer.alloc(0);
  let stage = 'greeting-reply';

  function cleanup() {
    sock.removeListener('data', onData);
    sock.removeListener('close', onClose);
    // 故意不摘除 error 监听：握手后若调用方还未挂上 handler，
    // 无监听的 'error' 会让进程崩溃。onError 用 settled 做幂等保护。
  }
  function finish(err, leftover) {
    if (settled) return;
    settled = true;
    cleanup();
    if (err) {
      try { sock.destroy(); } catch (_) {}
      cb(err);
      return;
    }
    cb(null, sock, leftover || null);
  }
  function failWith(message, replyCode) {
    const err = new Error(message);
    err.socksReply = typeof replyCode === 'number' ? replyCode : 0x01;
    finish(err);
  }
  function onError(err) {
    if (settled) return;
    finish(err);
  }
  function onClose() {
    if (settled) return;
    finish(new Error('上游在握手完成前关闭连接'));
  }

  function sendConnect() {
    let req;
    try {
      req = buildSocks5ConnectRequest(host, port);
    } catch (e) {
      failWith(e.message, 0x08);
      return;
    }
    stage = 'connect-reply';
    sock.write(req);
  }

  function onData(chunk) {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (stage === 'greeting-reply') {
        if (buf.length < 2) return;
        const method = buf[1];
        buf = buf.slice(2);
        if (method === 0x00) { sendConnect(); continue; }
        if (method === 0x02 && up.user != null) {
          const u = Buffer.from(up.user, 'utf8');
          const p = Buffer.from(up.pass || '', 'utf8');
          stage = 'auth-reply';
          sock.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]));
          continue;
        }
        if (method === 0xff) { failWith('上游不接受任何认证方式', 0x01); return; }
        failWith('上游返回了不支持的认证方式 0x' + method.toString(16), 0x01);
        return;
      }
      if (stage === 'auth-reply') {
        if (buf.length < 2) return;
        const status = buf[1];
        buf = buf.slice(2);
        if (status !== 0x00) { failWith('上游用户名/密码认证失败', 0x01); return; }
        sendConnect();
        continue;
      }
      if (stage === 'connect-reply') {
        if (buf.length < 4) return;
        const rep = buf[1];
        const atyp = buf[3];
        let need;
        if (atyp === 0x01) need = 10;
        else if (atyp === 0x04) need = 22;
        else if (atyp === 0x03) {
          if (buf.length < 5) return;
          need = 5 + buf[4] + 2;
        } else {
          failWith('上游返回了非法 ATYP', 0x01);
          return;
        }
        if (buf.length < need) return;
        const leftover = buf.slice(need);
        buf = Buffer.alloc(0);
        if (rep !== 0x00) {
          failWith('上游拒绝连接: ' + (SOCKS5_REPLY_TEXT[rep] || ('reply 0x' + rep.toString(16))),
            rep >= 0x01 && rep <= 0x08 ? rep : 0x01);
          return;
        }
        // 上游理论上不会在应答里捎带数据，但留个兜底避免丢字节
        finish(null, leftover.length > 0 ? leftover : null);
        return;
      }
      return;
    }
  }

  sock.on('connect', () => {
    const methods = up.user != null ? [0x00, 0x02] : [0x00];
    sock.write(Buffer.concat([Buffer.from([0x05, methods.length]), Buffer.from(methods)]));
  });
  sock.on('data', onData);
  sock.on('error', onError);
  sock.on('close', onClose);
}

// 经上游 HTTP 代理建隧道（CONNECT，支持 Basic 认证）。cb(err, sock, leftover)
// 有些 VPN 只开 HTTP/HTTPS 系统代理而不开 SOCKS，auto 模式下探测到这种配置时用这里。
function dialViaHttp(up, host, port, cb, registerAbort) {
  const sock = net.connect(up.port, up.host);
  if (registerAbort) registerAbort(() => { try { sock.destroy(); } catch (_) {} });
  let settled = false;
  let buf = Buffer.alloc(0);
  const headers = [];
  if (up.user != null) {
    const cred = Buffer.from(up.user + ':' + (up.pass || ''), 'utf8').toString('base64');
    headers.push('Proxy-Authorization: Basic ' + cred);
  }
  const authority = isIPv4Literal(host) ? host + ':' + port : host + ':' + port;
  const requestText = 'CONNECT ' + authority + ' HTTP/1.1\r\n' +
    'Host: ' + authority + '\r\n' +
    (headers.length ? headers.join('\r\n') + '\r\n' : '') +
    '\r\n';

  function cleanup() {
    sock.removeListener('data', onData);
    sock.removeListener('close', onClose);
  }
  function finish(err, leftover) {
    if (settled) return;
    settled = true;
    cleanup();
    if (err) {
      try { sock.destroy(); } catch (_) {}
      cb(err);
      return;
    }
    cb(null, sock, leftover || null);
  }
  function onError(err) {
    if (settled) return;
    finish(err);
  }
  function onClose() {
    if (settled) return;
    finish(new Error('上游在 CONNECT 完成前关闭连接'));
  }

  function onData(chunk) {
    buf = Buffer.concat([buf, chunk]);
    const headEnd = buf.indexOf('\r\n\r\n');
    if (headEnd === -1) {
      if (buf.length > 16384) finish(new Error('上游 CONNECT 应答头过大'));
      return;
    }
    const head = buf.slice(0, headEnd).toString('latin1');
    const leftover = buf.slice(headEnd + 4);
    buf = Buffer.alloc(0);
    const m = /^HTTP\/\d\.\d\s+(\d{3})/.exec(head);
    if (!m) {
      finish(new Error('上游 CONNECT 应答格式非法'));
      return;
    }
    const status = parseInt(m[1], 10);
    if (status < 200 || status >= 300) {
      const err = new Error('上游拒绝 CONNECT: HTTP ' + status);
      // 407 映射成 SOCKS5 "not allowed by ruleset"，其余按一般失败处理
      err.socksReply = status === 407 ? 0x02 : 0x01;
      finish(err);
      return;
    }
    finish(null, leftover.length > 0 ? leftover : null);
  }

  sock.on('connect', () => { sock.write(requestText); });
  sock.on('data', onData);
  sock.on('error', onError);
  sock.on('close', onClose);
}

// 按上游类型选择拨号方式
function dialViaUpstream(up, host, port, cb, registerAbort) {
  if (up.scheme === 'http') return dialViaHttp(up, host, port, cb, registerAbort);
  return dialViaSocks5(up, host, port, cb, registerAbort);
}

// ---- SOCKS5 server ----
const socksServer = net.createServer((client) => {
  const state = { stage: 0, buf: Buffer.alloc(0) };
  let target = null;
  let targetReady = false;
  let closed = false;
  let clientGone = false; // 浏览器侧已断开：拨号还在进行时用它丢弃结果，避免连接泄漏
  let abortDial = null;   // 由 dial* 注册，用于取消进行中的拨号

  function fail(reply) {
    if (closed) return;
    closed = true;
    try {
      client.write(Buffer.from([0x05, reply, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
    } catch (_) { /* socket 已关闭 */ }
    try { client.end(); } catch (_) {}
    if (target) { try { target.destroy(); } catch (_) {} }
  }

  client.on('error', () => {
    if (target) { try { target.destroy(); } catch (_) {} }
  });
  client.on('close', () => {
    clientGone = true;
    if (abortDial) { try { abortDial(); } catch (_) {} }
    if (target) { try { target.destroy(); } catch (_) {} }
  });

  client.on('data', (data) => {
    // pipe 接管后，自己的 handler 必须 return，否则同一份数据会被写两遍给 target
    if (targetReady) return;

    state.buf = Buffer.concat([state.buf, data]);

    // Stage 0: greeting [ver, nmethods, methods...]
    if (state.stage === 0) {
      if (state.buf.length < 2) return;
      const nmethods = state.buf[1];
      if (state.buf.length < 2 + nmethods) return;
      client.write(Buffer.from([0x05, 0x00])); // no auth
      state.buf = state.buf.slice(2 + nmethods);
      state.stage = 1;
    }

    // Stage 1: request [ver, cmd, rsv, atyp, addr, port]
    if (state.stage === 1) {
      if (state.buf.length < 4) return;
      const cmd = state.buf[1];
      const atyp = state.buf[3];

      if (cmd !== 0x01) { fail(0x07); return; } // unsupported cmd

      let host = '';
      let port = 0;
      let consumed = 0;

      if (atyp === 0x01) {
        // IPv4
        if (state.buf.length < 10) return;
        host = state.buf[4] + '.' + state.buf[5] + '.' + state.buf[6] + '.' + state.buf[7];
        port = state.buf.readUInt16BE(8);
        consumed = 10;
      } else if (atyp === 0x03) {
        // Domain
        if (state.buf.length < 5) return;
        const len = state.buf[4];
        if (state.buf.length < 5 + len + 2) return;
        host = state.buf.slice(5, 5 + len).toString('utf8');
        port = state.buf.readUInt16BE(5 + len);
        consumed = 5 + len + 2;
      } else if (atyp === 0x04) {
        fail(0x08); return; // IPv6 unsupported
      } else {
        fail(0x01); return; // unknown ATYP
      }

      const rule = findRule(host, port);
      const targetHost = rule ? String(rule.targetHost).trim() : host;
      const targetPort = rule && rule.targetPort != null && rule.targetPort !== ''
        ? (Number(rule.targetPort) || port)
        : port;

      // 命中规则 → 直连改写后的目标（内网/测试环境必须直连，不能又被上游代理一次）
      // 未命中 + 有可用上游 → 交给上游（如 Clash）继续处理；否则保持原行为直连
      // 建连前补一次 mtime 校验：刚切完系统代理就打开网页时，不必等 watch/轮询
      ensureAutoUpstreamFresh();
      const up = currentUpstream();
      const viaUpstream = !rule && !!up;

      const tag = rule ? '\u2713' : (viaUpstream ? '\u21e2' : ' ');
      console.log('[socks5] ' + tag + ' ' + host + ':' + port + ' -> ' + targetHost + ':' + targetPort +
        (viaUpstream ? ' via ' + upstreamLabel(up) : ''));

      // 关键：截掉 CONNECT 请求字节 + 推进 stage，
      // 否则后续 data 事件会把 CONNECT 之后的 payload 当成新的 CONNECT 再解析一遍。
      // 注意不能置 null：建隧道期间（尤其上游握手耗时）还可能继续收到数据，
      // state.buf 要继续累积，等隧道就绪后一次性 flush。
      state.buf = state.buf.slice(consumed);
      state.stage = 2;

      let triedDirectFallback = false;
      const registerAbort = (fn) => { abortDial = fn; };

      function onDialed(err, sock, leftoverFromUpstream) {
        abortDial = null; // 拨号已结束，后续由 target / 显式 destroy 负责
        if (err) {
          if (closed) return;
          // 上游不可达时按配置回退直连
          if (viaUpstream && !triedDirectFallback && UPSTREAM_FALLBACK === 'direct') {
            triedDirectFallback = true;
            console.error('[socks5] upstream ' + upstreamLabel(up) + ' 失败(' +
              (err.code || err.message) + ')，按 HOSTSWITCHER_UPSTREAM_FALLBACK=direct 回退直连');
            dialDirect(targetHost, targetPort, onDialed, registerAbort);
            return;
          }
          console.error('[socks5] target ' + targetHost + ':' + targetPort +
            ' error: ' + (err && (err.code || err.message)));
          fail(err && typeof err.socksReply === 'number' ? err.socksReply : 0x05);
          return;
        }
        if (closed || clientGone) {
          try { sock.destroy(); } catch (_) {}
          return;
        }

        // 构造 SOCKS5 BND.ADDR/BND.PORT 响应：当前实现固定报告 IPv4 0.0.0.0:<source port>，
        // 浏览器只需要这个值通过格式校验，真正的流量已通过 pipe 直接转发
        const response = Buffer.alloc(10);
        response[0] = 0x05; response[1] = 0x00; response[2] = 0x00; response[3] = 0x01;
        const bindAddr = ipv4ToBuffer(sock.localAddress || '0.0.0.0');
        bindAddr.copy(response, 4);
        response.writeUInt16BE(sock.localPort || 0, 8);
        try { client.write(response); } catch (_) { return; }

        // 上游握手应答里若捎带了数据，先回给客户端
        if (leftoverFromUpstream && leftoverFromUpstream.length > 0) {
          try { client.write(leftoverFromUpstream); } catch (_) {}
        }
        // flush CONNECT 之后已经缓冲下来的字节（一般是 TLS ClientHello 的开头）
        if (state.buf && state.buf.length > 0) {
          try { sock.write(state.buf); } catch (_) {}
        }
        state.buf = null;

        // 提前挂 error/close handler — 连接失败（如 ETIMEDOUT）时 callback 不触发
        sock.on('error', (e) => {
          if (closed) return;
          console.error('[socks5] target ' + targetHost + ':' + targetPort +
            ' error: ' + (e && (e.code || e.message)));
          fail(0x05);
        });
        sock.on('close', () => {
          if (!closed) { try { client.destroy(); } catch (_) {} }
        });

        try {
          sock.pipe(client);
          client.pipe(sock);
          target = sock;
          targetReady = true;
        } catch (_) {
          fail(0x05);
        }
      }

      if (viaUpstream) dialViaUpstream(up, targetHost, targetPort, onDialed, registerAbort);
      else dialDirect(targetHost, targetPort, onDialed, registerAbort);
    }
  });
});

socksServer.listen(SOCKS_PORT, '127.0.0.1', () => {
  console.log('[proxy] SOCKS5 listening on 127.0.0.1:' + SOCKS_PORT);
  if (UPSTREAM_MODE === 'auto') {
    console.log('[proxy] 未命中规则 -> 自动跟随系统代理（每 ' + AUTO_REFRESH_MS + 'ms 探测一次，fallback: ' +
      UPSTREAM_FALLBACK + '）');
  } else if (UPSTREAM) {
    console.log('[proxy] 未命中规则 -> 上游 ' + upstreamLabel(UPSTREAM) + '（fallback: ' + UPSTREAM_FALLBACK + '）');
  } else {
    console.log('[proxy] 未命中规则 -> 直连（可设 HOSTSWITCHER_UPSTREAM=auto 跟随系统代理，' +
      '或 socks5://127.0.0.1:7890 指定上游）');
  }
});

socksServer.on('error', (e) => {
  console.error('[proxy] SOCKS5 server error: ' + (e && e.message ? e.message : e));
});

// ---- Admin HTTP server ----
// 安全：只接受来自本机扩展的请求，拒绝任意网页跨域访问。
// 扩展的 origin 形如 chrome-extension://<id>，运行时无法预知 id，
// 因此动态反射 Origin（仅限 chrome-extension scheme），并附加 Vary 头。
function isAllowedOrigin(origin) {
  return typeof origin === 'string' && /^chrome-extension:\/\/[a-z0-9]+$/i.test(origin);
}

const adminServer = http.createServer((req, res) => {
  const origin = req.headers.origin || '';
  if (isAllowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Allow-Credentials', 'false');
  }
  // 没有 Origin 头的请求（curl、扩展 service worker 直接 fetch 不带 Origin）
  // 允许放行：本机任意进程本来就无需 CORS 即可访问 127.0.0.1
  // 这里拦截的是"网页 JS 跨域读到响应内容"的攻击面

  if (req.method === 'OPTIONS') { res.writeHead(200); res.end(); return; }

  // /status 公开（不暴露规则内容，仅返回运行状态 + 版本号用于一致性检测）
  if (req.method === 'GET' && req.url === '/status') {
    const up = currentUpstream();
    // auto 模式下附带探测诊断：扩展据此提示"为什么没串上"
    const probe = UPSTREAM_MODE === 'auto' ? autoProbe : undefined;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      running: true,
      rulesCount: rules.length,
      rulesVersion,
      socksPort: SOCKS_PORT,
      upstream: up
        ? {
          enabled: true, mode: UPSTREAM_MODE, scheme: up.scheme || 'socks5',
          host: up.host, port: up.port, fallback: UPSTREAM_FALLBACK, probe,
        }
        : {
          enabled: false, mode: UPSTREAM_MODE, fallback: UPSTREAM_FALLBACK, probe,
        },
    }));
    return;
  }

  // /rules（GET 读取、POST 写入）不鉴权：只监听 127.0.0.1，供本机扩展使用。
  // 这个工具只在本地用，加 token 只会徒增配置负担，故不做鉴权。
  if (req.url === '/rules') {
    if (req.method === 'GET') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ version: rulesVersion, rules }));
      return;
    }

    if (req.method === 'POST') {
      // 限制 body 大小，防止被本地恶意进程塞大文件
      let size = 0;
      let body = '';
      let aborted = false;
      req.on('data', (chunk) => {
        if (aborted) return;
        size += chunk.length;
        if (size > ADMIN_BODY_LIMIT) {
          aborted = true;
          try { req.destroy(); } catch (_) {}
          return;
        }
        body += chunk;
      });
      req.on('end', () => {
        if (aborted) {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'body too large' }));
          return;
        }
        try {
          const parsed = JSON.parse(body);
          // 兼容两种格式：{version, rules} 或纯数组（向后兼容）
          let nextRules, nextVersion;
          if (Array.isArray(parsed)) {
            nextRules = parsed;
            nextVersion = rulesVersion + 1;
          } else if (parsed && Array.isArray(parsed.rules)) {
            nextRules = parsed.rules;
            nextVersion = Number(parsed.version) || (rulesVersion + 1);
          } else {
            throw new Error('expected array or {version, rules}');
          }
          rules = nextRules;
          rulesVersion = nextVersion;
          saveRulesToDisk(rulesVersion, rules);
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ ok: true, count: rules.length, version: rulesVersion }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: e && e.message ? e.message : String(e) }));
        }
      });
      req.on('error', (e) => {
        if (res.writableEnded) return;
        try {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: e && e.message ? e.message : String(e) }));
        } catch (_) {}
      });
      return;
    }
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not Found');
});

adminServer.listen(ADMIN_PORT, '127.0.0.1', () => {
  console.log('[proxy] Admin HTTP listening on 127.0.0.1:' + ADMIN_PORT);
});

adminServer.on('error', (e) => {
  console.error('[proxy] Admin server error: ' + (e && e.message ? e.message : e));
});

function shutdown() {
  console.log('\n[proxy] Shutting down...');
  // 同步保存规则，确保退出时不丢失
  try {
    fs.writeFileSync(RULES_FILE, JSON.stringify({ version: rulesVersion, rules, savedAt: Date.now() }), { mode: 0o600 });
  } catch (e) {
    console.error('[proxy] shutdown save failed: ' + (e.message || e));
  }
  try { socksServer.close(); } catch (_) {}
  try { adminServer.close(); } catch (_) {}
  setTimeout(() => process.exit(0), 100);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
