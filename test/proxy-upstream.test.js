// proxy-upstream.test.js - proxy.js 上游串联（Clash 等）集成测试
// 每个用例拉起一个独立的 proxy.js 子进程（独立端口 + 独立数据目录），
// 配一个 mock SOCKS5 上游和一个 mock 目标服务器，验证真实的握手与中继。
'use strict';

const net = require('net');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const PROXY_JS = path.join(__dirname, '..', 'proxy', 'proxy.js');
let pass = 0, fail = 0;
function eq(label, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) { pass++; console.log('  ✓', label); }
  else { fail++; console.log('  ✗', label, '\n     got :', JSON.stringify(got), '\n     want:', JSON.stringify(want)); }
}

// ---- 基础设施 ----

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

// 一个回显服务器，充当"被直连的目标"
function startEchoServer() {
  const server = net.createServer((sock) => {
    sock.on('error', () => {});
    sock.on('data', (d) => sock.write(Buffer.concat([Buffer.from('ECHO:'), d])));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        stop: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

// 一个 mock SOCKS5 上游：记录收到的 CONNECT 请求，握手成功后扮演回显中继
function startMockUpstream(opts = {}) {
  const log = [];
  const requireAuth = !!opts.requireAuth;
  const server = net.createServer((sock) => {
    let stage = 'greet';
    let buf = Buffer.alloc(0);
    sock.on('error', () => {});
    sock.on('data', (chunk) => {
      if (stage === 'relay') {
        sock.write(Buffer.concat([Buffer.from('VIA-UPSTREAM:'), chunk]));
        return;
      }
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (stage === 'greet') {
          if (buf.length < 2) return;
          const nm = buf[1];
          if (buf.length < 2 + nm) return;
          buf = buf.slice(2 + nm);
          if (requireAuth) { stage = 'auth'; sock.write(Buffer.from([0x05, 0x02])); }
          else { stage = 'req'; sock.write(Buffer.from([0x05, 0x00])); }
          continue;
        }
        if (stage === 'auth') {
          if (buf.length < 2) return;
          const ulen = buf[1];
          if (buf.length < 3 + ulen) return;
          const plen = buf[2 + ulen];
          if (buf.length < 3 + ulen + plen) return;
          const user = buf.slice(2, 2 + ulen).toString();
          const password = buf.slice(3 + ulen, 3 + ulen + plen).toString();
          log.push({ auth: { user, password } });
          buf = buf.slice(3 + ulen + plen);
          stage = 'req';
          sock.write(Buffer.from([0x01, user === opts.user && password === opts.password ? 0x00 : 0x01]));
          continue;
        }
        if (stage === 'req') {
          if (buf.length < 4) return;
          const atyp = buf[3];
          let host, port, need;
          if (atyp === 0x01) {
            if (buf.length < 10) return;
            host = buf.slice(4, 8).join('.');
            port = buf.readUInt16BE(8);
            need = 10;
          } else if (atyp === 0x03) {
            if (buf.length < 5) return;
            const l = buf[4];
            if (buf.length < 5 + l + 2) return;
            host = buf.slice(5, 5 + l).toString();
            port = buf.readUInt16BE(5 + l);
            need = 5 + l + 2;
          } else {
            sock.destroy();
            return;
          }
          buf = buf.slice(need);
          log.push({ atyp, host, port });
          sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          stage = 'relay';
          return;
        }
        return;
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        log,
        stop: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

// 一个 mock HTTP 代理：接受 CONNECT，记录请求行，随后扮演回显中继
function startMockHttpUpstream() {
  const log = [];
  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    let relay = false;
    sock.on('error', () => {});
    sock.on('data', (chunk) => {
      if (relay) {
        sock.write(Buffer.concat([Buffer.from('VIA-HTTP:'), chunk]));
        return;
      }
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf('\r\n\r\n');
      if (end === -1) return;
      const head = buf.slice(0, end).toString('latin1');
      const firstLine = head.split('\r\n')[0];
      const m = /^CONNECT\s+(\S+)\s+HTTP\/1\.[01]$/.exec(firstLine);
      log.push({ authority: m ? m[1] : null, head });
      sock.write(Buffer.from('HTTP/1.1 200 Connection Established\r\n\r\n'));
      relay = true;
      const leftover = buf.slice(end + 4);
      if (leftover.length) sock.write(Buffer.concat([Buffer.from('VIA-HTTP:'), leftover]));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        log,
        stop: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function httpGet(port, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'GET' }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

// 拉起一个隔离的 proxy.js 子进程
async function startProxy(extraEnv = {}) {
  const socksPort = await freePort();
  const adminPort = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hostswitcher-test-'));

  // 显式构造环境，避免宿主机上已设的 HOSTSWITCHER_* 泄漏进测试
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k.startsWith('HOSTSWITCHER_')) delete env[k];
  }
  Object.assign(env, {
    HOSTSWITCHER_SOCKS_PORT: String(socksPort),
    HOSTSWITCHER_ADMIN_PORT: String(adminPort),
    HOSTSWITCHER_DATA_DIR: dataDir,
  }, extraEnv);

  // extraEnv 可能覆盖端口（auto 模式的自环测试需要提前知道端口号）
  const effectiveSocksPort = Number(env.HOSTSWITCHER_SOCKS_PORT);
  const effectiveAdminPort = Number(env.HOSTSWITCHER_ADMIN_PORT);

  const child = spawn(process.execPath, [PROXY_JS], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });

  const deadline = Date.now() + 8000;
  for (;;) {
    if (Date.now() > deadline) {
      child.kill('SIGKILL');
      throw new Error('proxy 启动超时:\n' + output);
    }
    try {
      const res = await httpGet(effectiveAdminPort, '/status');
      if (res.status === 200) break;
    } catch (_) { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 50));
  }

  return {
    socksPort: effectiveSocksPort,
    adminPort: effectiveAdminPort,
    get output() { return output; },
    pushRules: (rules) => new Promise((resolve, reject) => {
      const payload = JSON.stringify({ version: 1, rules });
      const req = http.request({
        host: '127.0.0.1', port: adminPort, path: '/rules', method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
      }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      });
      req.on('error', reject);
      req.end(payload);
    }),
    stop: async () => {
      child.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 50));
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

function buildConnectRequest(host, port) {
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(port, 0);
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    const parts = host.split('.').map(Number);
    return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x01, ...parts]), portBuf]);
  }
  const h = Buffer.from(host, 'utf8');
  return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, h.length]), h, portBuf]);
}

