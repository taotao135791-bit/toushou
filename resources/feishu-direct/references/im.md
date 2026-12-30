# 即时消息 IM 详细手册（`fls im`）

> 本文件是 feishu-direct v2 Skill 的按需参考手册。路径相对于 skill 目录；主文件见 `SKILL.md`。仅在需要对应域的完整参数、字段结构或边界说明时阅读本文件。

## 一、即时消息 IM（全部纯 HTTP，含 Protobuf 网关与上传下载）

### 会话搜索与成员

```bash
fls im chats --limit 30                       # 最近会话列表（群名、单聊对方真实姓名、机器人标注）
fls im chats --query "项目周报" --type group  # 按群名搜索（type: group 群 / p2p 单聊）；返回 { chats: [{ chatId, name, type, memberCount, lastMessagePosition, ... }] }
fls im info "<chatId或精确群名>"               # 会话详情（含群描述 description、群公告文档链接 announcementUrl）
fls im members "<chatId或精确群名>" --limit 200 # 群成员列表（含机器人标记）
```

- `chats` 返回的 `chatId` 可直接传给后续所有 `im` 命令；`history`/`read` 等读操作也支持传非精确群名（单一模糊匹配可用），但写操作仍要求精确名或 chatId。
- **群公告读写**：`im info` 返回 `announcementUrl`（形如 `https://<域名>/docx/<token>`）时，群公告就是一篇云文档，直接 `fls docs read "<announcementUrl>"` 读取、`fls docs append` / `replace` 原地修改（已验证可读）。修改群描述用 `im group-desc`。

### 读取历史消息（支持任意日期、任意时间段）

```bash
# 最近 N 条（默认过滤已撤回与系统消息，统计在 filteredSystem / filteredRecalled）
fls im history "<chatId或群名>" --limit 50

# 任意日期或精确到分钟的区间：position 多探针二分定位 + 批量拉取 + 精确毫秒过滤
fls im history "<chatId或群名>" --from "2026-07-01" --to "2026-07-13"
fls im history "<chatId或群名>" --from "2026-07-13 18:00" --to "2026-07-13 20:00" --limit 500

# 双向游标翻页（均严格排他边界，翻页不重复边界消息）
fls im history "<chatId或群名>" --before-pos 12345 --limit 50   # 拉 position 严格小于 12345 的更早消息（向前翻旧）
fls im history "<chatId或群名>" --after-pos 12345 --limit 50    # 拉 position 严格大于 12345 的更新消息（向后翻页）

# 拉历史同时把其中的全部图片/文件下载到本地目录（含多图富文本 post 的每张图）
fls im history "<chatId或群名>" --from "2026-07-01" --download-media --out-dir ./im_media

# 可选开关：--include-recalled（保留撤回占位） --include-system（保留系统消息）
#          --types text,image,file（按类型过滤；pic 代表 image，media_all 代表带媒体的消息）
#          --concurrency 4（并发批次数，默认 4，最大 12） --desc（按时间倒序） --no-senders（不补发送人姓名）
```

- 返回结构与翻页/完整性字段：
  - 通用字段：`{ ok, mode: 'latest'|'range'|'cursor', chatId, chatName, timezone, count, returned, filteredSystem, filteredRecalled, messages: [...] }`。
  - `range`/`cursor` 额外含 `scan`（同 `rangeInfo`），`range` 还含 `fromTime`/`toTime`、`truncated`（是否因 `--limit` 截断）、`partial`（是否未完整覆盖扫描区间或有批次失败）。
  - 翻页游标：有未返回的更早/更新内容时含 `hasMore: true` 与 `pagination: { beforePos?, afterPos? }`（另有 `nextBeforePos`/`nextAfterPos` 便捷字段）。把 `pagination.beforePos` 传给 `--before-pos` 继续拉更早、把 `pagination.afterPos` 传给 `--after-pos` 继续拉更新。
  - `--limit` 语义：`latest` 默认 `--limit 20`；`range` 模式不传 `--limit` 时默认返回区间内**全部**匹配消息（受 `--max-fetch` 扫描位置窗口上限默认 50000 保护），传 `--limit` 时正序取区间最早 N 条、`--desc` 时取区间最新 N 条。只传 `--to` 不传 `--from` 时会从 `--to` 自动往前分页扫描直到凑够 `--limit`（未传 limit 则尽量扫到会话开头或 `--max-fetch`），不会只扫一小段。
  - 拉取批次遇到网络抖动/限流会自动退避重试并串行补拉失败批次一次；若重试后仍有失败批次或区间超出扫描上限，返回 `partial:true`/`failedBatches`/`hint` 如实告知并给续拉游标，绝不把残缺结果伪装成完整结果。
