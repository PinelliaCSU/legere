# 05 · API 契约

本文描述 v1.3 桌面版的公开命令、事件与阅读器接口。参数和返回值的可编译定义见 [CommandMap](../src/contracts/cmd.ts)、[前端类型](../src/contracts/types.ts)、[Rust DTO](../src-tauri/src/contracts/dto.rs) 与 [错误模型](../src-tauri/src/error.rs)。

## 1. 错误模型

Rust 将枚举项序列化为以下错误码。缺少详情时省略 `detail`。

```ts
export type ApiErrorCode =
  | "E_INVALID_ARG" | "E_NOT_FOUND" | "E_DB" | "E_IO" | "E_PERMISSION"
  | "E_PDF_CORRUPT" | "E_PDF_ENCRYPTED" | "E_PDF_NO_TEXT"
  | "E_BUSY" | "E_UNSUPPORTED" | "E_CANCELED" | "E_INTERNAL";

export interface ApiError {
  code: ApiErrorCode;
  message: string;
  detail?: string;
  retriable: boolean;
}
```

下表列出常见情况。调用者以每个响应的 `retriable` 判断能否重试。

| code | 何时使用 | retriable |
|---|---|---|
| `E_INVALID_ARG` | 参数缺失/越界/类型不符 | false |
| `E_NOT_FOUND` | 文档 id / 库根 id 不存在，或文件已消失 | false |
| `E_DB` | SQLite 执行失败、迁移失败 | false |
| `E_IO` | 文件读写失败（非权限原因） | true |
| `E_PERMISSION` | 目录/文件访问被拒绝 | false |
| `E_PDF_CORRUPT` | PDF 结构损坏、无法解析 | false |
| `E_PDF_ENCRYPTED` | 需要密码 | false |
| `E_PDF_NO_TEXT` | 可打开但无可提取文本（扫描件） | false |
| `E_BUSY` | 任务正在执行、库列表并发变更或文件身份待核对 | true |
| `E_UNSUPPORTED` | 当前 SQLite/平台能力不支持（如无 FTS5） | false |
| `E_CANCELED` | 调用方主动取消 | false |
| `E_INTERNAL` | 兜底，不应出现 | true |

命令以 `ApiError` 返回失败信息。`message` 供用户阅读，底层错误的补充信息保存在 `detail`。

## 2. 通用 DTO

以下为主要字段。完整结构和枚举以本页开头链接的定义为准。