// 通过 proxy 建立 SOCKS5 连接，返回 { sock, rep }
function socks5Connect(proxyPort, host, port) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(proxyPort, '127.0.0.1');
    let buf = Buffer.alloc(0);
    let stage = 'greet';
    const timer = setTimeout(() => { sock.destroy(); reject(new Error('SOCKS5 握手超时')); }, 5000);
    sock.on('error', (e) => { clearTimeout(timer); reject(e); });
    sock.on('connect', () => sock.write(Buffer.from([0x05, 0x01, 0x00])));
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (stage === 'greet') {
          if (buf.length < 2) return;
          buf = buf.slice(2);
          sock.write(buildConnectRequest(host, port));
          stage = 'reply';
          continue;
        }
        if (stage === 'reply') {
          if (buf.length < 4) return;
          const rep = buf[1];
          const atyp = buf[3];
          let need;
          if (atyp === 0x01) need = 10;
          else if (atyp === 0x04) need = 22;
          else if (atyp === 0x03) {
            if (buf.length < 5) return;
            need = 5 + buf[4] + 2;
          } else { clearTimeout(timer); reject(new Error('非法 ATYP')); return; }
          if (buf.length < need) return;
          buf = buf.slice(need);
          clearTimeout(timer);
          stage = 'done';
          resolve({ sock, rep });
          return;
        }
        return;
      }
    });
  });
}

function readOnce(sock, ms = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('读取超时')), ms);
    sock.once('data', (d) => { clearTimeout(timer); resolve(d); });
  });
}

async function waitFor(fn, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let ok = false;
    try { ok = await fn(); } catch (_) {}
    if (ok) return true;
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
}

// ---- auto 模式：伪造 scutil，用来精确控制"系统代理"的读数与开关 ----

function makeFakeScutil() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hostswitcher-fakescutil-'));
  const fixture = path.join(dir, 'proxy.plist');
  writeSystemProxy(fixture, { socksEnabled: false });
  fs.writeFileSync(path.join(dir, 'scutil'), '#!/bin/sh\nexec cat ' + fixture + '\n', { mode: 0o755 });
  // proxy.js 优先用 /usr/sbin/scutil 绝对路径（launchd 的 PATH 不含 /usr/sbin），
  // 所以测试必须显式覆盖 HOSTSWITCHER_SCUTIL，不能只靠 PATH 注入。
  return {
    dir,
    fixture,
    env: { PATH: dir + ':' + process.env.PATH, HOSTSWITCHER_SCUTIL: path.join(dir, 'scutil') },
  };
}

