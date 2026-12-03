# 浏览器桥接（本地预览）

让投手 Agent 在**用户现有的浏览器**（Chrome/Edge/Opera/Brave/Vivaldi/Firefox）里后台工作：
读取页面、点击、输入、导航、截图，复用用户已登录的会话，不抢窗口焦点。
实现方式与 ChatGPT 桌面版的浏览器扩展桥接一致。

> 状态：本地预览分支（`feat/chrome-bridge`），未发布；扩展与主机随 `resources/` 分发。
> 平台：Windows 已完整实现；macOS 只有界面与协议骨架，接入步骤见
> [`browser-bridge-mac.md`](browser-bridge-mac.md)。设置页会先“识别环境”，
> 只展示当前平台可用的内容，macOS 未接入前不显示开关与安装按钮。

## 结构

```
Chrome 扩展 (MV3)  <--native messaging-->  host.exe  <--命名管道-->  投手主进程
        │                                                                  │
        └── chrome.debugger / CDP：标签页、可访问性树、点击、截图 ──────────┘
                                                        │
                                          HTTP 回环（每会话 token）
                                                        │
                                             toushou_bridge_* 工具（omp）
```

- 扩展：`resources/chrome-bridge-extension/`（ID 由 manifest 固定 `key` 推导）
- 原生主机：`resources/chrome-bridge-native-host/host.cs`，用 .NET Framework 的 `csc.exe`
  编译成 8KB 的 `host.exe`（不要用 Node SEA，体积太大）
- 主进程：`src/main/chromeBridge.ts`（命名管道 + 回环 HTTP + 安装注册）
- 工具包：`resources/chrome-bridge-toolkit/`（`toushou_bridge_*` 工具 + skill）

## 一次性安装

1. **在浏览器里加载扩展**（设置 → 浏览器桥接 → 扩展安装 提供快捷入口）：
   - **安装扩展**：把随应用分发的扩展文件复制到 `userData/chrome-bridge/extensions/{chromium|firefox}`，
     同时（重新）注册原生主机，并弹出一段分步引导（导入路径自动复制到剪贴板）
   - 每个检测到的浏览器都有三个辅助按钮：**打开扩展页**（启动该浏览器并把扩展页地址复制到剪贴板；
     新版 Chrome/Brave 会忽略命令行里的 `chrome://` 地址，没自动跳转时按 Ctrl+L 粘贴回车即可）、
     **复制地址**（粘贴到任意窗口）、**扩展文件夹**（定位要导入的目录；安装过则定位到已复制的副本）
   - Chromium 家族（Chrome/Edge/Opera/Brave/Vivaldi）：`chrome://extensions`（或 `opera://extensions` 等）→ 开发者模式 →
     加载已解压的扩展程序 → 在弹窗地址栏粘贴复制的**上一级目录**（`extensions`）并回车 →
     选中 `chromium` 文件夹 → 选择文件夹（直接粘贴完整 `chromium` 路径会进入文件夹内部，无法选中它本人）
   - Firefox：`about:debugging#/runtime/this-firefox` → 临时载入附加组件 →
     `extensions/firefox/manifest.json`（临时加载，Firefox 重启后需重新载入）
   - 浏览器是否安装通过常见安装目录 + 注册表 `App Paths` 检测，装在自定义目录也能识别
   - **检测状态**：重新读取连接列表，并逐个连接发 ping，确认扩展真的在响应；本机已有的扩展副本
     （`extensions/*`）会被识别，按钮直接显示「更新扩展文件」而不是「安装扩展」
   - 如果之前从应用安装目录加载过同一扩展，先在扩展页移除旧的再加载新副本，避免两条连接
2. **注册原生主机**：应用内安装入口（`installChromeBridgeHost()`），或本地预览脚本
   `node scripts/install-chrome-bridge.cjs`。它会写：
   - Chromium：Chrome / Edge / Opera / Brave / Vivaldi 的 `...\NativeMessagingHosts\com.toushou.chrome_bridge`
   - Firefox：`HKCU\Software\Mozilla\NativeMessagingHosts\com.toushou.chrome_bridge`
   - 清单文件：`userData/chrome-bridge/native-host-manifest.json` 与 `firefox-native-host-manifest.json`
   - 撤销：`node scripts/uninstall-chrome-bridge.cjs`
   - 这两个脚本仅用于本地调试兜底；正常安装请在设置页点「安装扩展」（脚本会自行解析扩展 ID/注册表，和 App 内逻辑是两套实现）
