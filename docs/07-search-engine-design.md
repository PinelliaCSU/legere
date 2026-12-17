# 07 · 全文搜索引擎设计

v1.3 从文献的已发布版本中检索，按文献分页，再读取当前页入选的正文。键盘打开全库检索后按回车执行。结果按钮打开对应文献的指定页。页内查找使用阅读器自己的文本层。

- [数据库与一致性](04-database-design.md) · [命令与事件](05-api-contracts.md) · [目录与检索实测](rebuild/catalog.md)
- [v1.2 设计与探针存档](https://github.com/PinelliaCSU/legere/blob/61a5c14/docs/07-search-engine-design.md)

## 1 索引单位与存储

[迁移 001](../src-tauri/migrations/001_init.sql) 建立 `page_fts`。该表使用 SQLite FTS5 的 `unicode61 remove_diacritics 2`、`content=''` 和 `contentless_delete=1`。[迁移 002](../src-tauri/migrations/002_index_generations.sql) 为正文加入代次。`page_text` 按 `(document_id, generation, page_no)` 唯一，保存原文及字符数。

[写入方法](../src-tauri/src/db/repo.rs) 在同一事务中插入正文，再以 `page_text.id` 作为 `page_fts.rowid` 写入分词结果。`page_text_cleanup` 触发器在删除正文前移除对应 FTS 行。空白页推进处理进度，可以没有正文行。数据库初始化时探测 FTS 能力，发行版使用内置 SQLite，实测和回归都采用上述表结构。

## 2 索引分词

[分词实现](../src-tauri/src/index/segment.rs) 通过 `OnceLock<Jieba>` 在进程内复用默认词典。写入和查询均用 `cut(text, false)` 关闭 HMM。每个词仅保留字母和数字类字符，汉字包括在内，再转为小写。空词被过滤。写入时以单空格串接词项，纯 ASCII 词直接写入输出缓冲区，其他词复用查询端的归一化函数。

正文始终从 `page_text.raw_text` 读取。分词串的长度与偏移会因标点、大小写和词间空格而变化，不能用于截取原文。当前实现没有单独的 65,536 字符分词截断，也没有自定义项目词典。

## 3 查询分词

[查询入口](../src-tauri/src/search/mod.rs) 先保留字母、数字及空白字符，再去除首尾空白。双引号、星号、括号等 FTS 语法不会传入分词器。移除标点可能使两侧字符相连，例如 `a-b(c)` 变为 `abc`。`segment_query` 随后按第 2 节的规则切词。清洗发生在查询分词前，直接截取原文中的任意子串没有召回保证。

大小写处理按 Unicode 规则进行。当前检索采用词项匹配，未自动启用简繁转换、任意子串匹配或词前缀扩展。

## 4 MATCH 与参数

| 模式 | 传入词项 | 生成的 MATCH 表达式 | 匹配条件 |
| --- | --- | --- | --- |
| `phrase` | 中文、分词 | `"中文 分词"` | 两个词按顺序相邻 |
| `terms` | 中文、分词 | `中文 AND 分词` | 同页包含两个词 |

表达式和库根过滤均使用 SQL 参数绑定。`rootIds` 为空或省略时包含所有已启用的库根。指定库根时将编号数组绑定为 JSON。查询和独立计数共用相同的表达式及可见性条件。

## 5 短查询、空查询与分页边界

[命令层](../src-tauri/src/commands/index.rs) 对非空输入要求去除首尾空白后至少两个 Unicode 标量，每本文献返回 1–5 个命中页，每次返回 1–50 本文献。只输入一个汉字会得到 `E_INVALID_ARG`。空串或清洗后没有可检索词项时，服务返回空页和零计数。负偏移按零处理。应用不会将过长输入静默截到 200 个字符。

[检索面板](../src/workspace/GlobalSearch.tsx) 使用短语模式，每页 20 本，每本最多显示 3 个命中页。[请求管理](../src/workspace/global-query.ts) 在发送命令前检查输入长度。关闭面板、编辑查询或开始下一次请求会使迟到的回调失效。该操作阻止旧结果覆盖界面，已提交的 Rust 查询仍可能执行到结束。

## 6 v1.3 全库检索

`search_global` 和 `search_global_count` 共用 `search/mod.rs` 中的分词、表达式构造、库根过滤和可见性谓词。候选查询如下。第一项绑定 MATCH 表达式，第二项绑定库根 id 的 JSON 数组，未指定范围时为 NULL。

```sql
SELECT t.document_id, t.generation, t.id, t.page_no, bm25(page_fts)
FROM page_fts
JOIN page_text AS t INDEXED BY idx_page_text_match ON t.id=page_fts.rowid
JOIN documents AS d ON d.id=t.document_id AND d.active_gen=t.generation
JOIN index_generations AS g ON g.document_id=d.id
    AND g.generation=d.active_gen AND g.source_rev=d.source_rev AND g.state='published'
JOIN library_roots AS r ON r.id=d.library_root_id AND r.enabled=1
WHERE page_fts MATCH ?1 AND d.deleted_at IS NULL AND d.text_state='indexed'
    AND (?2 IS NULL OR d.library_root_id IN (SELECT value FROM json_each(?2)))
```

1. SQLite 遍历命中行，覆盖索引只投影四个整数。Rust 按文献累加命中页数，每本保留得分最好的 k 条候选。k 的允许范围为 1–5。并列按页号取舍。独立计数命令使用 `COUNT(DISTINCT t.document_id), COUNT(*)`。
2. 文献按最佳得分升序、文献 id 升序排列。得到全部命中文献数后执行文献分页。即使偏移越界仍返回准确总数。
3. 在同一只读事务中，逐本加载当前页元数据，再按入选 rowid 读原文。摘要和区间仅对所选页面计算。各书的展示顺序按页码升序。默认首页 20 本各 3 条，原文读取上限 60 行。接口最大请求 50 本各 5 条，上限 250 行。
4. `snapshot` 为有序文献 id、代次、命中页数和入选 rowid 的摘要。用户翻页时若摘要改变，客户端重新取第一页并明确提示。每次请求都使用独立读取快照，界面只保留当前页。关键词变化、关闭面板和后续请求会使旧回调失效。

## 7 v1.3 上下文与范围

`hit_ranges` 在原始页文本中按 token 定位，返回页内 Unicode 标量索引的左闭右开区间。原文按整串转小写，保留希腊字母 Σ 在词尾的上下文规则。小写展开时仅记录额外标量的位置，从而能正确处理 `İ` 以及周围的 emoji 和汉字。多个重复 token 的相同区间只保留一次。

`snippet_for` 取首次命中开始位置前后各至多 20 个字符，遇到截断添加省略号，替换换行。原文未定位到连续 token 时保留开头 40 个字符。该路径无需为整页创建字符数组。FTS 内部文本已经分词，摘要直接从 `page_text.raw_text` 截取，可保留原有词间距。

## 8 阅读器定位与失效处理

全库结果按钮只传文献 id 与页号。页面由阅读器打开，退出后恢复原来的操作焦点。来自后端的 `ranges` 使用原始页文本的 Unicode 标量偏移。PDF.js 文本项的拼接顺序、空格和字符长度可能不同，阅读器执行页内查找时按自己的文本层计算高亮位置。全库跳页不会把摘要偏移直接映射到 PDF.js 字形。

同一路径可能存在于不同的文献库。面板在标题和命中按钮上显示文献库、库路径及相对路径的悬停提示。已显示的文献被移除或更新时，相关结果失效，保留输入并提示按回车重查。若请求正在执行，来源更新或移除会使其回调失效。仅添加文献和后台索引进度事件不会反复执行检索或使输入跳动。关闭和重开面板也不会自动发起查询。

[浏览器回归](../scripts/rebuild/browser/app.jsx) 覆盖跨库同名文献、跳转到第 900 页后恢复主页焦点、搜索翻页、目录变化、输入期间迟到的结果及弹窗键盘隔离。

### 文内字面量和密集高亮

[文内查找](../src/reader/search/doc-search.ts)在当前页起按阅读顺序循环。常规文本走字面量匹配，包含可选断词和显式连字符的分支使用分块 Shift-And。软连字符可以在期待连接符时消耗一个位置，否则不推进。对原文的 UTF-16 区间使用偏移映射，避免把规范化长度作为文本层坐标。查找接口默认返回所有摘要。阅读器显示前 60 个命中页的摘要，其余页保留全部区间、计数与循环游标，继续按 Enter 仍能逐条到达。

[高亮层](../src/reader/highlight.ts)对普通页面复用已有矩形。单页达到 1,024 个区间时，每 128 个区间划为一组，按原顺序把能证明不重叠的普通矩形汇入 SVG 路径。重叠部分保留多次着色。旋转和当前激活项沿用 CSS 框。跨组切换恢复上一组，只有新激活组需要重新生成。新的缩放或文本坐标仍按原页面重建。详见[密集高亮实验](rebuild/probes.md)。

## 9 增量、重建与可见性

仅当前文件版本对应的已发布代次、未移除且状态为 `indexed` 的文献可以被检索。处于 `building` 的页面可与上一代同时存在。同源重建期间旧代继续可读。新代完整写入并核验来源和任务所有权后，发布事务切换 `active_gen`。文件发生变化后同一事务递增 `source_rev`，撤销旧任务并清空失效指针。扫描确认的新增、更新和复活均在同一事务内登记索引任务。物理删除经过触发器先清对应 FTS 行。

共享 FTS5 表的统计包括尚未发布和等待回收的行，BM25 排序有可能在发布前变化。`snapshot_detects_bm25_changes_even_before_candidate_is_published` 专门构造两本书，在第三组长正文写入后观察已发布书的排名反转。它核验摘要标识随之改变、新代原文在发布前仍不可见、发布后仅新代可见。

## 10 排序与相关性

`bm25(page_fts)` 由 SQLite 为可见命中页评分，数值越低越靠前。SQL 返回候选流，Rust 按下列键完成取舍和排序。

| 阶段 | 比较顺序 |
| --- | --- |
| 每本书保留前 k 页 | 分数升序，分数相同按页号升序 |
| 文献分页 | 本书最佳页分数升序，同分按文献 id 升序 |
| 结果面板呈现 | 已入选的页按页号升序 |

同一页面中出现多个匹配位置只计一个命中页。文献的 `hitCount` 包括未入选的命中页。评分没有按阅读时间或文献库增加额外权重。排序仅保存每本文献至多 k 个页面候选，命中文献总量仍决定聚合内存和文献排序成本。

## 11 性能目标与验证

目标是在 100,000 页中检索常见中文双字词时，`search_global` 含 DTO 组装的 **p95 低于 200 ms**。

| 手段 | 做法 | 检查点 |
|---|---|---|
| 只查倒排 | `WHERE page_fts MATCH` 强制走 FTS5 索引 | 计划含 `SCAN page_fts VIRTUAL TABLE INDEX` |
| 覆盖索引 | `idx_page_text_match(id,document_id,generation,page_no)` | 候选阶段无 `raw_text` 投影 |
| 文献聚合 | 保留每本最好的 k 条，并统计全部可见命中 | 全部翻页后无重复、无漏项 |
| 上下文后置 | 只读取本页命中原文 | `raw_rows` 默认至多 60，最大 250 |
| 预编译与只读连接 | `prepare_cached` 和 WAL 只读快照 | 查询、计数、元数据和摘要对齐 |
| 快照变化 | 查询序号与结果摘要共同决定有效性 | 旧请求不会覆盖后发请求 |

对照实验在 `src-tauri/tests/search_benchmark.rs` 构造 200 本各 500 页，分别测 20% 和 100% 命中的中文双字词。每个版本的两个新进程各预热一次，再各做 10 次查询，单列首次耗时。另用一次带跟踪的运行记录 `rank_us`、`read_us`、`dto_us`、`raw_rows` 和 `raw_bytes`。完整命令与原始数组见 [目录与检索验收](rebuild/catalog.md)。

`GlobalSearchPageDto.tookMs` 由 Rust 从请求解析开始计时，涵盖数据库查询、上下文计算和 DTO 组装。该值不包含 WebView IPC、前端绘制或用户输入延迟。十万页中文常见词和极频词在独立的两组实验中各有 20 个热查询样本。初次耗时另列。报告还保留并发负载下的长尾样本，不能将独占时的热点查询结果当作任意并发负载的上界。

旧方案还列出 100 条预置查询的扩展样本。当前对照专测两档已知命中比例、已知排序和完整文献集合的查询，查验样本范围时应区分这两种实验。当前检索基准保留每本文献 3 个命中页的默认参数。

## 12 边界与复验

| 情况 | 当前行为和检查点 |
| --- | --- |
| 空查询、纯空白或纯标点 | 空词项不构造 MATCH。界面要求输入至少两个字，命令层拒绝非空的单字输入 |
| 双引号、星号、括号和连字符 | 过滤 FTS 语法字符，保留词面与空白 |
| 中文与拉丁字母 | 共用词典和归一化，普通词按词项检索 |
| 重复出现、多字节和大小写展开 | 合并相同范围，按原始 Unicode 标量定位。测试含希腊语、土耳其语、汉字和 emoji |
| 同一文献命中多页 | `hitCount` 统计命中页，输出至多 k 页，每页可有多个不同的 `ranges` |
| 多库、禁用库、软删除 | 计数与排名使用同一可见性条件 |
| 文献数量超过一页 | 按完整排名分页，偏移越界返回空列表和准确总数 |
| 排名后立即发布和回收 | 已开始的只读快照仍得到同一代正文。跨请求排名变化触发首页刷新 |
| 临时断开、改名、替换或交换路径 | 保留已登记身份，独立核对索引与协议的读写边界，参见[目录和恢复回归](rebuild/catalog.md) |

[分词与提取测试](../src-tauri/src/index/tests.rs)、[检索服务测试](../src-tauri/src/search/tests.rs) 和 [十万页基准](../src-tauri/tests/search_benchmark.rs) 可独立执行。桌面构建的复现命令见[实测记录](rebuild/catalog.md)。

```powershell
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib -- index::tests:: search::tests:: jobs::tests::resilience protocol::serve::identity
pnpm test src/workspace
```