// 一个"假系统配置目录"：里面放 preferences.plist，供 fs.watch 监听。
// write 时先写临时文件再 rename，复刻 configd 的原子替换落盘方式。
function makeFakeSysconfDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hostswitcher-sysconf-'));
  const plist = path.join(dir, 'preferences.plist');
  fs.writeFileSync(plist, 'initial');
  return {
    dir,
    plist,
    touch(text = String(Date.now())) {
      const tmp = plist + '.tmp';
      fs.writeFileSync(tmp, text);
      fs.renameSync(tmp, plist);
    },
  };
}

// 写出 `scutil --proxy` 的等价输出
function writeSystemProxy(file, opts) {
  const lines = ['<dictionary> {'];
  if (opts.httpOnly) {
    lines.push('  HTTPEnable : 1', '  HTTPPort : ' + opts.httpPort, '  HTTPProxy : 127.0.0.1');
    lines.push('  HTTPSEnable : 1', '  HTTPSPort : ' + opts.httpPort, '  HTTPSProxy : 127.0.0.1');
    lines.push('  SOCKSEnable : 0');
  } else if (opts.socksEnabled) {
    lines.push('  SOCKSEnable : 1', '  SOCKSPort : ' + opts.socksPort, '  SOCKSProxy : ' + (opts.socksHost || '127.0.0.1'));
    lines.push('  HTTPEnable : 1', '  HTTPPort : ' + opts.socksPort, '  HTTPProxy : ' + (opts.socksHost || '127.0.0.1'));
  } else {
    lines.push('  HTTPEnable : 0', '  HTTPSEnable : 0', '  ProxyAutoConfigEnable : 0', '  SOCKSEnable : 0');
  }
  lines.push('}');
  fs.writeFileSync(file, lines.join('\n') + '\n');
}

async function statusUpstream(proxy) {
  return JSON.parse((await httpGet(proxy.adminPort, '/status')).body).upstream;
}

// ---- 用例 ----

