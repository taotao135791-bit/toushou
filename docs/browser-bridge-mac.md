# 浏览器桥接：macOS 接入说明（维护者交接）

Windows 侧已完整实现并验证。macOS 目前**只有界面与协议骨架**：
设置页会识别出 macOS 并展示目录说明，但开关/安装按钮隐藏（见
`src/main/chromeBridgePlatform.ts` 的 `MAC_HOST_IMPLEMENTED = false`），
避免用户装了跑不起来。

扩展、协议帧、HMAC 认证、工具层、策略（广告三次确认、黑白名单、审计）、UI
全部跨平台，**不需要改**。macOS 需要补的只有下面四块。

## 1. 平台差异总览

| 能力 | Windows（已实现） | macOS（待补） |
| --- | --- | --- |
| 原生主机 | Windows 打包时从 `build/chrome-bridge-host/host.cs` 构建 | 编译成 `resources/chrome-bridge-native-host/host`（无扩展名，建议 Go） |
| 传输通道 | 命名管道 `\\.\pipe\toushou-chrome-bridge` | Unix domain socket：`<userData>/chrome-bridge/bridge.sock` |
| 主机注册 | HKCU `...\NativeMessagingHosts\com.toushou.chrome_bridge` | 写清单 JSON 到各浏览器的 `NativeMessagingHosts` 目录 |
| 浏览器识别 | 父进程名（chrome/msedge/brave/...） | 父进程名（`ps -o comm= -p <ppid>`，小写后上报） |
| 浏览器路径 | 常见安装目录 + 注册表 `App Paths` | `/Applications/*.app/Contents/MacOS/*`（已在 `chromeBridgePlatform.ts`） |
| token 文件 | `<userData>/chrome-bridge/bridge-token` | 同一路径 |
| 扩展加载 | 手动「加载已解压」 | 同左（Chrome 137+ 同样禁止命令行加载） |

`userData` 在 macOS 是 `~/Library/Application Support/toushou`。

## 2. 协议（两端必须一致）

- 帧：4 字节小端长度 + UTF-8 JSON，一帧一条消息。
- 原生主机连上通道后**先发起认证**（双向）：
  ```
  host → app  {"id":0,"method":"auth_challenge","params":{"nonce":"<64 hex>","process":"google chrome"}}
  app  → host {"id":0,"method":"auth_response","params":{"mac":"<app proof hex>","nonce":"<app nonce>"}}
  host → app  {"id":0,"method":"auth_confirm","params":{"mac":"<host proof hex>"}}
  app  → host {"id":0,"method":"hello_request","params":{}}
  ```
  - 认证消息由协议名 `toushou.chrome-bridge.v2`、发送方角色（`app` 或 `host`）、
    host nonce、app nonce 和小写进程名组成，各字段用单个换行连接。双方以令牌为 HMAC-SHA256 密钥，
    将证明编码为小写十六进制。
  - `process` 是拉起主机的浏览器父进程名（小写），用于识别 Brave 等 UA 无法区分的浏览器；
    Chromium 在 Windows 通过 `cmd.exe` 启动主机，主机需沿进程树向上找浏览器进程名。
  - `token` 从 token 文件读取（应用每次启动管道时轮换）；双方都要用 HMAC 证明自己持有 token，
    任何一侧验证失败应用会直接断开。认证握手超过 3 秒未完成也会断开。
- 身份：收到 `hello_request` 或主动连接后发送
  ```
  host → app {"id":0,"method":"hello","params":{"browser":"chrome|edge|...","extension":"<id>","version":"x.y.z"}}
  ```
  之后每 15 秒补发一次；应用重启后会重新发 `hello_request`，所以心跳必须有。
- 业务调用：`{"id":<number>,"method":"tabs.list|tab.ax|...","params":{...}}`，
  回复 `{"id":...,"result":...}` 或 `{"id":...,"error":"..."}`。与 Windows 主机完全一致。
- `process` 取值需能映射到：`chrome`、`google chrome`、`msedge`、`microsoft edge`、
  `opera`、`brave`、`brave browser`、`vivaldi`、`firefox`（见 `chromeBridge.ts`
  `HOST_PROCESS_BROWSERS`）。macOS 进程名可能是 app 二进制名（如 `Google Chrome`），
  小写上报即可。

## 3. 原生主机实现建议（Go）

一个文件即可，约 150 行：