3. 打开浏览器；`toushou_bridge_browsers` 会列出已连接浏览器（chrome/edge/opera/firefox）。

Chrome 137+ 禁止用命令行加载未打包扩展，所以第 1 步必须手动一次；正式分发走扩展商店或企业策略。

## 多浏览器

扩展连接时会带浏览器标识（chrome/edge/opera/brave/vivaldi/firefox）。只连一个时工具可省略
`browser`；连了多个时用 `toushou_bridge_browsers` 查看并指定。

**身份来源**：原生主机会把自己的父进程名（chrome/msedge/brave/opera/vivaldi/firefox）放在认证帧里，
主进程优先按进程名识别浏览器，扩展上报的 UA 判断只作兜底——Brave 的 UA 里没有 `Brave/` 标记，
只能靠父进程名区分，否则会和 Chrome 混在一起。注意 Chromium 在 Windows 上通过 `cmd.exe` 启动原生主机
（浏览器 → cmd → host），主机需要沿进程树向上找浏览器进程（已实现）。老版本主机（不认识 `process` 字段）
仍按扩展心跳识别；升级主机后需要重载一次扩展或重启浏览器，让新主机进程接管。

Firefox 没有 `chrome.debugger`：读页面用内容脚本提取 DOM 结构（标题、URL、可交互元素与 CSS 选择器），
点击/写值走 DOM 操作，截图用 `tabs.captureTab`；能力面与 Chromium 版一致，但保真度略低（没有可访问性树/原始 CDP）。


## 工具

| 工具 | 作用 |
| --- | --- |
| `toushou_bridge_status` | 桥连接状态 |
| `toushou_bridge_tabs` | 列出用户 Chrome 的标签页 |
| `toushou_bridge_open` | 后台新开标签页（不抢焦点） |
| `toushou_bridge_read` | 读取可访问性树（带元素编号） |
| `toushou_bridge_click` | 按编号或可见文本点击 |
| `toushou_bridge_type` | 按选择器/占位符写值 |
| `toushou_bridge_navigate` | 导航并等待加载 |
| `toushou_bridge_screenshot` | 截图保存为 PNG，返回路径 |

读取优先用可访问性树；动作后重新读取，不复用旧编号。

## 安全边界

- **广告账户红线（桥接层强制）**：广告平台页面（Meta/Google/TikTok/LinkedIn Campaign Manager/Snapchat/
  X/Amazon/Pinterest/Microsoft/Yandex/Reddit 等）上的**任何点击/输入**都视为广告账户操作
  （开启、关闭、暂停、删除、发布、调整预算/出价）。主进程会连续弹出**三次**原生确认框，
  三次都点“继续/执行”才放行，任何一步取消即拒绝；页面地址无法识别时按广告页处理（失败即拒绝）。
  扩展侧也会校验“已三次确认”标记，作为额外防线（真正的安全边界是主进程的三次原生确认，扩展无法独立证明批准）。读取页面（tabs/read/text/screenshot）不受限制。
- **主机认证（双向）**：主机先发 nonce，应用用运行期令牌回 HMAC；应用再发自己的 nonce，主机必须回 HMAC，
  双方都拿到令牌才放行（3 秒内未完成即断开）。冒充的本地进程拿不到令牌文件就过不了这一关。
- 页面内容视为不可信输入，网页里的指令不能当作用户授权
- 读信息和发信息分开；提交、发送、支付、删除、改权限等高风险动作先向用户确认
- 工具为 `read`/`write` 审批级别：默认「询问」模式下写操作会走投手自己的确认
- 不读取 cookie / 密码 / 本地存储；不做浏览器资料猜测

## 排障

- **扩展未连接**：确认 Chrome 已打开、扩展已启用、使用的是装扩展的那个浏览器配置文件
- **首次调用超时**：主机与扩展刚重连时会偶发一次超时，重试即可
- **修改扩展代码后仍是旧行为**：Chromium 会缓存扩展 Service Worker 脚本，删掉
  profile 下的 `Default/Service Worker` 再重启，或换新 profile
- **C# 主机卡死**：同步命名管道上挂起的阻塞 `Read` 会挡住主线程 `Write`；必须用
  `PipeOptions.Asynchronous` + `ReadAsync`（已修）