```ts
export interface PageDto<T> { items: T[]; total: number; offset: number; limit: number }
export type MetaState = "pending" | "ok" | "failed";
export type TextState = "pending" | "indexing" | "indexed" | "no_text" | "failed";
export type ReadMode  = "continuous" | "single";

export interface LibraryRootDto {
  id: number; path: string; displayName: string;
  enabled: boolean; createdAt: string; lastScannedAt: string | null;
}

export interface DocumentDto {
  id: number; libraryRootId: number;
  fileName: string; relPath: string;
  sizeBytes: number; mtimeMs: number;
  pageCount: number | null;
  pdfTitle: string | null; pdfAuthor: string | null;
  metaState: MetaState; textState: TextState;
  lastOpenedAt: string | null;
  hasProgress: boolean;                 // 便宜的一列，列表/筛选用
  progressPage: number | null;          // LEFT JOIN reading_progress.page_no，供主页转盘/列表直接显示「读到第几页」
}

export interface DocumentDetailDto extends DocumentDto {
  absPath: string;
  pdfSubject: string | null; pdfKeywords: string | null;
  pdfProducer: string | null; pdfCreator: string | null; pdfCreationDate: string | null;
  indexErrorCode: string | null; indexErrorMsg: string | null;
  bookmarks: BookmarkDto[];
  progress: ProgressDto | null;
}

export interface DocumentQuery {
  text?: string;                 // 文件名/标题模糊匹配
  rootIds?: number[];
  folder?: string;              // 库根内以 / 分隔的目录，含其后代。省略或空串表示全部
  textStates?: TextState[];
  sort: "name" | "recent" | "added" | "size";
  order: "asc" | "desc";
  offset: number; limit: number; // limit 上限 200
}

export interface DirectoryQuery {
  rootId: number | null; path: string; offset: number; limit: number;
}
export interface FolderDto {
  rootId: number; path: string; name: string; docCount: number; hasChildren: boolean;
}
export interface DirectoryPageDto {
  items: FolderDto[]; total: number; documents: number; offset: number; limit: number;
}
export interface LibraryResumeDto {
  activeDocumentId: number | null; latest: DocumentDto | null;
}
export interface ScanOutcomeDto {
  scanned: number; added: number; updated: number; revived: number; removed: number;
  incompleteRoots: number; settling: number;
}
export interface DocumentSourceDto {
  url: string; sizeBytes: number; pageCount: number | null; fileName: string;
}

export interface ProgressDto {
  documentId: number; pageNo: number;
  scrollRatio: number; zoom: number; mode: ReadMode; updatedAt: string;
}

export interface BookmarkDto {
  id: number; documentId: number; pageNo: number;
  title: string; note: string | null; color: string | null;
  createdAt: string; updatedAt: string;
}

export interface IndexStatusDto {
  workerOwner: "starting" | "local" | "external";
  paused: boolean; manualPaused: boolean; workers: number;
  queued: number; running: number;
  documentsIndexed: number; documentsPending: number;
  documentsFailed: number; documentsNoText: number;
  current: { documentId: number; pageNo: number; totalPages: number } | null;
}

export type SearchMode = "phrase" | "terms";
export interface GlobalSearchParams {
  query: string;
  mode: SearchMode;
  rootIds?: number[];
  hitsPerDocument: number;   // 上限 5，默认 3
  documentOffset: number; documentLimit: number; // 上限 50
}

export interface GlobalSearchHitDto {
  pageNo: number;
  snippet: string;              // 原始文本上下文（含省略号）
  ranges: [number, number][];   // 页内 raw_text 的 Unicode 标量序号，左闭右开
}

export interface GlobalSearchResultDto {
  document: DocumentDto;
  hits: GlobalSearchHitDto[];
  hitCount: number;   // = 命中**页数**（不是命中次数）；与 hits.length 的关系：hitCount 可为全量页数，hits 最多 hitsPerDocument 条
}

export interface GlobalSearchPageDto {
  items: GlobalSearchResultDto[]; totalDocuments: number; snapshot: string;
  offset: number; limit: number; tookMs: number;
}

export interface AppInfoDto {
  version: string; dataDir: string; dbPath: string;
  ftsEnabled: boolean; contentlessDelete: boolean;
  textEngine: string;              // 当前离线提取实现为 "lopdf"
}

export type SettingsMapDto = Record<string, string>; // 值按字符串保存，具体格式由设置项定义
```

序列化的字段采用 `camelCase`。请求可省略标有 `?` 的字段，响应中可空的值一般用 `null`。`DocumentDto` 从文献和进度表左连接获取，`progressPage` 支持主页直接展示进度。`IndexStatusDto` 汇总调度状态、持久队列及文献状态。检索结果先按文献和页选出目标，再提取原文片段。

## 3. Command 注册表

所有命令使用 `snake_case`，并以 `async fn` 注册。表中列出典型错误。读写数据库的命令还可能返回 `E_DB`，执行线程异常时可能返回 `E_INTERNAL`。

