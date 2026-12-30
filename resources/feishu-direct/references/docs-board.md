# 云文档 Docx、评论与原生画板画布详细手册

> 本文件是 feishu-direct v2 Skill 的按需参考手册。路径相对于 skill 目录；主文件见 `SKILL.md`。仅在需要对应域的完整参数、字段结构或边界说明时阅读本文件。

## 二、云文档 Docx 与知识库 Wiki

支持传入 `/docx/...`、`/wiki/...`、`/docs/...` 链接或纯 token；wiki 链接会自动解析成真实 `objToken` 与 `objType`（docx / sheet / bitable）。

### 读取与导出

```bash
fls docs read "<url或token>"                  # 默认直连块接口读取为 Markdown（v2.1 起 source:'blocks'，实测普通文档约 0.7~1.8s，比导出快 3~5 倍）
fls docs read "<url或token>" --outline        # 只返回标题大纲 outline: [{ index, blockIndex, blockId, level, type, text }]，不拉全文正文，最省 token
fls docs read "<url或token>" --section "二、本周进展" # 只读该章节子树（含该标题本身，到下一个同级或更高级标题为止）
fls docs read "<url或token>" --max-chars 4000  # 限制返回字符数，超出返回 truncated:true 与 totalChars（提示用 --section 分段读）
fls docs read "<url或token>" --via-export     # 改走飞书服务端导出兜底（source:'export'，官方排版 Markdown，首行带 # 标题）
fls docs read "<url或token>" --download-images --out-dir ./doc_imgs
                                              # 直连模式并发下载文档原图（download/all 原图接口，非缩略图）到目录，Markdown 图片链接改写为本地绝对路径
                                              # 返回 images（本地路径数组）与 imageDetails（每张 ok/bytes/error）；个别失败不阻断正文并在 imagesFailed 计数
fls docs export "<url或token>" --format pdf --out ./文档.pdf   # 导出原生 PDF（保留排版，纯 HTTP；--format 可选 pdf / docx / md）
fls docs export "<url或token>" --format docx --out ./文档.docx # 导出为 Word（.docx）文件保存到本地
fls docs export "<url或token>" --format md --out ./文档.md     # 导出为本地 .md 文件（走服务端官方导出并解 zip，不加 --out 时以文档标题命名保存在当前目录）
fls docs blocks "<url或token>"                # 纯 HTTP 列出顶层块 { index, blockId, type, text, version }（约 1s 内返回）
fls docs recent --limit 20                    # 最近访问的云文档
fls docs pin                                  # 置顶文档
```

- **直连读取（默认）与导出读取的差异（如实了解）**：
  - 直连全文返回 `{ ok, type:'docx', title, url, token, source:'blocks', markdown, chars, ... }`，`markdown` 首行带 `# <文档标题>`。支持还原标题（heading1~6，更深标题截为 6 级 `#`）、加粗/斜体/行内代码/链接（自动 URL decode）、`@人`（解析真实姓名输出 `[@姓名](mention:uid)`，查不到姓名兜底 uid）、待办勾选状态（`- [x]` / `- [ ]`，读取 `done` 字段）、有序列表连续编号（`1.` `2.`…）、嵌套无序列表、代码块（语言小写围栏、代码内含连续反引号时自动加长围栏）、表格（Markdown 表格，单元格内 `|` 转义为 `\|`、多段落用 `<br>` 连接，首行若有加粗样式保留 `**`）、高亮块（`>` 引用形式并带 emoji，如 `> 💡 ...`）、引用容器（`>`）、分栏（按列顺序展开正文）、分割线（`---`）。
  - 图片在正文里渲染为 `![文件名](https://<域名>/space/api/box/stream/download/all/<token>/)`（不加 `--download-images` 时是飞书原图 URL，需登录态访问；加 `--download-images` 后变本地路径）；同时额外返回 `imageCount` 或 `images`/`imageDetails`/`outDir`；若文档含原生画板/内嵌电子表格，额外返回 `whiteboards: [{ token, blockId }]`（可直接把 token 传给 `fls board nodes`）和 `embeddedSheets` 数组，正文中有对应文字标记不静默丢块。
  - 与 `--via-export` 导出相比，直连正文**不转义普通标点**（如 `186.4` 不会写成 `186\.4`，更适合 AI 直接阅读），首行同样带 `# 标题`。
  - `--section` 定位规则与 `replace-section` 一致：优先 `heading1`~`heading6` **去首尾空格精确相等**，其次子串包含，取第一个匹配；范围从该标题到下一个级别 `<=` 当前标题级别的小节为止。找不到时报 `HEADING_NOT_FOUND`（退出码 1，附 `availableHeadings` 大纲供纠正）；有多个同名/相近标题时返回第一个并在 `matchCount`/`note` 中提示，不会静默读错还不提示。
