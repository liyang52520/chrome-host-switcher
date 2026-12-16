<div align="center">
  <img src="extension/icons/icon.svg" width="128" alt="Host Switcher" />
</div>

<h1 align="center">Host Switcher</h1>

<p align="center">
  🧩 Chrome 扩展 + 🌐 本地 SOCKS5 代理<br />
  增强版 SwitchHosts —— 支持端口级规则的 TCP 连接转发工具
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Manifest-V3-4285F4?logo=google-chrome&logoColor=white" alt="Manifest V3">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D18-339933?logo=node.js&logoColor=white" alt="Node.js">
  <img src="https://img.shields.io/badge/SOCKS5-Proxy-FF6B6B" alt="SOCKS5">
  <img src="https://img.shields.io/badge/License-MIT-blue" alt="License">
</p>

---

Host Switcher 是一个 **Chrome 扩展 + 本地代理** 组合工具，在 Chrome 工具栏提供 SwitchHosts 风格的图形界面，通过 `host:port` 规则管理 TCP 连接的目标地址转发，**地址栏不变，HTTPS 证书正常校验**。

适用于本地开发调试时，将特定域名流量指向内网测试环境。

---

## ✨ 特性

- **Chrome 工具栏 popup** — 类 SwitchHosts 界面，按组管理规则，双击重命名，即改即用
- **支持端口规则** — 突破 hosts 只能配 IP 的限制，可精确到 `域名:端口`
- **TCP 连接级转发** — 非 HTTP 代理，不影响 URL 和 HTTPS 证书
- **可串接上游代理** — 未命中的流量可转发给 Clash 等本地 SOCKS5，规则内外各走各的
- **自动去重** — 多组规则按 `host:port` 自动去重，先到先得
- **代理状态自动检测** — popup 实时显示代理运行状态，断开重连后自动推送规则

---

## 工作原理

系统分为 **控制面**（规则下发）和 **数据面**（流量转发）两层。

### 阶段一：规则下发

```mermaid
graph LR
    A["🧩 popup UI<br/>编辑规则"] -->|"chrome.runtime<br/>.sendMessage"| B["⚙️ background.js<br/>service worker"]
    B -->|"POST /rules"| C["🌐 proxy.js<br/>管理接口 :1081"]
    C --> D["📋 内存规则表"]
    D -.->|返回状态| B
    B -.->|返回状态/规则| A
```

用户在 popup 中编辑规则 → 自动保存到 `chrome.storage.local` → background.js 编译并 POST 到代理的管理接口。

### 阶段二：流量转发

```mermaid
graph LR
    A["🖥️ Chrome 浏览器<br/>代理 :1080"] -->|"SOCKS5 连接"| B{"🔍 proxy.js<br/>查找规则表"}
    B -->|"✅ 规则命中"| C["🎯 改写目标地址<br/>targetHost:targetPort"]
    B -->|"❌ 未命中 + 已配上游"| U["🔗 上游 SOCKS5<br/>如 Clash :7890"]
    B -->|"❌ 未命中 + 未配上游"| D["➡️ 保持原始地址<br/>透明透传"]
    C --> E["🌍 目标服务器"]
    U --> E
    D --> E
```

- Chrome 的 SOCKS5 代理指向 `127.0.0.1:1080`（由扩展自动配置）
- 代理收到连接后，在规则表中查找 `host:port`
- 命中 → 将目标地址改写为规则中指定的 `targetHost:targetPort`，**直连**
- 未命中 → 配了 `HOSTSWITCHER_UPSTREAM` 就交给上游（如 Clash），否则保持原始目标透明透传

---

## 快速开始

### 前置要求