| # | Command | 入参 | 返回 | 错误码 | 归属 |
|---|---|---|---|---|---|
| 1 | `ping` | — | `{ ok: true, version: string }` | `E_INTERNAL` | M01 |
| 2 | `app_info` | — | `AppInfoDto { version, dataDir, dbPath, ftsEnabled, contentlessDelete, textEngine }` | `E_DB` | M01/M03/M09 |
| 3 | `library_root_list` | — | `LibraryRootDto[]` | `E_DB` | M04 |
| 4 | `library_root_add` | `{ path: string }` | `LibraryRootDto` | `E_NOT_FOUND`, `E_INVALID_ARG`, `E_IO`, `E_PERMISSION`, `E_BUSY`, `E_DB` | M04 |
| 5 | `library_root_remove` | `{ id: number, purge: boolean }` | `void` | `E_NOT_FOUND`, `E_DB` | M04 |
| 6 | `library_scan_start` | `{ rootId?: number }` | `{ started: boolean, reason?: string }` | `E_DB` | M04 |
| 7 | `document_list` | `{ query: DocumentQuery }` | `PageDto<DocumentDto>` | `E_INVALID_ARG`, `E_DB` | M04 |
| 8 | `document_get` | `{ id: number }` | `DocumentDetailDto` | `E_NOT_FOUND` | M04 |
| 9 | `document_url` | `{ id: number }` | `DocumentSourceDto` | `E_NOT_FOUND`, `E_IO`, `E_PERMISSION`, `E_BUSY`, `E_DB` | M04 |
| 10 | `document_recent` | `{ limit: number }` | `DocumentDto[]` | `E_DB` | M04 |
| 11 | `document_touch_opened` | `{ id: number }` | `void` | `E_NOT_FOUND` | M04 |
| 12 | `document_record_delete` | `{ id: number }` | `void` | `E_NOT_FOUND`, `E_DB` | M04 |
| 29 | `library_root_update` | `{ id: number, displayName: string }` | `LibraryRootDto` | `E_NOT_FOUND`, `E_INVALID_ARG`, `E_DB` | M04 |
| 30 | `library_root_replace` | `{ id: number, path: string }` | `LibraryRootDto` | `E_NOT_FOUND`, `E_INVALID_ARG`, `E_IO`, `E_PERMISSION`, `E_BUSY`, `E_DB` | M04 |
| 31 | `library_scan_now` | `{ rootId?: number }` | `ScanOutcomeDto` | `E_IO`, `E_PERMISSION`, `E_DB`, `E_CANCELED` | M04 |
| 32 | `library_pick_folder` | — | `string \| null`（null = 用户取消） | `E_UNSUPPORTED`, `E_INTERNAL` | M04 |
| 33 | `document_reading_history` | `{ currentId: number }` | `ReadingHistoryItem[]`（id、fileName、pdfTitle），按最后打开时间倒序，最多五本，排除当前、未读和已移除的文献 | `E_DB` | M04 |
| 34 | `library_directory` | `{ query: DirectoryQuery }` | `DirectoryPageDto` | `E_INVALID_ARG`, `E_DB` | M04 |
| 35 | `library_resume` | `{}` | `LibraryResumeDto` | `E_DB` | M04 |
| 13 | `index_enqueue` | `{ documentId: number, priority?: number }` | `{ jobId: number }` | `E_NOT_FOUND` | M10 |
| 14 | `index_cancel` | `{ jobId: number }` | `void` | `E_NOT_FOUND` | M10 |
| 15 | `index_status` | — | `IndexStatusDto` | `E_DB` | M10 |
| 16 | `index_pause` | `{ paused: boolean, source?: "reader" \| "manual" }` | `void` | `E_INVALID_ARG`, `E_BUSY` | M10 |
| 17 | `index_rebuild_all` | `{ rootId?: number }` | `{ started: boolean, enqueued: number }` | `E_DB` | M10 |
| 18 | `search_global` | `{ params: GlobalSearchParams }` | `GlobalSearchPageDto` | `E_INVALID_ARG`, `E_UNSUPPORTED`, `E_DB` | M11 |
| 19 | `search_global_count` | `{ params: GlobalSearchParams }` | `{ documents: number, pages: number }` | `E_INVALID_ARG` | M11 |
| 20 | `bookmark_list` | `{ documentId: number }` | `BookmarkDto[]` | `E_DB` | M12 |
| 21 | `bookmark_create` | `{ documentId, pageNo, title, note?, color? }` | `BookmarkDto` | `E_INVALID_ARG`, `E_DB` | M12 |
| 22 | `bookmark_update` | `{ id, title?, note?, color? }` | `BookmarkDto` | `E_NOT_FOUND`, `E_INVALID_ARG` | M12 |
| 23 | `bookmark_delete` | `{ id: number }` | `void` | `E_NOT_FOUND` | M12 |
| 24 | `progress_get` | `{ documentId: number }` | `ProgressDto \| null` | `E_DB` | M12 |
| 25 | `progress_save` | `{ progress: ProgressDto }` | `void` | `E_NOT_FOUND`, `E_DB` | M12 |
| 26 | `settings_get_all` | — | `SettingsMapDto` | `E_DB` | M13 |
| 27 | `settings_set` | `{ key: string, value: string }` | `void` | `E_INVALID_ARG`, `E_DB` | M13 |
| 28 | `db_integrity_check` | — | `IntegrityReportDto` | `E_DB` | M03 |

