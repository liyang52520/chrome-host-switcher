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

### 3. 配置 token

代理首次启动会生成随机 token 写入 `~/.hostswitcher/token`，扩展推送规则时要带它。

```bash
cat ~/.hostswitcher/token | pbcopy   # 复制完整内容
```

点击 popup 里的 **⚙** → 粘贴 → **保存**。保存成功后会立刻验证鉴权，失败会直接提示。

### 4. 添加规则

点击 Chrome 工具栏图标打开 popup：

1. **+ 新建组**，双击组名重命名
2. 在右侧按 hosts 风格写规则（修改自动保存）
3. 打开组开关和顶部总开关

状态栏会显示代理是否在跑、几个组生效，以及**未命中流量的出口** —— 这个信息在排查网络问题时很关键，见下一节。

---

## 规则格式

每行一条，`<目标IP[:端口]>` 和 `<匹配域名[:端口]>` 用空白分隔（和 `/etc/hosts` 一样，方向相反）：

```
198.51.100.1          internal-api.example.com
198.51.100.2:8443     internal-svc.example.com:443
10.0.0.1:443          secure.example.com:8443
```

- 目标端口留空 = 沿用原端口；匹配端口留空 = 匹配该域名所有端口
- `#` 和 `//` 开头是注释
- 域名只支持精确匹配，不支持通配符
- 多组可分别开关，跨组按 `host:port` 去重，**先到先得**
- 编辑器底部的信息栏会提示当前组有多少条规则被前面的组遮蔽

---

## 和 VPN / Clash 共存（重要）

**这是本工具最容易踩的坑，请务必看完。**

Chrome 的**扩展级代理优先于操作系统系统代理**。所以只要 Host Switcher 开着，Clash / FlClash 等 VPN 的「系统代理」模式对 Chrome 就完全失效了。

代理的默认行为因此设计为：**未命中规则的流量自动跟随系统代理**。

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
| `socks5://host:port` | 固定 SOCKS5 上游 | 端口固定、系统代理不常用 |
| `http://host:port` | 固定 HTTP 上游（CONNECT 隧道） | VPN 只提供 HTTP 代理 |

```bash
cd proxy
./start-proxy.sh                                    # macOS 默认 auto
HOSTSWITCHER_UPSTREAM=off ./start-proxy.sh          # 强制直连
HOSTSWITCHER_UPSTREAM=socks5://127.0.0.1:7890 ./start-proxy.sh
HOSTSWITCHER_UPSTREAM=http://127.0.0.1:7890 ./start-proxy.sh
```

> `7890` 是 Clash / FlClash 默认的 mixed-port，同时支持 SOCKS5 和 HTTP。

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

popup 状态栏也会显示，例如 `代理运行中 · 1 个组已启用 · 其余流量 → socks5://127.0.0.1:7890`。若探测失败会变成「系统代理探测失败」并给出原因。

### 实现细节

- **域名不落地解析** —— 转发时用 SOCKS5 `ATYP=0x03` 把域名原样交给上游，由 VPN 自己解析。这样它的域名规则才真正生效，同时绕开本机 `/etc/hosts` 和 DNS 污染
- **命中规则永远直连** —— 内网目标不能再被 VPN 代理一次
- **上游挂了怎么办** —— `HOSTSWITCHER_UPSTREAM_FALLBACK=direct` 回退直连；默认 `fail` 直接报错（宁可失败也不让内网流量意外出网）
- **防自环** —— 系统代理若指向本代理自己的端口会被忽略
- **launchd 环境** —— `auto` 模式用绝对路径 `/usr/sbin/scutil` 调用，因为 launchd 的 `PATH` 不含 `/usr/sbin`，裸名调用会 ENOENT 并静默退化成直连

> **建议组合**：VPN 用「系统代理」模式而不是 TUN 模式。TUN 会抢默认路由，还容易和零信任客户端的明细路由打架。

---

## 开机自启（macOS）

不想每次手动起代理，可以装成 launchd 服务：

```bash
cd proxy
./install-launchd.sh      # 开机自启 + 崩溃自动重启
./uninstall-launchd.sh    # 卸载
```

