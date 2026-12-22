<div align="center">
  <img src="extension/icons/icon.svg" width="120" alt="Chrome Host Switcher" />
</div>

<h1 align="center">Chrome Host Switcher</h1>

<p align="center">
  在 Chrome 里按 <code>host:port</code> 改写 TCP 连接目标 —— 像 SwitchHosts，但支持端口，且不影响 URL 与 HTTPS 证书
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Manifest-V3-4285F4?logo=google-chrome&logoColor=white" alt="Manifest V3">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D18-339933?logo=node.js&logoColor=white" alt="Node.js">
  <img src="https://img.shields.io/badge/SOCKS5-Proxy-FF6B6B" alt="SOCKS5">
  <img src="https://img.shields.io/badge/License-MIT-blue" alt="License">
</p>

---

## 这个工具解决什么问题

改 `/etc/hosts` 有两个硬限制：**只能配 IP**，而且**改完要刷 DNS**。更麻烦的是它会影响整台机器 —— 你的 VPN、其他浏览器、命令行全都跟着变。

Chrome Host Switcher 把这些限制去掉了：

- **精确到端口** —— `10.0.0.1:8443` 只接管 `secure.example.com:8443`，同域名的 443 不受影响
- **只在 Chrome 生效** —— 基于 `chrome.proxy` 的扩展级代理，不碰系统 hosts、不影响其他程序
- **URL 和证书都不变** —— 走的是 TCP 连接级转发，不是 HTTP 代理，地址栏还是原域名，HTTPS 照常校验
- **即改即用** —— 图形界面按组管理，编辑自动保存，不需要清 DNS 缓存
- **和 VPN 共存** —— 未命中的流量自动跟随系统代理，不用为了上 Google 关掉插件

典型场景：本地开发时把测试域名的流量指到内网环境。

---

## 快速开始

### 前置要求