前端传递一个参数对象，无参数时传 `{}`。目录选择、磁盘扫描、全库检索和长事务在阻塞线程执行。`library_scan_start` 安排扫描并返回启动状态，无可用根时返回 `started: false`。应用中的刷新、添加和替换使用 `library_scan_now` 等待扫描结果，正文提取随后在后台执行。

现有界面调用 27 个命令。另有 8 个已注册接口供诊断、独立调用和保留兼容性使用，分别为 `app_info`、`db_integrity_check`、`library_scan_start`、`document_get`、`document_record_delete`、`index_enqueue`、`index_cancel` 和 `search_global_count`。全库检索页面直接使用 `search_global` 的总数。扫描直接写入队列。

### 3.1 v1.3 分页、续读与后台任务

- `library_directory` 的 `rootId: null, path: ""` 取非空库根。指定库根后只取当前路径的直接子目录。`total` 表示这一层的目录数，`documents` 表示当前路径及子树内的文献数，含直接放在当前路径的文件。前端按每层 50 个目录、每页 100 本书请求。`document_list` 的文件名与标题过滤将 `%`、`_` 当作普通字符。
- `library_resume` 在同一快照中核对启动时保存的文献 id，并读取上次打开的有效文献。主页另取最近 100 本。最近文献和 `sort: "recent"` 都按 SQLite 时间值排序，可同时处理带毫秒和不带毫秒的时间戳。目录与文献页在进入文献库时加载。
- 扫描将新增、修改和复活的文献与持久任务分批原子提交。每批至多 64 本。前端无需逐本调用 `index_enqueue`。`incompleteRoots` 统计本次未完整读取的根，`settling` 统计尚未稳定满两秒的文件。局部不可读时保留原记录并安排复查。所有目标均失败时返回错误。
- `index_status` 和进度事件中的 `workerOwner` 表示工作锁归属。启动或重试期间为 `starting`，本进程持锁为 `local`，其他进程持锁为 `external`。只有 `local` 提供有效的 `paused`、`manualPaused` 和 `current`。其他状态下这三项分别返回 `false`、`false` 和 `null`，文献和队列统计仍取自同一书库。
- `index_pause` 缺省来源为 `manual`。未持锁时，手动请求返回 `E_BUSY`。阅读让行只记录本窗口当前的交互，接管时仍在交互才暂停。持锁窗口的手动暂停和阅读让行均解除后才继续。WebView 重载释放旧页面的 `reader` 暂停，保留手动暂停。重建命令的 `enqueued` 为新登记任务数。
- 全库检索在一个只读快照中选取文献和页。`snapshot` 标识此次查询按分数排列的文献、代次、各书命中页数和入选页。不同分页的标识变化时，前端重读首页并提示结果变化。改变关键词、关闭面板时丢弃尚未完成的旧请求。

### 3.2 文献根和进度