async function main() {
  console.log('== 未命中规则 → 经上游 SOCKS5，域名原样透传 ==');
  {
    const upstream = await startMockUpstream();
    const proxy = await startProxy({ HOSTSWITCHER_UPSTREAM: 'socks5://127.0.0.1:' + upstream.port });
    try {
      const { sock, rep } = await socks5Connect(proxy.socksPort, 'unmatched.test', 8080);
      eq('CONNECT 成功', rep, 0);
      eq('上游收到 1 条请求', upstream.log.length, 1);
      eq('上游看到的 ATYP = 域名(3)', upstream.log[0].atyp, 3);
      eq('域名未被本机解析，原样透传', upstream.log[0].host, 'unmatched.test');
      eq('端口透传', upstream.log[0].port, 8080);
      sock.write(Buffer.from('ping'));
      eq('经上游中继回包', (await readOnce(sock)).toString(), 'VIA-UPSTREAM:ping');
      sock.destroy();

      const status = JSON.parse((await httpGet(proxy.adminPort, '/status')).body);
      eq('/status 报告 upstream.enabled', status.upstream.enabled, true);
      eq('/status 报告 upstream.port', status.upstream.port, upstream.port);
      eq('/status 不泄露凭据字段', 'user' in status.upstream || 'pass' in status.upstream, false);
    } finally { await proxy.stop(); await upstream.stop(); }
  }

  console.log('\n== 命中规则 → 直连改写后的目标，不经上游 ==');
  {
    const upstream = await startMockUpstream();
    const echo = await startEchoServer();
    const proxy = await startProxy({ HOSTSWITCHER_UPSTREAM: 'socks5://127.0.0.1:' + upstream.port });
    try {
      const pushed = await proxy.pushRules([
        { matchHost: 'matched.test', matchPort: '', targetHost: '127.0.0.1', targetPort: String(echo.port), enabled: true },
      ]);
      eq('规则下发成功', pushed.status, 200);

      const { sock, rep } = await socks5Connect(proxy.socksPort, 'matched.test', 80);
      eq('CONNECT 成功', rep, 0);
      sock.write(Buffer.from('hello'));
      eq('连到的是直连目标（非上游）', (await readOnce(sock)).toString(), 'ECHO:hello');
      eq('上游完全没收到请求', upstream.log.length, 0);
      sock.destroy();
    } finally { await proxy.stop(); await upstream.stop(); await echo.stop(); }
  }

  console.log('\n== 上游不可达 + fallback=fail（默认）→ 向客户端返回失败 ==');
  {
    const deadPort = await freePort();
    const proxy = await startProxy({ HOSTSWITCHER_UPSTREAM: 'socks5://127.0.0.1:' + deadPort });
    try {
      const { sock, rep } = await socks5Connect(proxy.socksPort, 'unmatched.test', 8080);
      eq('返回非 0 失败码', rep !== 0, true);
      eq('返回 connection refused(5)', rep, 5);
      sock.destroy();
    } finally { await proxy.stop(); }
  }

  console.log('\n== 上游不可达 + fallback=direct → 回退直连 ==');
  {
    const echo = await startEchoServer();
    const deadPort = await freePort();
    const proxy = await startProxy({
      HOSTSWITCHER_UPSTREAM: 'socks5://127.0.0.1:' + deadPort,
      HOSTSWITCHER_UPSTREAM_FALLBACK: 'direct',
    });
    try {
      const { sock, rep } = await socks5Connect(proxy.socksPort, '127.0.0.1', echo.port);
      eq('CONNECT 成功（未因上游挂掉而失败）', rep, 0);
      sock.write(Buffer.from('fallback'));
      eq('回退后直连成功', (await readOnce(sock)).toString(), 'ECHO:fallback');
      sock.destroy();
    } finally { await proxy.stop(); await echo.stop(); }
  }

  console.log('\n== 上游要求用户名/密码认证 ==');
  {
    const upstream = await startMockUpstream({ requireAuth: true, user: 'clash', password: 's3cret' });
    const proxy = await startProxy({
      HOSTSWITCHER_UPSTREAM: 'socks5://clash:s3cret@127.0.0.1:' + upstream.port,
    });
    try {
      const { sock, rep } = await socks5Connect(proxy.socksPort, 'unmatched.test', 443);
      eq('认证后 CONNECT 成功', rep, 0);
      eq('上游收到凭据', upstream.log[0] && upstream.log[0].auth, { user: 'clash', password: 's3cret' });
      eq('上游随后收到目标请求', upstream.log[1] && upstream.log[1].host, 'unmatched.test');
      sock.destroy();
    } finally { await proxy.stop(); await upstream.stop(); }
  }

  console.log('\n== 未配置上游 → 保持原行为（直连）==');
  {
    const echo = await startEchoServer();
    // macOS 上默认 auto，会跟随本机真实的系统代理；测试里显式 off 才能验证"直连"语义
    const proxy = await startProxy({ HOSTSWITCHER_UPSTREAM: 'off' });
    try {
      const status = JSON.parse((await httpGet(proxy.adminPort, '/status')).body);
      eq('/status 报告 upstream 关闭', status.upstream.enabled, false);
      const { sock, rep } = await socks5Connect(proxy.socksPort, '127.0.0.1', echo.port);
      eq('直连成功', rep, 0);
      sock.write(Buffer.from('direct'));
      eq('未配置上游时直连回显', (await readOnce(sock)).toString(), 'ECHO:direct');
      sock.destroy();
    } finally { await proxy.stop(); await echo.stop(); }
  }

  console.log('\n== 浏览器中途断开 → 不泄漏拨号中的连接 ==');
  {
    // 一个"慢上游"：接受连接但永不回复握手，模拟卡住的上游
    let accepted = 0;
    let closedByProxy = 0;
    const slow = net.createServer((sock) => {
      accepted++;
      sock.resume(); // 必须读，否则 paused 的 socket 不会处理 EOF，也就不会有 'close'
      sock.on('error', () => {});
      sock.on('close', () => { closedByProxy++; });
    });
    await new Promise((r) => slow.listen(0, '127.0.0.1', r));
    const proxy = await startProxy({ HOSTSWITCHER_UPSTREAM: 'socks5://127.0.0.1:' + slow.address().port });
    try {
      const raw = net.connect(proxy.socksPort, '127.0.0.1');
      await new Promise((r) => raw.on('connect', r));
      raw.write(Buffer.from([0x05, 0x01, 0x00]));
      await new Promise((r) => setTimeout(r, 100));
      raw.write(buildConnectRequest('unmatched.test', 8080));
      await new Promise((r) => setTimeout(r, 100));
      raw.destroy(); // 浏览器侧直接断开，此时上游握手还卡着
      await new Promise((r) => setTimeout(r, 400));
      eq('上游确实被连上过', accepted, 1);
      eq('浏览器断开后，进行中的上游连接被回收', closedByProxy, 1);
    } finally {
      await proxy.stop();
      await new Promise((r) => slow.close(r));
    }
  }

  console.log('\n== auto 模式：系统代理关闭 -> 直连 ==');
  {
    const fake = makeFakeScutil();
    const echo = await startEchoServer();
    const proxy = await startProxy({ HOSTSWITCHER_UPSTREAM: 'auto', ...fake.env });
    try {
      const up = await statusUpstream(proxy);
      eq('upstream 未启用', up.enabled, false);
      eq('mode 标记为 auto', up.mode, 'auto');

      const { sock, rep } = await socks5Connect(proxy.socksPort, '127.0.0.1', echo.port);
      eq('直连成功', rep, 0);
      sock.write(Buffer.from('auto-off'));
      eq('系统代理关闭时直连', (await readOnce(sock)).toString(), 'ECHO:auto-off');
      sock.destroy();
      eq('日志说明了为何直连', /系统代理未开启/.test(proxy.output), true);
    } finally { await proxy.stop(); await echo.stop(); }
  }

  console.log('\n== auto 模式：系统代理开启 -> 自动串上上游 ==');
  {
    const upstream = await startMockUpstream();
    const fake = makeFakeScutil();
    writeSystemProxy(fake.fixture, { socksEnabled: true, socksPort: upstream.port });
    const proxy = await startProxy({ HOSTSWITCHER_UPSTREAM: 'auto', ...fake.env });
    try {
      const up = await statusUpstream(proxy);
      eq('upstream 已启用', up.enabled, true);
      eq('从系统代理读到端口', up.port, upstream.port);
      eq('从系统代理读到地址', up.host, '127.0.0.1');

      const { sock, rep } = await socks5Connect(proxy.socksPort, 'unmatched.test', 8080);
      eq('CONNECT 成功', rep, 0);
      eq('上游收到请求', upstream.log.length, 1);
      eq('域名原样透传', upstream.log[0].host, 'unmatched.test');
      sock.write(Buffer.from('auto-on'));
      eq('经上游中继回包', (await readOnce(sock)).toString(), 'VIA-UPSTREAM:auto-on');
      sock.destroy();
      eq('日志报告了探测到的上游', /自动探测：系统代理已开启/.test(proxy.output), true);
    } finally { await proxy.stop(); await upstream.stop(); }
  }

  console.log('\n== auto 模式：系统代理指向本代理自己 -> 忽略防自环 ==');
  {
    const ownPort = await freePort();
    const echo = await startEchoServer();
    const fake = makeFakeScutil();
    writeSystemProxy(fake.fixture, { socksEnabled: true, socksPort: ownPort });
    const proxy = await startProxy({
      HOSTSWITCHER_UPSTREAM: 'auto',
      HOSTSWITCHER_SOCKS_PORT: String(ownPort),
      ...fake.env,
    });
    try {
      eq('代理确实监听在 ownPort', proxy.socksPort, ownPort);
      const up = await statusUpstream(proxy);
      eq('自环上游被忽略', up.enabled, false);
      eq('日志提示了自环', /指向本代理自己/.test(proxy.output), true);

      // 若未做防自环，这条连接会打回自己形成递归；这里应当正常直连
      const { sock, rep } = await socks5Connect(proxy.socksPort, '127.0.0.1', echo.port);
      eq('仍能正常直连（没有递归）', rep, 0);
      sock.write(Buffer.from('noloop'));
      eq('直连回显正确', (await readOnce(sock)).toString(), 'ECHO:noloop');
      sock.destroy();
    } finally { await proxy.stop(); await echo.stop(); }
  }

  console.log('\n== auto 模式：只开了 HTTP 代理 -> 用 CONNECT 串上 ==');
  {
    const upstream = await startMockHttpUpstream();
    const fake = makeFakeScutil();
    writeSystemProxy(fake.fixture, { httpOnly: true, httpPort: upstream.port });
    const proxy = await startProxy({ HOSTSWITCHER_UPSTREAM: 'auto', ...fake.env });
    try {
      const up = await statusUpstream(proxy);
      eq('HTTP 代理被当作上游', up.enabled, true);
      eq('标记为 http scheme', up.scheme, 'http');
      eq('读到 HTTP 端口', up.port, upstream.port);

      const { sock, rep } = await socks5Connect(proxy.socksPort, 'httponly.test', 443);
      eq('CONNECT 成功', rep, 0);
      eq('HTTP 上游收到 CONNECT', upstream.log.length, 1);
      eq('CONNECT 目标是域名:端口', upstream.log[0].authority, 'httponly.test:443');
      sock.write(Buffer.from('via-http'));
      eq('经 HTTP 上游中继回包', (await readOnce(sock)).toString(), 'VIA-HTTP:via-http');
      sock.destroy();
    } finally { await proxy.stop(); await upstream.stop(); }
  }

  console.log('\n== 默认（未设 HOSTSWITCHER_UPSTREAM）-> macOS 自动跟随系统代理 ==');
  {
    const upstream = await startMockUpstream();
    const fake = makeFakeScutil();
    writeSystemProxy(fake.fixture, { socksEnabled: true, socksPort: upstream.port });
    const proxy = await startProxy({ ...fake.env });
    try {
      const up = await statusUpstream(proxy);
      eq('默认即为 auto 模式', up.mode, 'auto');
      eq('默认自动串上系统代理', up.enabled, true);
      const { sock, rep } = await socks5Connect(proxy.socksPort, 'default.test', 443);
      eq('默认配置下未命中流量走上游', rep, 0);
      sock.write(Buffer.from('d'));
      await readOnce(sock);
      sock.destroy();
      eq('上游确实收到请求', upstream.log.some((e) => e.host === 'default.test'), true);
    } finally { await proxy.stop(); await upstream.stop(); }
  }

  console.log('\n== HOSTSWITCHER_UPSTREAM=off -> 强制直连，不跟随系统代理 ==');
  {
    const upstream = await startMockUpstream();
    const fake = makeFakeScutil();
    writeSystemProxy(fake.fixture, { socksEnabled: true, socksPort: upstream.port });
    const echo = await startEchoServer();
    const proxy = await startProxy({ HOSTSWITCHER_UPSTREAM: 'off', ...fake.env });
    try {
      const up = await statusUpstream(proxy);
      eq('mode 为 off', up.mode, 'off');
      eq('未启用上游', up.enabled, false);
      const { sock, rep } = await socks5Connect(proxy.socksPort, '127.0.0.1', echo.port);
      eq('直连成功', rep, 0);
      sock.write(Buffer.from('off'));
      eq('强制直连回显', (await readOnce(sock)).toString(), 'ECHO:off');
      sock.destroy();
    } finally { await proxy.stop(); await echo.stop(); await upstream.stop(); }
  }

  console.log('\n== launchd 精简 PATH 下仍能找到 scutil ==');
  {
    const fake = makeFakeScutil();
    writeSystemProxy(fake.fixture, { socksEnabled: false });
    // 不注入 HOSTSWITCHER_SCUTIL，只给一个不含 /usr/sbin 的 PATH，
    // 模拟 launchd 服务的运行环境
    const proxy = await startProxy({
      PATH: '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin',
      HOSTSWITCHER_UPSTREAM: 'auto',
    });
    try {
      const up = await statusUpstream(proxy);
      eq('探测没有因为 ENOENT 失败', up.probe && up.probe.ok, true);
      eq('mode 仍为 auto', up.mode, 'auto');
    } finally { await proxy.stop(); }
  }

  console.log('\n== auto 模式：动态跟随系统代理的开关 ==');
  {
    const upstream = await startMockUpstream();
    const fake = makeFakeScutil();
    const proxy = await startProxy({
      HOSTSWITCHER_UPSTREAM: 'auto',
      HOSTSWITCHER_UPSTREAM_REFRESH_MS: '150',
      ...fake.env,
    });
    try {
      eq('初始为关闭', (await statusUpstream(proxy)).enabled, false);

      // 用户打开 Clash 的系统代理
      writeSystemProxy(fake.fixture, { socksEnabled: true, socksPort: upstream.port });
      eq('开启后自动串上',
        await waitFor(async () => (await statusUpstream(proxy)).enabled === true), true);

      const on = await socks5Connect(proxy.socksPort, 'flip.test', 443);
      eq('开启后流量走上游', on.rep, 0);
      on.sock.write(Buffer.from('x'));
      await readOnce(on.sock);
      on.sock.destroy();
      eq('上游收到 flip.test', upstream.log.some((e) => e.host === 'flip.test'), true);

      // 用户又关掉系统代理
      writeSystemProxy(fake.fixture, { socksEnabled: false });
      eq('关闭后自动断开',
        await waitFor(async () => (await statusUpstream(proxy)).enabled === false), true);
      eq('关闭后日志有变化记录', /系统代理未开启/.test(proxy.output), true);
    } finally { await proxy.stop(); await upstream.stop(); }
  }

  console.log('\n== auto 模式：轮询关到很慢，仅靠配置变化事件也能秒级跟随 ==');
  {
    // 把兜底轮询拉到 1 小时，任何"跟上变化"都只可能来自 fs.watch / 建连校验
    const upstream = await startMockUpstream();
    const fake = makeFakeScutil();
    const sysconf = makeFakeSysconfDir();
    const proxy = await startProxy({
      HOSTSWITCHER_UPSTREAM: 'auto',
      HOSTSWITCHER_UPSTREAM_REFRESH_MS: String(60 * 60 * 1000),
      HOSTSWITCHER_SYSCONF_DIR: sysconf.dir,
      ...fake.env,
    });
    try {
      eq('初始为关闭', (await statusUpstream(proxy)).enabled, false);

      // 模拟 Clash 打开系统代理：改 scutil 读数 + 触发配置目录事件
      writeSystemProxy(fake.fixture, { socksEnabled: true, socksPort: upstream.port });
      sysconf.touch();
      const t0 = Date.now();
      eq('靠事件在 2s 内串上',
        await waitFor(async () => (await statusUpstream(proxy)).enabled === true, 2000), true);
      const onLatency = Date.now() - t0;
      eq('串上延迟 < 1500ms', onLatency < 1500, true);
      console.log('     （实测 ' + onLatency + 'ms）');

      // 再关掉：同样不能依赖轮询
      writeSystemProxy(fake.fixture, { socksEnabled: false });
      sysconf.touch();
      const t1 = Date.now();
      eq('靠事件在 2s 内断开',
        await waitFor(async () => (await statusUpstream(proxy)).enabled === false, 2000), true);
      const offLatency = Date.now() - t1;
      eq('断开延迟 < 1500ms', offLatency < 1500, true);
      console.log('     （实测 ' + offLatency + 'ms）');
    } finally { await proxy.stop(); await upstream.stop(); }
  }

  console.log('\n== auto 模式：配置文件变了但事件没到，建连时也立刻纠正 ==');
  {
    const upstream = await startMockUpstream();
    const fake = makeFakeScutil();
    const sysconf = makeFakeSysconfDir();
    const proxy = await startProxy({
      HOSTSWITCHER_UPSTREAM: 'auto',
      HOSTSWITCHER_UPSTREAM_REFRESH_MS: String(60 * 60 * 1000),
      HOSTSWITCHER_SYSCONF_DIR: sysconf.dir,
      ...fake.env,
    });
    try {
      eq('初始为关闭', (await statusUpstream(proxy)).enabled, false);

      // 只改文件、不产生任何 watch 事件（模拟事件丢失 / 监听不可用）
      writeSystemProxy(fake.fixture, { socksEnabled: true, socksPort: upstream.port });
      fs.writeFileSync(sysconf.plist, 'changed-without-event');
      await new Promise((r) => setTimeout(r, 150)); // 让可能的 watch 事件先过去

      // 此时第一条未命中连接必须直接走对出口，而不是先直连再等下一轮
      const { sock, rep } = await socks5Connect(proxy.socksPort, 'stale.test', 443);
      eq('建连成功', rep, 0);
      sock.write(Buffer.from('s'));
      await readOnce(sock);
      sock.destroy();
      eq('这一条就已经走上游', upstream.log.some((e) => e.host === 'stale.test'), true);
    } finally { await proxy.stop(); await upstream.stop(); }
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error('\n测试执行失败:', e && e.stack ? e.stack : e);
  process.exit(1);
});
