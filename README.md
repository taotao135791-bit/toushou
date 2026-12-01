# 投手

投手是桌面原生广告优化师 Agent，帮助你读取广告数据、分析表现、制作看板和整理报告。广告平台读数使用只读请求；本机看板和文件操作遵循会话权限与确认设置。

## 下载与安装

**[按平台下载最新正式版](https://github.com/taotao135791-bit/toushou/blob/release-channels/README.md)**。下载页分别列出 macOS Apple Silicon、macOS Intel 和 Windows x64 的版本号、安装包和校验文件。

macOS：打开 DMG，将投手拖入「应用程序」。应用尚未公证，首次打开若被拦截，可右键点击应用并选择「打开」。Windows：运行安装程序；若 SmartScreen 拦截，可选择「更多信息」后继续安装。

V2 使用流程与限制见[多平台读数](docs/multi-platform-readings.md)和 [HTML 看板说明](docs/v2-html-board-evaluation.md)。

## 快速上手

1. 打开投手，按提示安装或连接 Agent 运行时，并在设置中选择模型。
2. 需要分类保存时，从侧栏或输入框创建项目；未选项目时使用默认保存位置。
3. 在「连接」中授权需要的服务。TikTok、AppsFlyer 和 Adjust 支持浏览器授权，Adjust 可只读查询聚合归因报表。Meta Ads 支持只读查询，授权方式见 [Meta 接入说明](docs/meta-ads-connection.md)。Google 通过支持的报表入口读取。
4. 在「今日」选择账户及日期后查看读数；需要进一步分析时，在对话中向投手提问或保存读数到看板。
5. 使用看板和文件功能时，核对来源、数据与权限提示，再确认需要的本机更改。

读取广告报表本身不调用大模型；主动发起 AI 分析或编辑可能产生模型费用。AI 输出的文字结论需要人工复核。

## 使用限制

- AppsFlyer 可读取授权应用的聚合事件并与媒体数据关联；事件和归因口径须分别核对。看板按绑定的数据源和日期刷新，查询配方最多保存 20 组；结果完整性及当天部分数据说明见[接入说明](docs/appsflyer-connection.md)。
- 更新到含 Meta 官方连接的版本后，原 Pipeboard 用户需在连接页重新授权。看板日期范围使用本机日历，可能与账户时区不同。读数尚未与广告后台逐项核对，详见 [Meta 接入说明](docs/meta-ads-connection.md)。

## 最新发版

**v3.1.6（macOS）** 高危门禁收窄：只有改预算/出价、上广告/启用广告、暂停广告需要确认一次，报告编辑器保存/应用/创建/发布报告不再逐步确认；删除 campaign 绝对禁止。坐标优先 ref，controls 增加面板 context，面板滚动后坐标点击要求重新 inspect。安装包未公证，首次打开如被拦截请右键打开。Windows 仍为 v3.1.2。[发布说明](docs/releases/v3.1.6.md) · [开发者提交指南](docs/commit-and-release.md)

## 开发

开发需要 Node 22+ 和 pnpm。首次启动会检测 Agent 运行时。

```bash
pnpm install
pnpm dev
pnpm typecheck
pnpm test
pnpm build
```

运行时兼容性测试使用 `pnpm test:omp`；带凭据的 `pnpm test:omp:live` 不属于默认发布流程。安全边界见[安全模型](docs/security-model.md)，贡献与发版约定见 [AGENTS.md](AGENTS.md)。