- `library_root_update` 仅更改显示名，去首尾空白后要求 1–120 字。文献路径使用规范化键判重。
- `library_root_add` 重复选择同一实际目录时返回原库。添加、替换都先解析目录别名，拒绝相互包含的根和占用另一库目录的替换，返回 `E_INVALID_ARG`。检查期间库列表或路径发生变化时，写事务返回可重试的 `E_BUSY`，原记录保持不变。
- `library_root_replace` 传回原目录时保留原记录。选用另一目录时，在同一事务内清除原根的文献、正文、全文索引、任务、书签和进度，随后切换库根路径。路径与其他库冲突时拒绝更改。
- `library_root_remove` 删除库根及上述关联记录。`purge: true` 在提交删除后再执行 `VACUUM` 回收空间。回收失败时，之前提交的删除仍然有效。替换和移除均保留磁盘上的 PDF。确认提交后，当前弹窗在操作返回前暂停关闭和取消，替换与移除的 IPC 等待上限为 60 秒。
- 同根移动优先按唯一的卷号和文件编号匹配。等待写入稳定期间保留原记录。交换文件名、移到另一本文献的原路径时，书签和进度仍归各自的文献 id。无法唯一识别的硬链接不合并。
- `document_url` 按已启用的库根和未删除的文献查找当前路径。原生身份已登记且该路径被不同文件占用时返回可重试的 `E_BUSY`，等待目录核对后重试。同一文件原地改写时仍可打开。老库原生身份为空时按原路径读取，首次核对后补齐身份。
- `bookmark_list` 对未知文献返回空数组。`bookmark_update` 未传或传入 `null` 的字段沿用旧值，传入空字符串可清空原备注。
- `progress_save` 对未知或已删除文献返回 `E_NOT_FOUND`，按更新时间防止旧保存覆盖新进度。若旧机器时间偏快，阅读器仅对本书按已读时间递增。显式跳页可先显示，保存时等待此前发出的进度读取。后续读取不会改变已发起保存的时间。超前的进度时间只用于判断顺序，保留 `document_touch_opened` 登记的有效 UTC 历史，迟到的旧书保存不会挤掉刚刚打开的书。

## 4. 事件注册表

命名规范：`<域>://<事件>`。前端 `listen` 后用 `EVT` 常量引用，禁止硬编码字符串。

| 事件 | payload | 发送方 | 节流 |
|---|---|---|---|
| `app://ready` | `{ version: string }` | M01 | 一次 |
| `library://scan-progress` | `{ rootId: number \| null, phase: "walking" \| "finalizing" \| "done", scanned: number, added: number, updated: number, removed: number, error: ApiError \| null }` | M04 | 每根扫描的开始与结束 |
| `library://changed` | `{ kinds: ("added" \| "updated" \| "removed")[], documentIds: number[], rootId: number \| null }` | M04 | 每轮扫描汇总，视图按 250ms 合并刷新 |
| `index://progress` | `IndexStatusDto` | M10 | 持锁窗口 250 ms，其他窗口每 2 秒检查，仅上报变化 |
| `index://job-finished` | `{ jobId: number, documentId: number, state: "done" \| "failed" \| "canceled", error: ApiError \| null }` | M10 | 持锁窗口每任务一次 |

规则：

1. 事件参数使用结构化对象。`library://scan-progress` 的实际发送阶段为 `walking` 和 `done`，类型保留 `finalizing`。
2. 事件是**通知**而非**状态源**：前端收到事件后应重新拉取必要数据（或按 payload 做增量更新），不得仅靠事件推算全量状态。
3. 重复订阅在 `ipc.ts` 层复用正在建立或已完成的 `listen`。最后一个订阅者卸载后释放句柄。订阅失败后允许重试。
4. 扫描变化涉及 128 本以内时传送具体 id。更大批次或整根操作以空 `documentIds` 和 `rootId` 标识需要重新读取的范围。

## 5. IPC 客户端

```ts
// src/core/ipc.ts
export async function call<K extends keyof CommandMap>(
  name: K, args: CommandMap[K]["args"], opts?: { timeoutMs?: number }
): Promise<CommandMap[K]["result"]>;

export async function subscribe<E extends keyof EventMap>(
  event: E, handler: (payload: EventMap[E]) => void
): Promise<() => void>;
```

