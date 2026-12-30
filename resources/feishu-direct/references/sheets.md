# 电子表格 Sheets 详细手册

> 本文件是 feishu-direct v2 Skill 的按需参考手册。路径相对于 skill 目录；主文件见 `SKILL.md`。仅在需要对应域的完整参数、字段结构或边界说明时阅读本文件。

## 三、电子表格 Sheets（原地写 + 导出解析读）

```bash
# 新建与查看工作表（纯 HTTP 返回所有工作表的 sheetId、名称、行列数）
fls sheet create --title "Q4 投放数据汇总"
fls sheet sheets "<url或token>"

# 写入单元格（原地写，URL 不变；自动识别 '=' 开头字符串为公式并编译 RPN formulaData）
# 不传 --sheet-id 时纯 HTTP 自动获取默认工作表 ID；也可传 --sheet-id 或 --sheet "工作表名"
fls sheet write "<url或token>" --cells '{"A1":"渠道","B1":"消耗","C1":"收入","A2":"抖音","B2":1000,"C2":2500,"D2":"=SUM(B2:B10)"}'
fls sheet write "<url或token>" --sheet "明细表" --cells '{"B2":2000,"C2":null,"F5":"=AVERAGE(B2:B3)"}'
# 注：传 null 或空字符串 "" 表示清空该单元格；跨表引用等复杂场景先用 fls sheet sheets 拿 sheetId

# 区域二维数组批量写（行优先，一次请求提交；超出 200 格自动分批；严格限制在 --range 内不越界写，支持 --values-file 或 @file.json）
fls sheet write "<url或token>" --range A1:C3 --values '[[1,2,3],[4,5,6],[7,8,9]]' --sheet-id <sheetId>

# 列出工作表后按名称/范围读取（--rows 额外返回二维数组 rows；公式在 formulas 字段）
fls sheet read "<url或token>"
fls sheet read "<url或token>" --sheet "明细表" --range A1:H50 --rows
fls sheet read "<url或token>" --sheet-id "<sheetId>" --range A1:H50   # 也可按 sheetId 精确读取（内部映射到精确表名）
fls sheet export "<url或token>" [--out ./数据表.xlsx]   # 直接导出原始 xlsx 文件保存到本地（保留真实公式/样式，纯 HTTP）
```

- `sheet read` 返回 `{ ok, sheetNames, sheets: [{ name, nonEmptyCount, returnedCells, cellsTruncated, cells, formulas?, ...(rows 时含 rows, rowsTruncated, rowsRange, totalBounds) }], truncated?, ... }`（指定 `--sheet` 时还含 `requestedSheet` 为匹配到的精确真实表名）。
- **纯 Node 解析与批内提速（v2.1）**：底层仍调用飞书官方 xlsx 导出保证数值/公式/类型与飞书完全一致，但**解 zip 和 XML 解析已改为内置纯 Node 实现（零 Python、零临时文件落盘）**，3.6MB 工作簿本地解析仅约 20ms。同进程 `fls batch` 中 10 秒内的同一表格多次 `sheet read` 自动复用同一次导出的内存 xlsx 缓冲（实测第 2~4 个区间读取只需几毫秒）；传 `--refresh` 可强制重新导出最新数据（跨进程单次 CLI 每次都实时导出，无跨进程旧缓存）。
- **大表输出上限保护（防撑爆上下文）**：默认 `cells` 每张表最多输出 5000 个非空格（`--max-cells N` 调整，`--max-cells 0` 取消上限）；`--rows`（或指定 `--sheet` 时自动带 `rows`）的二维数组默认最多 200 行 × 40 列（`--max-rows`/`--max-cols` 调整）。出现 `truncated:true` 或 `cellsTruncated`/`rowsTruncated` 为 `true` 时，**说明只返回了部分单元格**，请根据 `rowsRange`（如 `A1:AN200`）与 `totalBounds` 用 `--range` 分段续读或显式调大上限。`nonEmptyCount` 为区域内真实非空总数，`returnedCells` 为 `cells` 里实际返回格数。`--range` 支持 `$A$1:$C$3` 写法，行号从 1 起（`A0` 报 `BAD_RANGE`）。
- **`--sheet` 精确匹配与防写错页签**：`--sheet` 按精确名称 → 忽略大小写精确名称 → 唯一子串模糊匹配的顺序解析（`sheet read` 请传表名或改用 `--sheet-id` 传 ID）；匹配不到报 `SHEET_NOT_FOUND`（带 `availableSheets`），子串匹配到多个报 `AMBIGUOUS_SHEET`（带 `candidates`）。**`sheet write`/`sheet style` 等写命令传错或不存在的 `--sheet` 会直接报错并拒绝执行，绝不会静默写到默认工作表**。
- **重要已知边界（飞书导出器行为）**：飞书导出 xlsx 时，公式单元格只写 `<f>` 不写 `<v>` 缓存值。因此 `sheet read` 对公式单元格在 `cells` 中给出**公式字符串**（如 `"=SUM(B2:B10)"`），并在 `formulas` 中列出全部公式映射。公式本身在飞书网页/客户端里会真实计算（已验证 `SUM`、`AVERAGE`、`IF`、`ROUND`、`SUMPRODUCT` 等）。
- `sheet write` 返回写入格数与成功状态（内部失败自动逐格回退重试）；多格批量写在单个 HTTP 请求内完成。