- `docs read` 若传入的是电子表格（`/sheets/`）或多维表格（`/base/` / wiki 指向 sheet/bitable）链接会自动分流读取（多维默认前 50 行，可传 `--limit`、`--table`、`--view`、`--offset`，筛选与批量操作请用 `fls bitable records`；多维输出已清理内部 `rawFieldMap`/`viewMap` 大字段不撑上下文）；电子表格读取受与 `sheet read` 相同的默认上限保护。
- 类型保护：把 sheet/bitable 链接传给只支持文档的命令（如 `docs append`、`docs table-set`）会立即报 `TYPE_MISMATCH` 并在 `hint` 给出该链接应使用的命令（`fls sheet ...` / `fls bitable ...`），不会拿错 token 去撞接口。
- `docs blocks` 返回的 `blockId` 用于精确删除或定位插入。

### 创建与原地写入（富文本引擎，纯 HTTP）

Markdown 支持语法：
- 标题 `#` ~ `######`（对应 `heading1`~`heading6`）、普通段落、无序列表 `-`、有序列表 `1.`；
- **代码块** 围栏（三个反引号加语言如 `python`，闭合同样三个反引号）：生成真实 `code` 块并设置 `language`，支持 js/ts/py/sh/bash/java/go/rust/c/cpp/c#/sql/html/css/json/yaml/md 等语言名映射，未标语言为 `Plain Text`；
- **行内 @人** `[@名字](mention:用户userId)`（生成原生 `inline-component` 提及组件，可与其他文字、加粗、链接混排在同一段落；userId 可先用 `fls im search "姓名" --type user` 查得）；
- **待办** `- [ ] 事项` / `- [x] 已完成`（`todo` 块带勾选状态）；
- **分割线** 单独一行 `---`；
- **引用块** 连续 `> 文本` 行（`quote_container`）；
- **高亮块** `> [!NOTE]` 开头后接内容行（`callout` 灯泡高亮块）；
- **Markdown 表格** `| 列1 | 列2 |` + `| --- | --- |` + 数据行（真实 `table` 块，表头行自动加粗）；
- **行内样式**：`**加粗**`、`*斜体*`、`[链接文字](https://...)`、`` `行内代码` ``；
- **本地或网络图片**：独立一行写 `![说明](/abs/path/img.png)` 或 `![说明](https://.../img.png)`，会自动下载/上传到文档并插入真实图片块。

```bash
# 新建文档（自动带初始 Markdown 富文本，返回新 wiki/docx 链接 url）
fls docs create --title "海外市场投放周报（第51周）" --file ./weekly.md
fls docs create --title "简短说明" --content-md $'# 概要\n\n**重点**：进度正常。\n\n| 指标 | 数值 |\n| --- | --- |\n| ROI | 2.5 |\n'

# 原地追加到末尾（URL 不变；别名 docs write）
fls docs append "<url或token>" --content-md $'## 补充进展\n\n- 新事项 A\n- [ ] 待跟进事项 B\n'
fls docs append "<url或token>" --file ./more.md

# 原地插入富文本到指定位置（三选一指定位置；不指定则追加到末尾。--after 匹配「第一个」包含该文字的顶层块，多处重复锚点请用 --block 或 --index）
fls docs insert-md "<url或token>" --content-md "## 新插入小节\n\n内容..." --after "上一节的最后一句话"
fls docs insert-md "<url或token>" --content-md "插入到最前面" --index 1
fls docs insert-md "<url或token>" --content-md "插在某块之后" --block <blockId>

# 原地替换某章节正文（保留标题块，替换标题下直到下一个同级/更高级标题前的内容，URL 不变）
fls docs replace-section "<url或token>" --heading "三、下周计划" --content-md $'- 完成 A 上线\n- 推进 B 测试\n'

# 原地文本替换（easysync 字符级替换，自动带最新块版本号并回读验证 verifiedText:true，URL不变；--all 替换全部匹配）
fls docs replace "<url或token>" --old "预计周五上线" --new "已按期上线"

# 原地插入单张图片 / 删除块
fls docs insert-image "<url或token>" --file ./chart.png --after "图表说明文字"
fls docs delete-block "<url或token>" --block blockId1,blockId2

# 插入原生分栏块（grid + grid_column；--cols 每项为一列，列内用 \n 分段；支持 --widths 比例数组）
fls docs insert-grid "<url或token>" --cols '["左栏标题\n左栏正文","右栏内容"]' --widths 0.5,0.5 --after "锚点文字"
```