`call` 通过 `IpcError` 统一错误形状，未知错误使用 `E_INTERNAL`。默认超时为 15 秒。目录选择允许 300 秒，显式扫描允许 120 秒。客户端超时仅停止等待，已提交的后台事务仍然有效。

## 6. `pdf://` 协议契约

只接收文献 ID，由 Rust 查当前启用库中未删除的路径。每次读取都核验版本，文件操作和复制都在元数据锁之外。Windows 使用 `http://pdf.localhost/doc/{documentId}?v={mtime_ms}&rev={source_rev}`，其他桌面平台使用 `pdf://localhost/doc/{documentId}?v={mtime_ms}&rev={source_rev}`。解析器仍识别 `pdf://doc/{id}`。前端以 `document_url` 的结果为准，`sizeBytes` 对应请求时的文件长度。

- GET 和 HEAD 共用响应计划，HEAD 只返回头。OPTIONS 预检为 204。跨源响应允许 range、if-range、accept 和 content-type 请求头，并暴露 content-range、accept-ranges、content-length、content-type 与 etag。
- 完整响应返回 200。单段 Range 的闭区间响应返回 206 和真实的 Content-Range，结束位置夹在文件末尾和单次 8 MiB 上限内。非法语法为 400，起点越界为 416 并带 `bytes */{size}`。
- 禁止访问返回 403，文献记录消失或指定 rev 失效返回 404，源文件缺失返回 410，占用返回 423。已登记的原生身份与当前句柄不同，或读取期间发现版本变化时返回 409。历史 URL 可省略 rev。正常响应的 ETag 包含完整文件版本的指纹，禁止混合不同标识的分段。
- 超过 8 MiB 的文档默认启用 PDF.js 自定义分段传输，首段 256 KiB，此后以 16 KiB 为基础请求粒度。引擎负责半开到闭区间换算、拆分、ETag 与长度校验、取消与有界回退。细节见 [PDF 适配器](06-pdf-engine-design.md)。

## 7. PDF 引擎与调度器

以下源文件是可编译的接口定义，变更由类型检查、生命周期与浏览器测试共同验证。

| 契约 | 所有权与约束 |
|---|---|
| [PdfEngine 与 DocumentHandle](../src/pdf-engine/types.ts) | `openDocument({url,docId,sizeBytes?,signal?})`，文档由会话持有。getPage 接收 1 起始页码，目录和元数据异步获取。dispose 幂等 |
| PageHandle | geometry 已应用页面旋转。render 接收比例、可选设备像素比及设备像素裁切矩形。任务可取消。文本偏移为 JavaScript UTF-16 码元 |
| [ViewportState 与 WindowPage](../src/render/types.ts) | 已测窗口页包含 pageNo、top、left、width、height、geometry。scrollTop 和 scrollLeft 为相对页面容器的逻辑 CSS 坐标，单页模式必须传 currentPage |
| [RenderScheduler](../src/render/scheduler.ts) | setDocument 负责淘汰工作和缓存，会话负责销毁文档。setViewport 只接收本帧窗口。subscribe(pageNo, notify) 返回取消函数，getPageState(pageNo) 的快照只在该页变化时更新 |
| [RenderBudget](../src/render/types.ts) | 默认 `maxConcurrent = 3`，`cacheBytes = 268435456`（位图 256 MiB），`prefetchPages = 1`。小页可预取相邻一页，内存紧张时优先保障可见区域。视口自身超限时通过 metrics 报告 protectedBytes 和 overBudget |
| PageRenderState | tiles 是页面实际挂载的图块，附归一化边界、栅格比例、设备像素比与画布。等待精绘期间可包含填补缺口所需的旧块，实际栅格比例可与显示比例不同。retry(pageNo) 允许局部重试 |
| 文本 | getTextContent(pageNo, request?) 是阅读器内取文本的共用入口。request 可传 signal 取消排队或立即解除该调用者对已启动任务的订阅，以 layer 标识页槽请求。共享的 PDF.js 提取直至结束仍占用原并发名额，不影响其他订阅者。prefetchText 使用同一在途请求与缓存。空闲文本预取默认关闭，启用后并发限制在 1–4。itemStarts 为每项的 UTF-16 起始偏移 |
| [ReaderApi](../src/reader/ReaderView.tsx) | 暴露当前模式、比例、页号和页数，并支持 setMode、setScale、goToPage、getSelectionText。高亮和滚动补偿由阅读器管理 |