- `messages` 按 `position` **从旧到新升序排列**（`--desc` 时倒序）。单条消息字段：
  - 通用：`messageId`, `position`, `type`, `senderId`, `senderName`（机器人有 `senderIsBot: true`）, `tsMs`, `time`（`timezone` 时区下的本地时间字符串）, `replyCount`, `rootId`/`parentId`（回复消息才有）；
  - `type` 值：`text`（`text` 正文）、`post` 富文本（`title`, `text`, 内嵌图 `imageKeys`）、`image`（`imageKey`, `mediaKey`, `width`, `height`）、`file`（`fileKey`, `fileName`, `fileSize`, `mime`）、`audio`（`mediaKey`, `duration`）、`card`（`text` 摘要）、`sticker`, `merge_forward`, `cloud_file` 等；
  - 带 `--download-media` 时：消息上额外附 `localPath`（首个下载文件路径，兼容单文件习惯）、`localPaths`（全部下载文件路径数组）、`localMedia`（每项 `{key, ok, path, bytes, contentType}`），顶层附 `mediaStats: { downloaded, failed }`；多图 post 会逐张下载不漏图。

### 全局搜索聊天消息 / 群聊 / 联系人（纯 HTTP，无需逐群翻历史）

```bash
fls im search "周报" --limit 20                                  # 全局搜消息内容（默认 --type message）
fls im search "投放方案" --type chat --limit 10                  # 全局搜群聊（--type chat，返回 chatId、群名、人数、是否成员）
fls im search "张三" --type user --limit 10                      # 全局搜联系人/用户（--type user，返回 userId、姓名、部门/简介、p2pChatId）
fls im search "复盘" --chat-id <chatId或群名> --limit 20          # 限定在指定会话内搜消息（--chat-id 也接受群名自动解析）
fls im search "周报" --start "2026-12-01" --end "2026-12-25"      # 按日期时间段过滤消息（--start/--end 或 --from/--to）
fls im search --at-me --limit 20                                 # 搜「@我」的消息（可不带关键词）
fls im search "进度" --at-me --from-me --pin                     # 组合过滤：--at-me（@我）、--at-all（@所有人）、--from-me（我发的）、--pin（置顶消息）
fls im search "周报" --from-user "<userId1,userId2>" --msg-type text # 按发送人 userId 过滤、按消息类型过滤（text/post/image/file/card 等）
fls im search "周报" --page-token "<上次返回的 nextPageToken>"      # 翻下一页（也可直接调大 --limit 自动连续翻页）
```

- 底层为 `11021` `usearch.UniversalSearch` 纯 HTTP 请求。消息结果包含 `messageId`、`chatId`、`chatName`（自动补群名）、`senderId`/`senderName`（自动补发送人姓名）、`summary`（命中摘要）、`time`/`tsMs`；`total` 为命中总数，`hasMore`/`nextPageToken` 供翻页。
- 拿到 `messageId` 后用 `fls im read <messageId>` 看完整正文；要下载原图文件用 `fls im download`。

### 按 messageId 取消息与下载图片/文件原图原件

