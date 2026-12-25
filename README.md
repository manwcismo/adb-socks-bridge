# adb-socks-bridge

> 把「只能用官方客户端登录」的模型通道，包装成本机的 OpenAI 兼容接口；
> 当直连不通时，出口可以走手机经 USB 转发的 SOCKS5。

两个独立的零框架 Node 小服务（只用 `http` / `https` / `net` + 一个 `socks-proxy-agent`）：

| 服务 | 目录 | 默认端口 | 上游 |
| --- | --- | --- | --- |
| Grok 订阅桥 | `grok-bridge/` | `127.0.0.1:8787` | `cli-chat-proxy.grok.com`（xAI 官方 CLI 通道） |
| AgentRouter 桥 | `agentrouter-bridge/` | `127.0.0.1:8791` | `agentrouter.org/v1` |

两者都只监听回环地址，外部机器访问不到。

---

## 它解决什么问题

很多本地 AI 客户端（Cherry Studio、Chatbox、各类 Agent 框架）只认 OpenAI 兼容接口（`/v1/chat/completions`）。而有些模型只开放给自家客户端，或者 API Key 只存在别的工具里。这两个桥做的事情很单一：

```
本地客户端 ──HTTP──► 127.0.0.1:8787 ──► (可选) 手机 SOCKS5 ──► 上游官方接口
                                        127.0.0.1:10811
```

- **Grok 桥**：读取 `grok login` 写下的 `~/.grok/auth.json`，用里面的登录令牌给你的请求签名；令牌快过期时自动用 refresh token 换新的并写回文件，所以 `grok` 命令行和这个桥可以共用同一份登录态。同时补上官方客户端要求的版本头（`x-grok-client-version`、`x-grok-client-mode: headless`）。
- **AgentRouter 桥**：从 `~/.dsh/.credentials.yaml` 里读 `AGENTROUTER_API_KEY`，转发时替换 `Authorization`，并去掉原始 `Host`。

## 手机出口（可选）

上游域名在部分网络下直连不通，这时可以让请求从手机的 SOCKS5 出去：

```
手机上的 gost（127.0.0.1:7890） ──adb forward──► 电脑 127.0.0.1:10811
```

两个桥都会在每次请求前探测 `127.0.0.1:10811`：不通就自动 `adb shell` 拉起手机上的 gost，再补一条 `adb forward`。若 5 秒内连续请求，探测结果有缓存，不会反复调用 adb。

**前提**（请自行在手机上准备，本仓库不附带任何 VPN / 代理程序）：

1. 手机开启 USB 调试，数据线连电脑，`adb devices` 能看到设备；
2. 手机上已经在 `127.0.0.1:7890` 跑着一个 SOCKS5（例如 `gost -L socks5://127.0.0.1:7890`，放在 `/data/local/tmp/gost`）；
3. 手机当前网络本身能访问上游域名。

如果不需要手机出口，把 `GROK_BRIDGE_SOCKS` 指到你自己的 SOCKS5 即可，例如 `socks5h://127.0.0.1:7890`。

---

## 快速开始

```powershell
npm install

# 启动 Grok 桥（前台）
node grok-bridge/server.js

# 启动 AgentRouter 桥
node agentrouter-bridge/server.js

# 或者后台无窗口启动
wscript.exe start-grok-hidden.vbs
wscript.exe start-agentrouter-hidden.vbs
```

自检：

```powershell
curl http://127.0.0.1:8787/health
# {"ok":true,"account":"...","expiresAt":"...","socks":"socks5h://127.0.0.1:10811","tunnelUp":true}

curl http://127.0.0.1:8791/health
# {"ok":true,"upstream":"agentrouter.org","socks":"...","tunnelUp":true,"keyLoaded":true}
```

把客户端里的 Base URL 指向 `http://127.0.0.1:8787/v1`（或 `:8791/v1`），API Key 随便填一个非空值（真正的凭据由桥自己提供）。

## 环境变量

| 变量 | 作用 | 默认值 |
| --- | --- | --- |
| `GROK_BRIDGE_PORT` | Grok 桥监听端口 | `8787` |
| `GROK_AUTH_FILE` | Grok 登录态文件 | `%USERPROFILE%\.grok\auth.json` |
| `GROK_BRIDGE_SOCKS` | 出口 SOCKS（支持 `socks5h://` 远程解析 DNS） | `socks5h://127.0.0.1:10811` |
| `GROK_BRIDGE_SOCKS_PORT` | 探测 + adb forward 的本地端口 | `10811` |
| `GROK_CLIENT_VERSION` | 冒充官方客户端的版本号 | `1.0.106` |
| `ADB_PATH` | adb.exe 路径 | `C:\Windows\adb.exe` |
| `AGENTROUTER_BRIDGE_PORT` | AgentRouter 桥监听端口 | `8791` |
| `AGENTROUTER_CRED_FILE` | 凭据文件 | `%USERPROFILE%\.dsh\.credentials.yaml` |
| `AGENTROUTER_SOCKS_PORT` / `AGENTROUTER_SOCKS` | 同 Grok 桥 | `10811` |
| `GROK_BRIDGE_MAX_BODY` | Grok 桥允许的最大请求体（字节），超过返回 413 | `33554432`（32 MB） |
| `AGENTROUTER_BRIDGE_MAX_BODY` | AgentRouter 桥允许的最大请求体（字节） | `33554432`（32 MB） |

## 行为细节

- **流式响应**：上游返回什么就原样 `pipe` 给客户端，SSE 不被缓冲。
- **401 自动重试一次**：Grok 桥拿到 401 会强制刷新令牌后重放请求（仅当请求体会被完整缓冲时）。
- **超时**：Grok 上游 600 秒无响应才断开；刷新令牌 45 秒。
- **日志**：Grok 桥打到标准输出；AgentRouter 桥同时写 `agentrouter-bridge.log`。
- **密钥不落日志**：令牌与 Key 只在内存中使用，报错信息里也做了截断。
- **请求体上限**：默认 32 MB（环境变量可调），超过直接回 `413`，并改成先收集再拼接，避免大请求把内存或 CPU 吃满。

## 安全提示

- 桥的本地端口**没有鉴权**：本机上任何程序都能直接调用你的额度。不要在共享电脑上常开，用完可以关掉。
- 端口只绑定 `127.0.0.1`，请不要改成 `0.0.0.0` 或转发到公网。
- 桥使用的是官方客户端的登录态与非公开接口，账号存在被风控/封禁的可能，风险由使用者自负。

## 鸣谢

- [socks-proxy-agent](https://github.com/TooTallNate/proxy-agents)：所有经 SOCKS5 的出口连接由它完成（MIT）。
- [gost](https://github.com/ginuerzh/gost)：手机端作为 SOCKS5 出口的开源代理工具（本仓库不附带）。
- Android platform-tools 的 `adb`：负责 USB 端口转发。
- xAI Grok CLI 与 AgentRouter 提供上游服务；本项目与二者均无关联。

## 免责声明

- 本项目仅用于把**你自己的合法账号**接到你自己的本地客户端上，请遵守上游服务条款与所在地法律法规。
- 上游接口非公开 API，随时可能变更或失效；本项目与 xAI、AgentRouter 均无关联。
- 请勿把桥监听的端口暴露到公网。