1. 启动后台协程连接 Unix socket（路径由应用通过清单/固定规则确定：`<userData>/chrome-bridge/bridge.sock`。
   主机可以直接 `os.UserHomeDir()` + `Library/Application Support/toushou/...`，或用应用写进清单的路径）。
2. 读 token 文件，生成 nonce，发 `auth_challenge`（带父进程名），校验 `auth_response`。
3. 认证通过后：stdin → socket、socket → stdout 双向转发 4 字节帧（注意 pending 队列，
   认证完成前收到的帧要缓存，和 Windows host 的处理一致）。
4. 父进程名：`os.Getppid()` → `exec.Command("ps", "-o", "comm=", "-p", strconv.Itoa(ppid))`，
   或 sysctl `KERN_PROC_PID`。取 basename、小写。

产物放在 `resources/chrome-bridge-native-host/host`，打包时 `chmod +x`；
签名/公证未解决前只能本机测试（临时 `xattr -d com.apple.quarantine`）。

## 4. 注册原生消息清单

写入每个浏览器的 `NativeMessagingHosts/com.toushou.chrome_bridge.json`：

```json
{
  "name": "com.toushou.chrome_bridge",
  "description": "投手浏览器桥接原生消息主机",
  "path": "/Applications/Toushou.app/Contents/Resources/chrome-bridge-native-host/host",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://<扩展 ID>/"]
}
```

Firefox 清单目录用 `allowed_extensions: ["toushou-bridge@toushou.local"]`。
扩展 ID 由扩展 manifest 的固定 `key` 推导，和 Windows 相同（`extensionIdFromKey`）。

目录（`MAC_NATIVE_HOST_DIRS` 已内置，可直接用）：

| 浏览器 | 目录（相对 `~/Library/Application Support`） |
| --- | --- |
| Chrome | `Google/Chrome/NativeMessagingHosts` |
| Edge | `Microsoft Edge/NativeMessagingHosts` |
| Opera | `com.operasoftware.Opera/NativeMessagingHosts` |
| Brave | `BraveSoftware/Brave-Browser/NativeMessagingHosts` |
| Vivaldi | `Vivaldi/NativeMessagingHosts` |
| Firefox | `Mozilla/NativeMessagingHosts` |

## 5. 需要改的代码点（按顺序）

1. `src/main/chromeBridgePlatform.ts`
   - `MAC_HOST_IMPLEMENTED` 改为 `true`
   - 补 `macRegisterHost()/macUnregisterHost()`（或在 `chromeBridge.ts` 的安装函数里按平台分支）
2. `src/main/chromeBridge.ts`
   - `installChromeBridgeHost()` / `uninstallChromeBridgeHost()` 增加 macOS 分支，写/删上面的清单
   - `nativeBridgeChannel()` 已返回 macOS socket 路径，无需改
3. `resources/chrome-bridge-native-host/host`（新增可执行文件）
4. 打包配置（electron-builder）把 host 带进 Resources 并保持可执行位

## 6. 自查清单（PR 里勾选）

- [ ] `pnpm typecheck`、`pnpm test`（含 `src/main/__tests__/chromeBridge.test.ts`）通过
- [ ] macOS 启动应用后，设置 → 浏览器桥接 →「识别环境」显示 `macOS · 桥接可用`
- [ ] 「安装扩展」把文件复制到 `~/Library/Application Support/toushou/chrome-bridge/extensions/{chromium,firefox}`
- [ ] Chrome 从 `chrome://extensions` 加载 `extensions/chromium`（弹窗里粘贴 `extensions` 上一级路径，再选 `chromium` 文件夹），连接列表出现 `chrome · <版本>`
- [ ] Firefox 从 `about:debugging` 临时载入 `extensions/firefox/manifest.json`，出现 `firefox · <版本>`
- [ ] 「检测状态」全部有响应
- [ ] 广告平台点击需要三次确认（沿用 Windows 用例）
- [ ] 关闭开关后连接立刻断开、动作被拒绝

## 7. 风险与注意

- 签名/公证未做，macOS 只用于开发自测；分发前必须补签名。
- Chrome 137+ 在 macOS 同样禁止命令行加载未打包扩展，只能手动加载。
- macOS 的 sock 文件权限建议 0600（`chmod` 在创建时设置），token 文件 0600。
- 页面内容按不可信输入处理；广告账户操作的三次确认在 Main 层，主机侧不能绕过。