- [Chrome](https://www.google.com/chrome) 浏览器
- [Node.js](https://nodejs.org) ≥ 18（推荐 `brew install node`）

### 1 安装扩展

1. 打开 `chrome://extensions`
2. 开启右上角 **开发者模式**
3. 点击 **加载已解压的扩展程序**
4. 选择本项目中的 `extension/` 目录

### 2 启动代理

```bash
cd proxy
./start-proxy.sh
```

或直接 `node proxy.js`。

### 3 配置规则

点击 Chrome 工具栏的 Host Switcher 图标打开 popup：

1. 点击 **+ 新建组**，双击组名重命名
2. 在右侧编辑器中按 hosts 风格添加规则（修改自动保存）
3. 打开组开关和顶部的总开关即可生效

---

## 规则格式

每行一条 `<目标IP[:端口]>  <匹配域名[:端口]>`：

```
198.51.100.1          internal-api.example.com
198.51.100.2:8443     internal-svc.example.com:443
10.0.0.1:443          secure.example.com:8443
```

- 支持多组，每组可单独启用/禁用，跨组规则自动去重
- `#` 和 `//` 开头为注释
- 匹配域名仅支持精确匹配，不支持通配符
- 匹配端口留空 = 匹配所有端口

---

## 与 Clash 串联

Chrome 的**扩展级代理设置优先于操作系统系统代理**，所以只要 Host Switcher 开着，Clash 的"系统代理"模式就会对 Chrome 失效，未命中的流量会变成裸直连。给代理配一个上游即可把 Clash 接回来。

### 默认行为：自动跟随系统代理（无需配置）

```bash
cd proxy
./start-proxy.sh          # macOS 上默认就是 auto
```

在 macOS 上，代理**默认**就是 `auto` 模式，周期性读取系统代理配置（`scutil --proxy`）：

- **VPN / Clash 打开系统代理** → 自动串上上游，未命中流量走它的节点和规则
- **关闭系统代理** → 自动断开，未命中流量回到直连
- **不需要**手填端口，也不用管 Clash 用的是 7890 还是别的端口

> 为什么默认是 auto：Chrome 的扩展级代理优先于系统代理，扩展开着时系统代理对 Chrome 就失效了。
> 如果默认直连，用户「开了插件 + 开了 VPN 系统代理」后 Google 反而打不开，必须关掉插件才行。
> 默认 auto 让插件对未命中的流量透明：系统代理开着就跟着走，没开就直连。

探测结果变化时日志会明确写出来：

```
[proxy] 自动探测：系统代理已开启 -> 上游 socks5://127.0.0.1:7890
[proxy] 自动探测：系统代理未开启 -> 未命中流量直连
```

若系统代理指向的是本代理自己的端口，会被自动忽略以防自环。

其他平台（Linux/Windows）默认 `off`（直连），请显式指定上游。

### 强制直连

```bash
HOSTSWITCHER_UPSTREAM=off ./start-proxy.sh
```

### 手动指定上游

```bash
HOSTSWITCHER_UPSTREAM=socks5://127.0.0.1:7890 ./start-proxy.sh
# 或 HTTP 代理（CONNECT 隧道）
HOSTSWITCHER_UPSTREAM=http://127.0.0.1:7890 ./start-proxy.sh
```

> `7890` 是 Clash / FlClash 默认的 mixed-port（该端口同时支持 SOCKS5 与 HTTP）。

### 分流结果

| 流量 | 出口 |
|------|------|
| 命中规则（内网测试环境） | 🎯 直连改写后的目标 |
| 未命中（普通公网） | 🔗 经 Clash 出网，走 Clash 的节点与规则 |

### 实现要点与限制

- **域名不落地解析** — 转发时用 SOCKS5 `ATYP=0x03` 把域名原样交给上游，由 Clash 自己解析。这样 Clash 的域名规则才能真正生效，同时也绕开本机 `/etc/hosts` 和本地 DNS 的污染
- **命中规则永远直连** — 内网/测试目标不能被 Clash 再代理一次
- **上游挂掉时的行为** 由 `HOSTSWITCHER_UPSTREAM_FALLBACK` 决定：默认 `fail` 向浏览器返回错误，设为 `direct` 则回退直连
- 支持带认证的固定上游：`socks5://用户名:密码@127.0.0.1:7890`、`http://用户名:密码@127.0.0.1:7890`
- **上游支持 SOCKS5 与 HTTP(CONNECT)** — 只开 HTTP/HTTPS 系统代理的 VPN 也能被自动串上
- `auto` 模式依赖 macOS 的 `scutil`；代理用绝对路径 `/usr/sbin/scutil` 调用，launchd 精简 PATH 下也能工作
- `GET /status` 会返回 `upstream: {enabled, mode, scheme, host, port, fallback, probe}`，可用来确认上游是否生效（不含凭据）；`probe` 在 auto 模式下报告系统代理探测是否成功
- **popup 状态栏**会直接显示未命中流量的出口（如「其余流量 → socks5://127.0.0.1:7890」），探测失败时给出告警

典型组合：**Clash 用系统代理模式（不开 TUN）**，Host Switcher 作为 Chrome 的唯一入口并自动串接 Clash。这样避免了 TUN 模式下最容易踩的两个坑：Clash 会用"伪默认路由"抢走本不该它管的流量，以及它与零信任客户端等的明细路由互相打架。

---

## 代理配置

### 环境变量

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `HOSTSWITCHER_SOCKS_PORT` | `1080` | SOCKS5 监听端口 |
| `HOSTSWITCHER_ADMIN_PORT` | `1081` | 管理 HTTP 接口端口 |
| `HOSTSWITCHER_ADMIN_BODY_LIMIT` | `100MB` | POST body 大小上限 |
| `HOSTSWITCHER_UPSTREAM` | macOS 上 `auto`，其他平台 `off` | 未命中流量的上游：`socks5://[user:pass@]host:port`、`http://[user:pass@]host:port`、`auto`（跟随系统代理）、`off`（强制直连） |
| `HOSTSWITCHER_UPSTREAM_FALLBACK` | `fail` | 上游不可达时：`fail` 返回错误 / `direct` 回退直连 |
| `HOSTSWITCHER_UPSTREAM_REFRESH_MS` | `5000` | `auto` 模式下重新探测系统代理的间隔 |
| `HOSTSWITCHER_SCUTIL` | `/usr/sbin/scutil` | `auto` 模式下读取系统代理用的命令路径（测试可注入假 scutil） |
| `HOSTSWITCHER_DATA_DIR` | `~/.hostswitcher` | `rules.json` / `token` 的存放目录 |
| `HOSTSWITCHER_TOKEN` | 自动生成 | 管理 API 鉴权 token |

### 管理 API

| 方法 | 路径 | 说明 |
|------|------|------|
| `GET` | `/status` | 代理运行状态（含上游配置，不含凭据） |
| `GET` | `/rules` | 当前规则列表 |
| `POST` | `/rules` | 更新规则 |

---

## 运行测试

```bash
node test/parser.test.js          # 规则解析纯函数单测
node test/proxy-upstream.test.js  # 上游串联集成测试（自带 mock SOCKS5/HTTP 上游，不需要 Clash）
```

---

## 项目结构

```
└── extension/              # 🔧 Chrome 扩展（Manifest V3）
│   ├── manifest.json       #   扩展清单
│   ├── background.js       #   Service Worker
│   ├── popup.html/.js/.css #   popup 界面
│   └── lib/parser.js       #   规则解析引擎
│
├── proxy/                  # 🌐 本地 SOCKS5 代理
│   ├── proxy.js            #   代理主程序
│   └── start-proxy.sh      #   启动脚本
│
└── test/                   # ✅ 测试
    ├── parser.test.js
    └── proxy-upstream.test.js
```

---

## 许可证

MIT