```bash
fls im read <mid1,mid2>                       # 按 messageId 批量取指定消息（注意：不是读群历史，读群历史用 im history）
fls im download <mid1,mid2> --out-dir ./dl    # 下载这些消息里的全部图片原图/文件，返回 { results: [{ messageId, ok, path, bytes, contentType }] }
fls im resources "<chatId或群名>" --limit 20  # 拉会话内图片/文件资源列表
```

- `im download` 走飞书文件下载接口，图片为原始 PNG/JPEG、文件字节与发送时完全一致；`--out <文件路径>` 仅在只下 1 个文件时使用（自动建父目录、跨盘自动复制兜底）；若传了多个 messageId 或该消息含多张图，指定单文件 `--out` 会明确报错提示改用 `--out-dir`（绝不静默只存第一张丢掉其余）。

### 发消息、回复、撤回、表情

```bash
# 发文本（self = 发给自己的单聊；--reply-to 回复某条消息）
fls im send self --text "你好，这是一条测试"
fls im send "<精确群名或chatId>" --text "收到，我稍后跟进" --reply-to <messageId>

# 发图片（纯 HTTP 分块上传 + Protobuf 消息）与发文件
fls im send "<chatId>" --image /path/to/photo.png
fls im send "<chatId>" --file /path/to/report.xlsx

# 一条命令同时发图片+文字：先发图片再发文本（各自独立 messageId，见返回 results 数组）
fls im send "<chatId>" --image /path/a.png --text "这是截图说明"

# 撤回（只能撤回有权限的消息，返回 { ok, recalled: true }）
fls im recall <messageId>

# 表情回应（emoji 用全大写 key，如 THUMBSUP；--emoji 默认 THUMBSUP）
fls im react <messageId> --emoji THUMBSUP
fls im unreact <messageId> --emoji THUMBSUP
fls im reactions --ids mid1,mid2

# 建群（不传 --members 建 1 人测试群；传 --members uid1,uid2 拉人建群 —— 谨慎，会拉真人）
fls im create-group --name "临时讨论群" [--members uid1,uid2]
```

- 普通文本/图片/文件 `im send` 返回 `{ ok, chatId, chatName, sent, results: [{ kind: 'text'|'image'|'file', messageId, position, tsMs }] }`。**普通发送取 messageId 用 `results[i].messageId`**（富文本 post / 卡片返回顶层 `messageId`）。

#### 发原生富文本 post、用户轻量卡片、编辑消息、转发

```bash
# 发原生富文本 post（--post 或 --title；--text 内 **加粗** 与 [文字](url) 会生成真实富文本节点，\n 自动分段）
fls im send self --post --title "项目周报" --text "一、本周重点：**按期上线**\n详情见 [周报文档](https://example.feishu.cn/docx/xxx)"

# 用 --segments 精确控制行内节点（支持 type: text/bold/italic/underline/code/link/at/br）
fls im send "<chatId或self>" --post --segments '[{"type":"bold","text":"重要通知"},{"type":"text","text":"请"},{"type":"at","userId":"<用户userId>","name":"张三"},{"type":"text","text":"查收 "},{"type":"link","text":"详情链接","url":"https://www.feishu.cn"}]'

# 发用户富文本轻量卡片（cardType=2 TEXT 卡片；正文为富文本 RichText，--actions 挂跳转链接按钮）
fls im send "<chatId或self>" --card --text "投放日报 **ROI 2.8**，环比 +12% [查看明细](https://example.feishu.cn/base/xxx)" --actions '{"打开多维表格":"https://example.feishu.cn/base/xxx"}'

# 原地编辑已发出的消息（读回验证）
fls im edit <messageId> --text "改后的纯文本内容"
fls im edit <messageId> --post --title "新标题" --text "改后的富文本 **加粗正文**"

# 单条转发 / 合并转发（原样转发机器人卡片已验证目标消息 type 仍为 card）
fls im forward <messageId> "<目标精确群名或chatId或self>"
fls im merge-forward <mid1,mid2,...> "<目标会话>"
```