安装时会把当前 shell 里的 `HOSTSWITCHER_*` 变量一并写进 plist，所以想固定出口就带上变量装：

```bash
HOSTSWITCHER_UPSTREAM=socks5://127.0.0.1:7890 ./install-launchd.sh
```

日志在 `~/.hostswitcher/logs/`。

---

## 工作原理

**控制面**（规则下发）和**数据面**（流量转发）分离：

```mermaid
graph LR
    A["🧩 popup UI<br/>编辑规则"] -->|"sendMessage"| B["⚙️ background.js<br/>service worker"]
    B -->|"POST /rules"| C["🌐 proxy.js<br/>管理接口 :1081"]
    C --> D["📋 内存规则表"]
```

```mermaid
graph LR
    A["🖥️ Chrome<br/>代理 :1080"] -->|"SOCKS5"| B{"🔍 查规则表"}
    B -->|"✅ 命中"| C["🎯 直连<br/>targetHost:targetPort"]
    B -->|"❌ 未命中"| U["🔗 上游 / 直连"]
    C --> E["🌍 目标"]
    U --> E
```

Chrome 的 SOCKS5 代理指向 `127.0.0.1:1080`（扩展自动配置），代理收到连接后按 `host:port` 查表，命中就改写目标直连，未命中则按上一节的出口策略处理。

---

## 代理配置

### 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `HOSTSWITCHER_UPSTREAM` | macOS `auto` / 其他 `off` | 未命中流量的出口，见[出口模式](#出口模式) |
| `HOSTSWITCHER_UPSTREAM_FALLBACK` | `fail` | 上游不可达时 `fail` 报错 / `direct` 回退直连 |
| `HOSTSWITCHER_UPSTREAM_REFRESH_MS` | `5000` | `auto` 模式重新探测系统代理的间隔 |
| `HOSTSWITCHER_SCUTIL` | `/usr/sbin/scutil` | 读取系统代理用的命令（测试可注入假 scutil） |
| `HOSTSWITCHER_SOCKS_PORT` | `1080` | SOCKS5 监听端口 |
| `HOSTSWITCHER_ADMIN_PORT` | `1081` | 管理 HTTP 接口端口 |
| `HOSTSWITCHER_ADMIN_BODY_LIMIT` | `100MB` | POST body 大小上限 |
| `HOSTSWITCHER_DATA_DIR` | `~/.hostswitcher` | `rules.json` / `token` 存放目录 |
| `HOSTSWITCHER_TOKEN` | 自动生成 | 管理 API 鉴权 token，覆盖文件读取 |

### 管理 API

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| `GET` | `/status` | 否 | 运行状态 + 上游配置 + 探测诊断（不含凭据） |
| `GET` | `/rules` | 是 | 当前规则列表 |
| `POST` | `/rules` | 是 | 更新规则（带版本号） |

### 数据与安全

- 规则持久化在 `~/.hostswitcher/rules.json`，重启不丢；代理重启后扩展会自动重推
- token 在 `~/.hostswitcher/token`（权限 `0600`），所有 `/rules` 请求必须带 `Authorization: Bearer <token>`
- 管理接口只监听 `127.0.0.1`，且只对 `chrome-extension://` 来源反射 CORS

---

## 运行测试

```bash
node test/parser.test.js          # 规则解析纯函数单测（65 项）
node test/proxy-upstream.test.js  # 上游串联集成测试（66 项，自带 mock SOCKS5/HTTP 上游）
```

集成测试会为每个用例拉起独立的 `proxy.js` 子进程（独立端口 + 临时数据目录），不需要真实 Clash。

---

## 项目结构

```
extension/                  # 🔧 Chrome 扩展（Manifest V3）
├── manifest.json
├── background.js           #   Service Worker：代理开关 + 规则下发 + 健康检查
├── popup.html/.js/.css     #   popup 界面
└── lib/parser.js           #   规则解析引擎（浏览器 / Node 双模）

proxy/                      # 🌐 本地 SOCKS5 代理
├── proxy.js                #   代理主程序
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