- [Chrome](https://www.google.com/chrome) 浏览器
- [Node.js](https://nodejs.org) ≥ 18（macOS 推荐 `brew install node`）

### 1. 加载扩展

1. 打开 `chrome://extensions`
2. 开启右上角 **开发者模式**
3. 点击 **加载已解压的扩展程序**，选择本项目的 `extension/` 目录

加载后，Chrome 工具栏上的图标名显示为 **Host Switcher**。

### 2. 启动本地代理

```bash
cd proxy
./start-proxy.sh
```

macOS 上默认会**自动跟随系统代理**（Clash / FlClash 等开着系统代理时会自动串上），详见[和 VPN / Clash 共存](#和-vpn--clash-共存重要)。

### 3. 添加规则

点击 Chrome 工具栏图标打开 popup：

1. **+ 新建组**，双击组名重命名
2. 在右侧按 hosts 风格写规则（修改自动保存，支持语法高亮与行号）
3. 打开组开关和顶部总开关（代理未运行时无法启用，会提示先启动代理）

状态栏会显示代理是否在跑、几个组生效，以及**未命中流量的出口** —— 这个信息在排查网络问题时很关键，见[下一节](#确认出口是否正确)。编辑器底部信息栏会实时提示解析失败的行和被前面组覆盖的规则。

---

## 规则格式

每行一条，`<目标IP或域名[:端口]>` 和 `<匹配域名[:端口]>` 用空白分隔（和 `/etc/hosts` 一样，方向相反）：

```
198.51.100.1          internal-api.example.com
198.51.100.2:8443     internal-svc.example.com:443
10.0.0.1:443          secure.example.com:8443
intranet.corp.local   legacy.example.com
```

- 目标端口留空 = 沿用原端口；匹配端口留空 = 匹配该域名所有端口
- 目标可以是 IPv4 或域名（支持单标签内网主机名，如 `myserver`）；匹配侧只支持精确域名/IP，不支持通配符
- `#` 和 `//` **整行**是注释（不支持行尾注释，多写的字段会报解析错误）
- 多组可分别开关，仅**已启用**的组参与编译；跨组按 `matchHost|matchPort` 去重，**先到先得**
- 解析失败的行会标红并被忽略；编辑器底部的信息栏会提示当前组有多少条规则被前面的启用组遮蔽

---

## 和 VPN / Clash 共存（重要）

**这是本工具最容易踩的坑，请务必看完。**

Chrome 的**扩展级代理优先于操作系统系统代理**。所以只要 Host Switcher 开着，Clash / FlClash 等 VPN 的「系统代理」模式对 Chrome 就完全失效了。

代理的默认行为因此设计为：**未命中规则的流量自动跟随系统代理**（macOS 默认 `auto`；其他平台默认 `off` 直连，需要显式配置上游）。

| 你的状态 | 未命中流量走向 |
|---|---|
| VPN 开着系统代理 | 🔗 经 VPN 出网，走它的节点和规则 |
| VPN 没开系统代理 | ➡️ 直连（和没装插件一样） |
| 规则命中的域名 | 🎯 永远直连改写后的目标，不经 VPN |

这意味着插件对未命中的流量是**透明**的：不需要为了上 Google 而关掉它，也不需要手动填 VPN 端口。

> **为什么默认这样做？** 早期版本默认直连，结果就是「开了插件 + 开了 VPN」后 Google 打不开，必须关掉插件才行 —— 因为扩展代理盖掉了系统代理，而未命中流量走了裸直连。

### 出口模式

| 模式 | 行为 | 适用 |
|---|---|---|
| `auto` | 跟随 macOS 系统代理（**macOS 默认**） | 推荐。VPN 开关系统代理时自动串上/断开 |
| `off` | 强制直连，忽略系统代理 | 不想让插件碰公网流量 |
| `socks5://host:port` | 固定 SOCKS5 上游（支持用户名/密码） | 端口固定、系统代理不常用 |
| `http://host:port` | 固定 HTTP 上游（CONNECT 隧道，支持 Basic 认证） | VPN 只提供 HTTP 代理 |

```bash
cd proxy
./start-proxy.sh                                    # macOS 默认 auto
HOSTSWITCHER_UPSTREAM=off ./start-proxy.sh          # 强制直连
HOSTSWITCHER_UPSTREAM=socks5://127.0.0.1:7890 ./start-proxy.sh
HOSTSWITCHER_UPSTREAM=http://127.0.0.1:7890 ./start-proxy.sh
```

> `7890` 是 Clash / FlClash 默认的 mixed-port，同时支持 SOCKS5 和 HTTP。
> `HOSTSWITCHER_UPSTREAM` 还接受 `socks5h://` / `https://` 别名，以及 `none` / `direct` 作为 `off` 的别名；非法协议或端口会让代理在启动时直接报配置错误退出。

### 确认出口是否正确

日志会明确写出来：

```
[proxy] 自动探测：系统代理已开启 -> 上游 socks5://127.0.0.1:7890
[proxy] 自动探测：系统代理未开启 -> 未命中流量直连
```

或直接查接口：

```bash
curl -s http://127.0.0.1:1081/status | jq .upstream
```

popup 状态栏也会显示，例如 `代理运行中 · 1 个组已启用 · 其余流量 → socks5://127.0.0.1:7890`。若探测失败会变成「系统代理探测失败」，鼠标悬停可看原因。

### 实现细节

- **域名不落地解析** —— 转发时用 SOCKS5 `ATYP=0x03` 把域名原样交给上游，由 VPN 自己解析。这样它的域名规则才真正生效，同时绕开本机 `/etc/hosts` 和 DNS 污染
- **命中规则永远直连** —— 内网目标不能再被 VPN 代理一次
- **上游挂了怎么办** —— `HOSTSWITCHER_UPSTREAM_FALLBACK=direct` 回退直连；默认 `fail` 直接报错（宁可失败也不让内网流量意外出网）
- **防自环** —— 系统代理若指向本代理自己的端口会被忽略
- **系统代理变化即时感知** —— `auto` 模式监听系统配置文件变化（约 150ms 生效），并有建连时校验 + 15s 兜底轮询，不靠高频轮询
- **launchd 环境** —— `auto` 模式用绝对路径 `/usr/sbin/scutil` 调用，因为 launchd 的 `PATH` 不含 `/usr/sbin`，裸名调用会 ENOENT 并静默退化成直连
- **PAC 系统代理** —— 探测到自动代理配置（PAC）时会记录日志并退回直连

> **建议组合**：VPN 用「系统代理」模式而不是 TUN 模式。TUN 会抢默认路由，还容易和零信任客户端的明细路由打架。

---

## 代理运行状态与自动保护

扩展会持续确认本地代理是否活着，避免代理挂了之后 Chrome 流量还指向死端口导致整台浏览器断网：

- **代理挂掉** → 扩展自动清除 Chrome 的代理设置，并把总开关标记为「自动关闭」。popup 状态栏显示 `代理未运行 — 恢复后将自动启用`
- **代理恢复** → 扩展自动重新打开 Chrome 代理和总开关，并重新推送当前规则
- **规则同步** —— 每次推送规则都带递增版本号；扩展健康检查发现代理侧版本不一致（例如代理重启、内存/磁盘规则过期）时会自动重推，无需手动操作
- **检测频率** —— `chrome.alarms` 每 30 秒兜底唤醒一次，worker 存活期间用自适应定时器（健康时 30 秒，刚从故障恢复后 2 秒紧密确认几次）；打开 popup 时也会立即检查一次

所以重启代理、重装扩展都不需要手动来回切开关；但如果你**主动**关闭了总开关，扩展不会自动把它打开。

---

## 开机自启（macOS）

不想每次手动起代理，可以装成 launchd 服务：

```bash
cd proxy
./install-launchd.sh      # 开机自启 + 崩溃自动重启
./uninstall-launchd.sh    # 卸载
```

安装时会把当前 shell 里显式设置的 `HOSTSWITCHER_*` 变量一并写进 plist，所以想固定出口就带上变量装：

```bash
HOSTSWITCHER_UPSTREAM=socks5://127.0.0.1:7890 ./install-launchd.sh
```

支持写入 plist 的变量：`HOSTSWITCHER_UPSTREAM`、`HOSTSWITCHER_UPSTREAM_FALLBACK`、`HOSTSWITCHER_UPSTREAM_REFRESH_MS`、`HOSTSWITCHER_SOCKS_PORT`、`HOSTSWITCHER_ADMIN_PORT`、`HOSTSWITCHER_DATA_DIR`、`HOSTSWITCHER_SCUTIL`。

日志在 `~/.hostswitcher/logs/`（`proxy.out.log` / `proxy.err.log`）。卸载脚本会保留 `~/.hostswitcher/` 下的数据。

---

## 工作原理

**控制面**（规则下发）和**数据面**（流量转发）分离：

```mermaid
graph LR
    A["🧩 popup UI<br/>编辑规则"] -->|"sendMessage"| B["⚙️ background.js<br/>service worker"]
    B -->|"POST /rules"| C["🌐 proxy.js<br/>管理接口 :1081"]
    C --> D["📋 规则表<br/>内存 + rules.json"]
```

```mermaid
graph LR
    A["🖥️ Chrome<br/>代理 :1080"] -->|"SOCKS5"| B{"🔍 查规则表"}
    B -->|"✅ 命中"| C["🎯 直连<br/>targetHost:targetPort"]
    B -->|"❌ 未命中"| U["🔗 上游 / 直连"]
    C --> E["🌍 目标"]
    U --> E
```

Chrome 的 SOCKS5 代理指向 `127.0.0.1:1080`（扩展通过 `chrome.proxy.settings` 自动配置），代理收到 SOCKS5 CONNECT 后按 `host:port` 查表，命中就改写目标直连，未命中则按上一节的出口策略处理。规则保存在 `~/.hostswitcher/rules.json`，代理重启后自动加载。

---

## 代理配置

### 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `HOSTSWITCHER_UPSTREAM` | macOS `auto` / 其他 `off` | 未命中流量的出口，见[出口模式](#出口模式) |
| `HOSTSWITCHER_UPSTREAM_FALLBACK` | `fail` | 上游不可达时 `fail` 返回 SOCKS5 错误 / `direct` 回退直连 |
| `HOSTSWITCHER_UPSTREAM_REFRESH_MS` | `15000` | `auto` 模式**兜底轮询**间隔（最小 50ms）；主路径是监听系统配置变化，改代理后约 150ms 生效 |
| `HOSTSWITCHER_SCUTIL` | `/usr/sbin/scutil`（回退 `/usr/bin/scutil`） | 读取系统代理用的命令（测试可注入假 scutil） |
| `HOSTSWITCHER_SYSCONF_DIR` | `/Library/Preferences/SystemConfiguration` | `auto` 模式监听变化所用的系统配置目录（测试可指向临时目录） |
| `HOSTSWITCHER_SOCKS_PORT` | `1080` | SOCKS5 监听端口 |
| `HOSTSWITCHER_ADMIN_PORT` | `1081` | 管理 HTTP 接口端口 |
| `HOSTSWITCHER_ADMIN_BODY_LIMIT` | `100MB` | POST body 大小上限，超出返回 `413` |
| `HOSTSWITCHER_DATA_DIR` | `~/.hostswitcher` | `rules.json` 存放目录（测试用临时目录避免污染真实状态） |

> ⚠️ 扩展端的代理地址与管理接口地址固定为 `127.0.0.1:1080` / `127.0.0.1:1081`。如果改了 `HOSTSWITCHER_SOCKS_PORT` 或 `HOSTSWITCHER_ADMIN_PORT`，需要同步修改 `extension/background.js` 中的 `PROXY_CONFIG` 和 `ADMIN_URL`。

### 管理 API

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/status` | 运行状态、规则数量/版本、上游配置与 `auto` 探测诊断（不含凭据） |
| `GET` | `/rules` | 当前规则列表 `{version, rules}` |
| `POST` | `/rules` | 更新规则，body 为 `{version, rules}` 或纯规则数组；返回 `{ok, count, version}` |

### 数据与安全

- 规则持久化在 `~/.hostswitcher/rules.json`（JSON：`{version, rules, savedAt}`，文件权限 `0600`，目录 `0700`），每次 POST 与正常退出（SIGINT/SIGTERM）时落盘，重启不丢
- 代理重启后扩展会在健康检查恢复或版本号不一致时自动重推规则
- 管理接口**不鉴权**：它只监听 `127.0.0.1`，默认也只在本机使用，加 token 只会徒增配置负担
- 管理接口只对 `chrome-extension://` 来源反射 CORS，避免普通网页 JS 跨域读取规则；无 `Origin` 的本地请求（如 curl）不受影响
- SOCKS5 服务只监听 `127.0.0.1`，仅支持 CONNECT 命令与 IPv4/域名地址（IPv6 目标返回 `address type not supported`）

---

## 常见问题

**开了插件后 Google 打不开？**
扩展级代理盖掉了系统代理，而未命中流量走了直连。先 `curl -s http://127.0.0.1:1081/status | jq .upstream` 看出口：macOS 默认 `auto`，确认 VPN 开启了系统代理；若 `probe.ok=false` 按提示排查 `scutil`；或显式设置 `HOSTSWITCHER_UPSTREAM=socks5://127.0.0.1:7890`。

**总开关打不开，提示「代理未运行」？**
先启动 `proxy/start-proxy.sh`。如果状态栏显示「代理未运行 — 恢复后将自动启用」，说明代理之前挂过、扩展已自动关闭总开关；重新启动代理后会自动恢复。

**规则改了没生效？**
确认组开关和顶部总开关都已打开；看编辑器底部信息栏是否提示解析失败或被其他组覆盖；再确认代理侧 `/rules` 里有对应规则（被前面的组遮蔽的规则不会生效）。

**端口被占用？**
改 `HOSTSWITCHER_SOCKS_PORT` / `HOSTSWITCHER_ADMIN_PORT`，同时按上文修改扩展里的固定地址。

---

## 运行测试

```bash
node test/parser.test.js          # 规则解析纯函数单测（105 项）
node test/proxy-upstream.test.js  # 上游串联集成测试（74 项，自带 mock SOCKS5/HTTP 上游）
```

集成测试会为每个用例拉起独立的 `proxy.js` 子进程（独立端口 + 临时数据目录），不需要真实 Clash。

---

## 项目结构

```
extension/                  # 🔧 Chrome 扩展（Manifest V3）
├── manifest.json
├── background.js           #   Service Worker：代理开关 + 规则下发 + 健康检查 + 自动保护
├── popup.html/.js/.css     #   popup 界面（组管理、语法高亮编辑器、状态栏）
├── lib/parser.js           #   规则解析 + 高亮 + 行号计算（浏览器 / Node 双模）
└── icons/                  #   icon.svg + 16/48/128 PNG

proxy/                      # 🌐 本地 SOCKS5 代理
├── proxy.js                #   代理主程序（SOCKS5 + 管理接口 + 规则持久化）
├── start-proxy.sh          #   前台启动
├── install-launchd.sh      #   装成 macOS 服务
└── uninstall-launchd.sh

test/                       # ✅ 测试
├── parser.test.js
└── proxy-upstream.test.js
```

---

## 许可证

MIT