- 富文本 post 与卡片返回 `{ ok: true, messageId, kind: 'post'|'card', ... }`；已发出的富文本 post 读回 `type: 'post'`、标题 `title`、正文 `text`（链接以 `[文字](url)` 呈现，`im read`/`im history` 均已解析）。
- **卡片行为边界（实测）**：`--card` 发的是用户侧 `cardType=2` 轻量卡片（消息 `type` 为 `card`，正文富文本），但**这张卡片被转发时服务端会展开成文本**；若要把一张已有卡片（如机器人卡片）原样转发为卡片，用 `fls im forward <卡片messageId> <目标会话>`（已验证转发后 `type` 仍为 `card`）。现代 JSON 交互卡片的按钮回调逻辑依赖机器人服务端，不在用户会话能力范围内。
- `im merge-forward` 生成一条 `type: 'merge_forward'` 的消息（返回 `messageIds`），其 `text` 摘要为拼合文本，逐条正文请对子消息 `im read`。

#### 消息置顶、群顶部横幅与群管理（全部纯 HTTP）

```bash
# 群消息置顶（会话内 pin 列表，消息置顶栏）：--chat-id 可省略（自动从消息查 chatId）
fls im pin <messageId> [--chat-id <群>]            # 返回 { ok, pinId, verified: true }（已读回验证）
fls im pins "<群>"                                # 列出当前置顶项 { pins: [{ pinId, type, messageId }] }
fls im unpin <messageId或pinId> [--chat-id <群>]    # 取消置顶并读回验证；可传 pinId（配 --chat-id）或 messageId

# 群顶部横幅（聊天窗口顶部横幅公告位，与上方 pin 列表不同）
fls im top-notice "<群>" <messageId>              # 设置某条消息为群顶部横幅（verified: true）
fls im untop-notice "<群>"                       # 取消群顶部横幅（幂等，已移除时直接返回 ok:true）

# 群资料与成员管理（写目标需精确群名或 chatId）
fls im group-rename "<群>" --name "新群名"         # 改群名（读回验证）
fls im group-desc "<群>" --desc "新群描述"          # 改群描述（传 --desc "" 清空，读回验证）
fls im group-add "<群>" --users uid1,uid2          # 拉用户/机器人 userId 进群（读回验证）
fls im group-remove "<群>" --users uid1            # 移出群成员（读回验证；别名 group-kick）

# 个人群消息免打扰（设置自己的提醒开关）
fls im mute "<群>"      # 开启免打扰
fls im unmute "<群>"    # 关闭免打扰恢复提醒
```

- 部分系统/自建机器人本身被开发者限制「不支持加入群组」（如部分官方助手），`group-add` 拉这类机器人会返回飞书原始业务报错（如 `xxx 暂不支持加入群组`）；拉普通成员或允许入群的机器人正常。

---

## IM `--dry-run` 与错误细节

- **`im send --dry-run`**（支持 `send` / `push` 别名，覆盖文本/图片/文件/富文本 post/卡片）：解析严格目标会话（精确群名/chatId/`self`，失败同样报 `AMBIGUOUS_CHAT`/`CHAT_NOT_FOUND`），校验本地图片/文件路径存在但**不上传、不发送**，返回 `{ ok:true, dryRun:true, target:{ chatId, chatName, matchedBy }, plan|preview, hint }`。
- **已撤回消息读取**：`im read` 默认过滤已撤回消息；如需查看撤回占位或复核撤回状态，加 `--include-recalled`。
- **IM 网关网络/超时错误码**：`IM_NETWORK_TIMEOUT`（请求超时，提示先用 `im history` 确认是否已发出避免重复发送）、`IM_NETWORK_ERROR`（网络连接失败）、`IM_HTTP_<status>`（限流/5xx 已退避重试后仍失败）、`IM_CMD_<cmd>_ERR`（服务端业务拒绝，msg 已清洗非乱码文本）、`NO_SESSION`/`AUTH_EXPIRED`（见 `references/troubleshooting.md` 自愈步骤）。