### 电子表格样式、合并、行列尺寸、冻结与工作表外观（纯 HTTP `user_changes`，均已验证）

```bash
# 样式（--range 支持单区域或逗号分隔多区域；--sheet 指定工作表名 或 --sheet-id 指定 sheetId）
fls sheet style "<url或token>" --range A1:C1 --bold --bg "#ffee00" --align center
fls sheet style "<url或token>" --range B2:B20 --color "#ff0000" --font-size 20 --underline
fls sheet style "<url或token>" --range A1 --italic
fls sheet style "<url或token>" --range A1 --bold false          # 取消加粗（fontWeight 400；等价 --no-bold）
fls sheet style "<url或token>" --range A1 --italic false          # 取消斜体（等价 --no-italic）；取消下划线用 --no-underline
fls sheet style "<url或token>" --range A1:B2 --style-json '{"fontInfo":{"fontWeight":700},"backColor":"#fff258"}'

# 合并 / 取消合并单元格（--range 支持逗号分隔多个区域）
fls sheet merge "<url或token>" --range A1:B2
fls sheet merge "<url或token>" --range A1:B2 --unmerge

# 列宽、行高（列宽可用 --col B 单列或 --cols B:D 连续列；行高 --row 2 表示第 2 行，行号从 1 起）
fls sheet col-width "<url或token>" --col B --width 200
fls sheet col-width "<url或token>" --cols B:D --width 160
fls sheet row-height "<url或token>" --row 2 --height 50

# 冻结窗格（--rows/--cols 为冻结的行数/列数，0 表示该方向不冻结）
fls sheet freeze "<url或token>" --rows 1 --cols 1               # 冻结首行首列（topLeftCell B2）
fls sheet freeze "<url或token>" --rows 1 --cols 0               # 仅冻结首行

# 插入/删除行列（行 --at 从 1 起；列 --at 传列字母）
fls sheet insert-rows "<url或token>" --at 5 --count 2
fls sheet delete-rows "<url或token>" --at 5 --count 2
fls sheet insert-cols "<url或token>" --at B --count 1
fls sheet delete-cols "<url或token>" --at B --count 1

# 工作表改名与标签颜色（改名 committed: true 并同步本地缓存，后续可立即用新名 --sheet）
fls sheet rename-sheet "<url或token>" --sheet Sheet1 --name "主数据表"
fls sheet tab-color "<url或token>" --sheet "主数据表" --color "#3366ff"
```

- **样式只改指定项（已修复并经导出 xlsx XML 独立核验）**：只传 `--bg` 就只改背景色、只传 `--color` 就只改字色，**不会顺带把文字加粗或变斜体**；显式传 `--bold`/`--bold false`/`--no-bold`、`--italic`/`--italic false`/`--no-italic`、`--underline`/`--no-underline` 才改对应字形属性。
- 以上全部走 `POST /space/api/v2/sheet/user_changes`（样式 opcode 61、合并 `setSpans` 9、列宽 18、行高 17、冻结 27、行列增删 5/6/7/8、工作表属性 21），服务端返回 `ACCEPT_COMMIT` 后返回 `{ ok: true, committed: true, newRev }`。**已导出 `.xlsx` 解 XML 独立核验**：加粗/斜体/下划线、字色 `foreColor`、背景色 `backColor`、字号（`--font-size` 单位为 px，导出 pt 换算如 18px≈14pt）、`--align left|center|right`（映射 0/1/2）、合并区与取消合并、自定义列宽行高、`pane` 冻结参数、`tabColor` 均真实生效。
- **页签增删边界（实测未封装）**：**新建/删除工作表页签**因服务端 RCE zone 锁限制未封装。需要新页签请在 UI 添加后用 `rename-sheet` 改名或直接读写；或用 `fls sheet create` 新建一张独立电子表格。

---

## Sheets 补充：`--dry-run` 与创建稳定性

- **`sheet write --dry-run`**：先经 `resolveSheetTargetMeta` 严格解析页签（不存在的 `--sheet` 一样报 `SHEET_NOT_FOUND`）并构建单元格映射，返回 `cellCount` 与前 20 格 `cellsPreview`（`truncatedPreview` 标记是否截断），不写单元格。
- **`sheet style --dry-run`**：返回目标 `sheetId`、`ranges` 数量与最终合成的 `style` JSON 对象（可在预演时直接确认不会误加粗/斜体），不提交 `user_changes`。
- **`sheet merge --dry-run`**（含 `--unmerge`）：返回合并/取消合并的 `ranges` 与 `sheetId`，不提交。
- **新建文件瞬时重试**：`sheet create`（以及 `docs create` / `bitable create` 内部建节点）遇到飞书服务端偶发瞬时 `Fail` 或非鉴权繁忙错误会自动指数退避重试（最多 4 次）；鉴权失败或权限拒绝类错误立即抛出绝不重试。
