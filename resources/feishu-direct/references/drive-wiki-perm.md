# 全局搜索、权限分享、云盘 Drive 与知识库 Wiki 详细手册

> 本文件是 feishu-direct v2 Skill 的按需参考手册。路径相对于 skill 目录；主文件见 `SKILL.md`。仅在需要对应域的完整参数、字段结构或边界说明时阅读本文件。

## 五、全局搜索、权限分享、云盘与知识库文件管理

```bash
# 全局搜索云文档（跨组织内有权限的文档，分页拉取自动去重）
fls search "周报" --limit 20
fls search "投放复盘" --limit 20 --type docx     # type 可选 docx / sheet / bitable / wiki（过滤搜索结果的类型）
# 返回 { total, count, items: [{ token, title, summary, url, kind, objType, isWiki, wikiToken, owner, updateTime }] }
# 拿到 items[].url 后可直接传给 fls docs read / bitable records / sheet read！

# 权限与协作者
fls perm get "<url或token>"                       # 链接分享设置（可读/可编辑范围）+ 协作者数量与列表（别名 fls perm <链接>）
fls perm set-link "<url或token>" --perm view      # 改为「组织内获得链接的人可阅读」（原地改并读回验证）
fls perm set-link "<url或token>" --perm edit      # 改为「组织内获得链接的人可编辑」

# 云盘本地文件上传（纯 HTTP 分片 + Adler-32 校验 + obj/path 读回验证；支持中文/空格路径与多 MB 多分片）
fls drive upload ./报表.pdf ./数据.csv --folder "<文件夹链接或token>"   # 上传一个或多个本地文件到指定云盘文件夹（也可 --files a,b）
fls drive upload ./报表.pdf                                         # 不传 --folder 默认上传到「我的空间」根目录
fls drive upload ./本地.pdf --folder "<文件夹>" --name "重命名后.pdf"   # --name 自定义文件名（仅单次 1 个文件时可用）
# 返回 { ok, count, verifiedCount, folderToken, results: [{ fileToken, nodeToken, name, size, url, verified }] }；
# 每个结果的 url（/file/<fileToken>）可直接传给下面的 download / rename / mv / rm！

# 云盘文件夹与文件 / 知识库节点管理（列表严格以服务端 node_list 为准并过滤 delete_flag，空文件夹准确返回 items:[]）
fls drive ls                                     # 我的空间根目录下的文件夹列表
fls drive ls --folder "<文件夹token或/drive/folder/...链接>" [--limit 50]  # 文件夹内全部内容（文件+子文件夹）
fls drive mkdir --name "12月项目归档" [--parent <父文件夹token>]  # 新建文件夹

# 原地重命名（全部读回验证 verified:true）：支持 /file/ 云盘文件链接、云盘文件夹链接、wiki 链接或纯 token
fls drive rename "<链接或token>" --name "新文件名或标题"   # /file/ 文件走 box update_info + obj/path 核验；文件夹走 explorer/v2/rename 核验；wiki 走知识库接口核验

# 移动云盘文件或文件夹（原地改位置并 obj/path 读回确认目标文件夹已在祖先路径中 verified:true）
fls drive mv "<云盘文件(/file/)或云盘文件夹链接/token>" --to "<目标文件夹token或/drive/folder/链接>"
# 注意：--to 必须是云盘文件夹链接或文件夹 token（传文档链接会明确报错不执行）；wiki 节点移动位置未封装

# 下载云盘原文件（字节一致；自动从 Content-Disposition 解析真实文件名含扩展名，不再变成无扩展名的 file_<token>）
fls drive download "<云盘文件链接(/file/...)或fileToken>" [--out "./下载目录/"]
# --out 以 / 结尾或已存在的目录时保存为该目录下真实文件名（--name 可覆盖）；--out 指向具体文件路径时存为指定路径；不传 --out 存当前目录真实文件名

# 移入飞书回收站（可恢复；支持 /file/ 文件链接（自动解析节点 token）、文件夹链接、wiki 链接）
fls drive rm "<链接或token[,链接2]>"              # 服务端异步任务 + 工具自动批量轮询读回：返回 verifiedRemoved、verifiedCount、verified
```

### 知识库 Wiki 工具

```bash
fls wiki resolve "<wiki链接或wikiToken>"   # 解析出 objToken、objType、kind、title、spaceId、真实 url
fls wiki children "<wiki链接或wikiToken>"  # 列出知识库节点下的子文档
fls wiki create "<父wiki节点链接或wikiToken>" --title "新子页面" [--type docx|sheet|bitable]  # 在知识库指定父节点下建子文档（默认 docx，读回 verified: true）
```

---

## 云盘实现机制与 `--dry-run` / 幂等说明

- **`drive upload`**：走 `box/upload/prepare` + 分片 `merge_block`（`x-seq-list` / Adler-32 十进制校验和 / `x-block-origin-size`）+ `finish`（`mount_point: explorer`），根目录 `mount_node_token` 传空串，指定文件夹传文件夹 token。上传后逐文件查 `obj/path` 确认文件在该文件夹且文件名匹配（`verified:true`）。本地路径支持中文与空格。
- **云盘文件的两套 token（已自动处理，用户无需关心）**：`/file/<fileToken>` 链接里的是文件内容 token，而移动/回收站接口要内部节点 token（`nod...`），改名走 `box/file/update_info` 用文件 token。工具遇到 `/file/` 链接会自动通过 `obj/path` 解析 `nod...` 节点 token，所以 `/file/` 链接可直接传给 `rename` / `mv` / `rm` / `download`。
- **`drive rm` 幂等与读回**：只进回收站（不物理删除）。服务端异步任务受理后轮询最多约 4 秒做 `obj/path` 或 wiki 节点读回，返回 `verifiedRemoved`（每项）与汇总 `verifiedCount` / `verified`。**支持幂等**：已经进过回收站或节点已不存在的文件/节点再次 `drive rm` 会返回 `alreadyTrashed: true`、`verifiedRemoved: true` 且整体 `ok: true`（不报错）。登录态失效（`AUTH_EXPIRED`/`NO_SESSION`）不会被误判为已删除，会如实报错。
- **`drive` `--dry-run`**（支持 `rename` / `mv`（别名 `move`）/ `rm`（别名 `delete`/`trash`））：
  - `drive rename --dry-run` 返回当前名称 `currentName` 与目标 `newName`；
  - `drive mv --dry-run` 返回解析后的 `srcToken`、`currentPathNames` 和 `destFolderToken`（`--to` 非文件夹也会预演阶段报错拦截）；
  - `drive rm --dry-run` 返回 `wouldTrash` 列表（含只读解析出的真实文件名或 wiki 标题），不执行删除。
