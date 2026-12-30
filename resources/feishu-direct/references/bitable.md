# 多维表格 Bitable 详细手册

> 本文件是 feishu-direct v2 Skill 的按需参考手册。路径相对于 skill 目录；主文件见 `SKILL.md`。仅在需要对应域的完整参数、字段结构或边界说明时阅读本文件。

## 四、多维表格 Bitable（强类型直写与批量操作）

所有子命令支持 `<url或appToken或wiki链接>`；`--table` 指定数据表 `tableId`（不传默认第一张表，可先用 `bitable tables` 查 `defaultTableId`）。链接也可带 `?table=tblXXXX`。

### 查看结构与读记录

```bash
fls bitable create --title "项目任务台账"          # 返回 { appToken, wikiToken, url }（用 url 传给后续命令）
fls bitable tables "<url>"                        # { tables: [...], defaultTableId }
fls bitable fields "<url>" [--table tblXXX]        # 字段列表 { fieldId, name, type, fieldUIType, options: [{ id, name }] }

# 读记录（返回 records: [{ recordId, fields: { "字段中文名": 值 } }]）
fls bitable records "<url>" --limit 50 --offset 0
fls bitable records "<url>" --view vewXXXX --limit 50
fls bitable records "<url>" --all --max 5000                       # 全量扫描分页拉取（上限 --max，默认 10000）
fls bitable records "<url>" --filter '[{"field":"状态","op":"eq","value":"进行中"}]' --fields "标题,状态,金额"
fls bitable records "<url>" --filter '[{"field":"金额","op":"gte","value":1000},{"field":"名称","op":"contains","value":"A"}]'
# Windows 下推荐用文件传 JSON 避免 CMD/PowerShell 引号问题（--filter-file / --records-file 已支持）：
fls bitable records "<url>" --filter-file ./filter.json
fls bitable update "<url>" --records-file ./updates.json
```

- `--filter` 是条件 JSON 数组（多个条件为 AND），支持 `op`：`eq`（等于，单选传选项名/多选含该值）、`ne`、`contains`（包含子串/多选包含项）、`gt`、`lt`、`gte`、`lte`、`in`（值精确在数组内，如 `in:["A"]` 不会误匹配 `"AB"`）、`empty`、`not_empty`；数字/日期比较支持数值与日期字符串。**严格校验保护**：`field` 不在表字段中立即报 `UNKNOWN_FILTER_FIELD` 并附 `availableFields`，`op` 不在白名单立即报 `BAD_FILTER_OP` 并附 `supportedOps`，格式错误报 `INVALID_FILTER`——绝不静默返回 0 行或全表命中去误导后续批量写！带 `--filter` 时自动分页扫描最多 `--max-scan`（默认 10000）行后返回匹配项。
- 单选/多选字段读出为名称或名称数组，日期为可解析时间值，人员为对象/ID。

### 字段类型写入值规范（`--values` 按字段名或 fieldId 作为 key）

| 字段类型 | 直接传值写法 | 说明 |
| --- | --- | --- |
| 文本 (1) / 电话 (13) | `"内容"` | 字符串 |
| 数字 (2) | `123.45` 或 `"123"` | 数字或数字字符串 |
| 日期 (5) | `1798000000000` 或 `"2026-12-25 18:00"` / `"2026-12-25"` | 毫秒或时间字符串自动转换 |
| 勾选 (7) | `true` / `false` | 布尔值 |
| 单选 (3) | `"选项名"` | **选项不存在时自动创建新选项**（同一请求内先于写入执行） |
| 多选 (4) | `["选项A", "选项B"]` | **缺失选项自动创建** |
| 链接 (15) | `"https://..."` 或 `"显示文字"` | 链接字段 |
| 人员 (11) | `"<userId>"` 或 `["uid1","uid2"]`（也可传对象按原生结构） | 传用户 userId |
| 附件 (17) | `"/本地/路径/a.png"` 或 `["a.pdf", {"file":"b.png"}]` | **自动上传本地文件到多维附件库并写入**（图片走 `bitable_image`、其他走 `bitable_file`，自动 Adler-32 分片校验，支持多 MB 多分片）；也可传已上传附件对象或 `{type:17,value:[...]}` |