关闭时 [ReaderSession](../src/reader/session.ts) 调用调度器的 `setDocument(null)` 取消任务并清空图块和文本缓存，随后调用文档句柄的 `dispose()`。滚动、缩放、窗口坐标与缓存压力策略见 [渲染与性能](08-rendering-and-performance.md)。

## 8. 分页、体积与性能约定

| 约定 | 值 |
|---|---|
| 目录、文献和最近阅读 | 目录每页 50，文献每页 100，主页最近 100。三种请求在服务端的条数范围均为 1–200 |
| 搜索结果默认每文档命中页 | 3（上限 5） |
| 搜索每页文献数 | 界面每页 20，命令校验 1–50 |
| 单次 IPC 数据量 | 目标小于 1 MB。检索按文献分页，命中区间保留完整结果，极密集页面可能超过目标 |
| 禁止经 IPC 传输 | PDF 字节、canvas 图像、完整页面文本（除单页上下文片段） |

## 9. 契约校验

运行 `node scripts/check-contracts.mjs`。脚本检查 TS 与 Rust 的 DTO 和事件字段名、事件常量、错误码，以及命令在常量、CommandMap、后端注册和本文表格中的名字。它还核对本文的事件名和三项默认渲染预算。命令入参核对顶层键名，忽略 Tauri 注入的状态与应用句柄。可选值、实际序列化、并发行为和返回值语义还需类型检查、Rust 测试与桌面回归。

## 10. 后端数据边界

| 实现 | 职责 |
|---|---|
| [AppState](../src-tauri/src/state.rs) 与 [Db](../src-tauri/src/db/mod.rs) | 短锁取得共享数据库句柄。写连接串行，读取使用独立连接，空闲时保留至多 4 条。长操作使用阻塞线程。 |
| [SqlRepos](../src-tauri/src/db/repo.rs) | 实现 LibraryRootRepo、DocumentRepo、SettingsRepo、BookmarkRepo、ProgressRepo。正文与 FTS 的配对写入由 insert_index_page 等内部函数负责。 |
| [catalog](../src-tauri/src/db/catalog.rs) | 文献投影、目录聚合、文献列表、历史续读和只读快照。 |
| [扫描](../src-tauri/src/library/scan.rs) 与 [监控](../src-tauri/src/library/watch.rs) | 同一库根串行核对。磁盘遍历在写事务外，文献及任务一并提交。提交后失效缓存、通知工作线程。 |
| [索引任务](../src-tauri/src/jobs/store.rs) | 记录来源版本，领取、取消及恢复任务。候选代次完成后才能发布。 |
| [全库检索](../src-tauri/src/search/mod.rs) | 在同一只读事务内选择可见文献、命中页和对应的正文。 |
| [协议响应](../src-tauri/src/protocol/serve.rs) | 从文献 id 解析当前源，核验文件身份和版本，记录同时持有的响应字节峰值。 |

## 11. 历史修订

[v1.2 契约及原修订编号](https://github.com/PinelliaCSU/legere/blob/61a5c147f0ed29c496c5cc5bc9ddb8763965c2a9/docs/05-api-contracts.md) 保留供追溯。v1.3 增加 `library_directory` 和 `library_resume`，并扩展目录过滤、扫描状态、来源版本和大小、索引暂停来源、重建计数及检索快照。当前命令和引擎入口以本页及其引用的源码为准。