### 文档内表格读取与单元格原地写入（纯 HTTP，A1 坐标，读回验证）

```bash
# 读取文档内表格（默认第 1 张顶层表格 --table-index 0；返回二维数组 values、单元格坐标与块 ID）
fls docs table-read "<url或token>" [--table-index 0 | --table-block <tableBlockId>]

# 原地改单元格（URL 不变；自动回读比对 verified: true）
fls docs table-set "<url或token>" --cells '{"A1":"新表头","B2":"1234"}'
fls docs table-set "<url或token>" --cell B2 --text "新值"
fls docs table-set "<url或token>" --range A1:B2 --values '[["表头1","表头2"],["值1","值2"]]' [--table-block <id>]
```

- 坐标采用 **A1 表示法**（字母为列 A=第 1 列，数字为行 1=第 1 行）；`--table-index` 从 0 起（0 表示文档中第 1 张表格）。也可先用返回的单元格文本块 `blockId` 配合 `docs replace` / `delete-block` 做复杂排版。
- `docs table-set` 走 OT easysync `user_change` 直接改单元格内文本块，带重试与逐格 `actual === text` 回读校验（实测多轮写入 `verified: true`）。

### 文档内建画板 / 画布并直接画流程图、架构图（原生可编辑节点，纯 HTTP）

飞书文档里的「画板 / 画布 / 流程图 / 思维导图块」底层都是 **`whiteboard`（画板）块**。下列命令在文档里插入的是**真实原生画板块**，用 Mermaid 或 PlantUML 解析生成**原生形状、文字与连线节点**——不是贴一张图片，用户在飞书里可以逐个拖动节点、改字、拉线。

```bash
# 【最常用】一步在文档指定位置建画板并直接画好 Mermaid 流程图（或 PlantUML / 源码文件）
fls docs insert-board "<文档url或token>" --mermaid $'flowchart TD\n  A[用户提需求] --> B{评审通过?}\n  B -->|是| C[开发上线]\n  B -->|否| D[补充方案]\n  D --> A' --after "架构设计"
# 返回 { ok, blockId（文档中的画板块 ID）, boardToken（画板 token）, draw: { boardNodeCount, ... } }

# 用 PlantUML 画（语法如 @startuml ... @enduml）
fls docs insert-board "<url或token>" --plantuml $'@startuml\nstart\n:开始;\n:结束;\nstop\n@enduml'
fls docs insert-board "<url或token>" --file ./flow.mmd

# 画板节点与内容管理（board 为独立画板域，别名 whiteboard / canvas 亦可）
fls board create "<url或token>" [--after 锚点 | --index N | --block 块id] # 仅插入空白画板，返回 boardToken
fls board draw <boardToken> --mermaid "flowchart LR\n A[甲] --> B[乙]" [--append]  # 重画（默认先清空）；--append 追加且自动防节点 ID 冲突
fls board draw <boardToken> --plantuml "@startuml ... @enduml"
fls board nodes <boardToken>                        # 读节点：{ id, text, shapeType, isConnector, x, y, width, height, startObjectId, endObjectId }
fls board update <boardToken> --updates '[{"id":"o123:1","text":"新节点名","x":200,"y":120}]' # 改节点文字/移动/改尺寸（读回验证）
fls board update <boardToken> --node <nodeId> --text "只改这一格文字"
fls board delete <boardToken> --nodes nodeId1,nodeId2 # 删除指定节点（读回验证）
fls board clear <boardToken>                        # 清空画板全部节点（读回 remaining: 0）
fls board export <boardToken> --format svg --out ./架构图.svg   # 导出矢量 SVG（exportType=1，纯 HTTP）
fls board export <boardToken> --format pdf --out ./架构图.pdf   # 导出 PDF（exportType=2，纯 HTTP）
```