### 批量增、改、删与字段管理

```bash
# 批量新增多行（一次 HTTP 提交 AddRecord + SetRecord，自动建缺失选项；自动跨页读回验证并返回 verified:true 与 verifiedCount、recordIds）
fls bitable add "<url>" --values '{"标题":"需求A","状态":"进行中","负责人标签":["P0"]}'
fls bitable add "<url>" --values '[{"标题":"需求A","金额":100},{"标题":"需求B","金额":200}]'
fls bitable add "<url>" --file ./rows.json

# 更新单行（全表分页定位读回目标 recordId，返回 verifiedReadback 与 updatedFields，不只查前 200 行）或多行（--records / --records-file 一次批量改）
fls bitable update "<url>" --record recXXXX --values '{"状态":"已完成","进度":1}'
fls bitable update "<url>" --records '[{"recordId":"rec1","values":{"状态":"已完成"}},{"recordId":"rec2","values":{"金额":500}}]'

# 批量删除行
fls bitable delete "<url>" --record rec1,rec2,rec3

# 新增字段与修改字段
fls bitable add-field "<url>" --name "优先级" --type select --options "P0,P1,P2"
fls bitable add-field "<url>" --name "预算" --type number
fls bitable update-field "<url>" --field "优先级" --options "P0,P1,P2,P3"
fls bitable update-field "<url>" --field "预算" --new-name "预算(元)"
fls bitable add-field "<url>" --name "截图" --type attachment     # 新增附件字段（type=17，自动带 property.capture）
fls bitable delete-field "<url>" --field "旧字段名或fieldId"        # 删除非主字段（读回 verified: true）
fls bitable rename-table "<url>" --table tblXXXX --name "新表名"   # 数据表改名（--table 也可传当前表名；读回 verified: true）

# 附件上传与写入（--files 逗号分隔多个文件；--append 追加到已有附件而非覆盖；返回 fileToken/size/verified）
fls bitable attach "<url>" --record recXXXX --field "附件" --files ./截图.png,./说明.txt
fls bitable attach "<url>" --record recXXXX --field "附件" --files ./补充.pdf --append
```

- **附件已验证闭环**：本地 PNG 图片、TXT 文本文件、5MB+ 多分片二进制文件均可上传（`prepare` + `merge_block` 带 `x-seq-list`/`x-block-list-checksum`(Adler-32)/`x-block-origin-size` + `finish`），拿到 `file_token` 后写入附件字段 `type:17`，回读 `clientvars` 确认字段含对应附件对象，再经下载接口拉回文件**字节与本地原文件完全一致**。`bitable add`/`update` 在附件字段直接传本地文件路径也会自动完成上述上传。
- **多维结构边界（实测未封装）**：**在已有 Base 里新建/删除数据表、新建/删除视图**未封装（这类 `base.addTable`/`data.addView` 结构 action 在 RCE 返回 `4233` schema/version 校验错误，不强行写入以免破坏 Base）。**已有数据表的**行增删改查、字段增改删、表改名、读现有视图及筛选全部正常；新表/新看板视图在飞书 UI 建好后即可交给 AI 读写。

---

## Bitable `--dry-run` 与字段类型名映射

- **`bitable add --dry-run`**：校验每行字段 key 在表中真实存在（写错直接报 `UNKNOWN_FIELD` 并附 `availableFields`），返回 `wouldAdd` 与首行预览 `previewFirstRow`，不新增行。
- **`bitable update --dry-run`**：要求带 `recordId`（单行或 `--records`/`--records-file` 批量），校验字段 key，返回 `wouldUpdate`、`recordIds` 与 `sampleFields`，不改数据。
- **`bitable delete --dry-run`**：返回 `wouldDelete` 与完整 `recordIds`，不删行。
- **`add-field --type` 支持的类型名/别名**：`text`(1)、`number`(2)、`select`/`single_select`(3)、`multi_select`(4)、`datetime`/`date`(5)、`checkbox`(7)、`user`/`person`(11)、`phone`(13)、`url`/`link`(15)、`attachment`(17)、`formula`(20，仅创建参数映射，复杂公式属性建议用 `--property` JSON 传入或先建好再读写)，也可直接传数字类型码。
