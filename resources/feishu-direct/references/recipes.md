# 端到端业务配方合集（可直接套用改参数）

> 本文件是 feishu-direct v2 Skill 的按需参考手册。路径相对于 skill 目录；主文件见 `SKILL.md`。仅在需要对应域的完整参数、字段结构或边界说明时阅读本文件。

## 常见端到端业务配方

### 配方 1：读取某群本周聊天记录（含图片）并总结发给自己

```bash
fls im chats --query "精确群名" --type group --limit 5        # 拿到 chatId，确认只有 1 个目标群
fls im history "<chatId>" --from "2026-12-21" --to "2026-12-25" --download-media --out-dir /tmp/week_imgs > /tmp/week_msgs.json
# AI 解析 /tmp/week_msgs.json 的 messages（text/senderName/time；下载的媒体看 localPaths 数组或 localMedia，核对 mediaStats.failed），写总结文档或：
fls im send self --text "本周群聊要点总结：……"
```

### 配方 2：用搜索找到文档并原地更新其中一节

```bash
fls search "Q4 投放周报" --limit 10 --type docx               # 拿到 url（优先选自己拥有编辑权限的那篇）
fls docs blocks "<url>"                                      # 查看现有章节结构（确认 --heading 精确文字）
fls docs replace-section "<url>" --heading "二、本周进展" --file ./section2.md
fls docs read "<url>"                                        # 复核内容与 URL 不变
```

### 配方 3：多维表格筛选批量处理并同步回写状态

```bash
fls bitable records "<url>" --filter '[{"field":"审核状态","op":"eq","value":"待审核"}]' --limit 200 > /tmp/todo_rows.json
# 从 /tmp/todo_rows.json 提取 recordId 构造批量更新 JSON，一次 HTTP 更新：
fls bitable update "<url>" --records '[{"recordId":"recA","values":{"审核状态":"已通过"}},{"recordId":"recB","values":{"审核状态":"已驳回"}}]'
```

### 配方 4：批量把多篇测试文档移入回收站（安全可恢复）

```bash
fls drive rm "https://<企业>.feishu.cn/wiki/xxx1,https://<企业>.feishu.cn/wiki/xxx2"
```

---

### 配方 5：在文档里做一份带「原生流程图画布 + 代码块 + 分栏 + @人 + 数据表」的周报

```bash
# 1. 先用 Markdown 建文档（代码围栏内写真实换行即可；支持表格/代码块/@人）
fls docs create --title "第 52 周投放周报" --file ./weekly.md
# 2. 在「素材流转架构」标题后插入原生可编辑流程图画布（URL 不变）
fls docs insert-board "<上一步返回的 url>" --after "素材流转架构" --mermaid $'flowchart LR\n  A[素材产出] --> B{合规审核}\n  B -->|通过| C[广告投放]\n  B -->|驳回| A'
# 3. 原地改文档表格数字（A1 坐标，读回验证）
fls docs table-set "<上一步返回的 url>" --cells '{"B2":"2500","C2":"3.1"}'
```

### 配方 6：本地生成 Excel/PDF 上传到云盘归档并把链接发给负责人/自己

```bash
# 1. 上传到指定云盘文件夹（不带 --folder 默认传根目录；返回带真实文件名的 /file/ 链接）
fls drive upload ./Q4结算表.xlsx ./复盘.pdf --folder "<目标文件夹链接>" > /tmp/up.json
# 2. 从 /tmp/up.json 的 results[].url 取链接，发给 self 或精确群（写群前确认精确群名/chatId）
fls im send self --post --title "本周报表已归档" --text $'报表已上传：\n1. [Q4结算表.xlsx](https://.../file/xxx)\n2. [复盘.pdf](https://.../file/yyy)'
# 3. 若需要归档整理位置，移动到新月份文件夹（读回 verified:true）
fls drive mv "<results[0].url>" --to "<新文件夹链接>"
```

### 配方 7：汇总今天「@我」的消息并发富文本日报给自己

```bash
fls im search --at-me --start "2026-12-25" --limit 50 > /tmp/at_me.json
# AI 阅读 results（含 messageId、chatName、senderName、summary），需要上下文的对 messageId 用 im read 或 im history
fls im send self --post --title "今日 @我 消息汇总" --text $'1. **项目 A**：进展正常\n2. 项目 B：详见 [链接](https://www.feishu.cn)'
```

补充提示：
- 配方里写临时中间 JSON 文件（如 `/tmp/...`）在 Windows 上建议换成当前工作目录下的文件或系统临时目录路径。
- 涉及给群批量发消息/大范围改多维数据前，建议先用 `--dry-run` 预览影响范围。