- **插入与绘制均已纯 HTTP 读回验证**：建画板块后回读 `client_vars` 确认画板块挂载且 token 匹配；`draw` 写节点后回读 `/whiteboard/block` 确认节点数与节点文字（实测 Mermaid 流程图含菱形判断与连线全部正确渲染，导出 PDF 转 PNG 目视确认无误）。
- **Mermaid/PlantUML 语法范围**：服务端 `parse_syntax` 原生支持 Mermaid（`syntax=2`，实测 `flowchart` 流程图节点与连线）与 PlantUML（`syntax=1`，实测活动图）。其它 Mermaid 图型（如时序图、思维导图 `mindmap`）以服务端解析器实际返回节点为准，可先用 `board draw` 试画并用 `board nodes` 查看结果；解析失败会报 `WB_PARSE_FAIL` 不写入脏节点。
- **速度参考（实测）**：`board nodes` p50 约 **0.65s**；`docs insert-board`（建块+解析+排版+写入+回读）约 **6~10s**；`board draw` 重画约 **4~9s**。

### 评论（文档/电子表格/多维表格通用）

```bash
fls docs comments "<url或token>" [--unresolved]   # 读取评论线程与回复 { count, comments: [{ commentId, resolved, text, messages: [{ name, text, createTime }] }] }
fls docs add-comment "<url或token>" --text "请确认第 3 周数据口径"
# 等价别名：fls comment list "<url>" / fls comment add "<url>" --text "..."
```

> 知识库 Wiki 工具（`wiki resolve` / `wiki children` / `wiki create`）见 `references/drive-wiki-perm.md`。

---

## 本地图表渲染为高清 PNG（插入文档配图流程）（唯一非登录类浏览器场景，仅本地渲染不碰飞书）

当需要「图文并茂的周报」且想生成数据图表时：
1. 本地写一个自包含 HTML（内联 CSS/SVG 或纯 HTML 柱状图，**不要引用外网 CDN** 以防加载慢/失败），设置固定尺寸与高清配色；
2. 渲染成 PNG：`fls chart render --file ./chart.html --out ./chart.png --width 1200 --height 640`（可选 `--scale 2` 或直接对元素 `--selector "#chart"` 裁剪（支持视口外元素自动截全），默认 `--scale 2` 高清渲染，页面脚本复杂时可用 `--wait-ms 2500` 多等一会儿再截）；失败返回明确 JSON 错误码（`FILE_NOT_FOUND` / `NO_BROWSER` / `SELECTOR_NOT_FOUND`）与退出码 1，不留临时浏览器目录或后台进程；
3. 插入飞书文档：Markdown 中单独一行写 `![图表标题](./chart.png)`，用 `fls docs create --title ... --file report.md` 或 `fls docs append` 自动上传图片并插入图片块；
4. 验证：用 `fls docs read "<url>" --download-images --out-dir ./check` 确认文字与图片都真实在文档里。

---

## 文档域 `--dry-run` 细节

- **`docs replace --dry-run`**：返回 `matchedCount` 与每项 `blockId/oldPreview/newPreview`（最多预览各 100 字），不改文档；未匹配到文字同样报 `TEXT_NOT_FOUND`。
- **`docs replace-section --dry-run`**：匹配 `--heading`（先精确后包含），返回 `heading`、`wouldRemoveBlocks` 与 `removedBlockIds`、`newContentPreview`，不调用写接口。
- **`docs delete-block --dry-run`**：返回 `wouldDelete`、`foundCount`、`missingBlockIds` 与块文本预览，不删块。
- 文档原地修改引擎 OT `user_change` 会带最新块版本号并在失败时重试；`insert-md` / `insert-image` / `insert-board` 的 `--after` 统一匹配**第一个**包含锚点文字的顶层块（多处重复请改用 `--block blockId` 或 `--index N`）。
