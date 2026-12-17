# 03 · 模块边界与职责

> v1.3 仍用 M01–M15 标识责任范围。下文给出实际的调用边界与回归入口。

## 1. 模块总表

| ID | 模块 | 层 | 一句话职责 | 关键依赖 |
|---|---|---|---|---|
| M01 | foundation | 全栈 | 工程骨架、通信通道、日志/错误、测试环境、`pdf://` 协议壳 | — |
| M02 | contracts | 全栈 | 统一 DTO / 错误码 / Command 注册表 / TS 类型与 IPC 客户端 | M01 |
| M03 | database | Rust | Schema、迁移、Repository、SQLite 连接与探针 | M02 |
| M04 | library | Rust | 库根管理、递归扫描、元数据、增量判定、文件监控 | M03 |
| M05 | pdf-engine | TS | pdfjs-dist 封装：Document 生命周期、PageProxy、TextContent、Outline | M02 |
| M06 | render-scheduler | TS | 视口计算、渲染队列、并发与取消、位图缓存与共享文本请求 | M05 |
| M07 | reader-interaction | TS/React | 阅读模式、缩放、跳页、文本选择、进度回写 | M06 |
| M08 | doc-search | TS/React | 当前文献内搜索、命中坐标映射、文本层高亮 | M06, M07 |
| M09 | text-index | Rust | 按代次提取、jieba 分词、写入 `page_text`/`page_fts` | M03 |
| M10 | job-orchestrator | Rust | 索引任务队列、优先级、限流、取消、进度事件、崩溃恢复 | M09 |
| M11 | global-search | Rust + React | 查询解析、FTS5 检索、上下文/区间计算、结果面板 | M10, M03, M09 |
| M12 | bookmarks-progress | Rust + React | 书签 CRUD、阅读进度保存与恢复 | M03 |
| M13 | theme-settings | Rust + React | 主题令牌、护眼方案、设置持久化 | M03 |
| M14 | workspace-shell | React | 整体布局、**主页空间转盘**、文献库视图、面板编排 | M04, M11, M12, M13 |
| M15 | integration-release | 全栈 | 集成测试、性能基线、打包与发布 | 全部 |

## 2. 跨模块调用与资源所有者

| 模块 | 入口 | 契约与校验 |
|---|---|---|
| M01、M02 | [桌面入口](../src-tauri/src/lib.rs)、[IPC](../src/core/ipc.ts) | 对齐 Rust 与 TS 的命令、字段与错误码。订阅注销须覆盖异步注册完成前的卸载。运行 `pnpm check-contracts` 和 IPC 测试 |
| M03 | [Db](../src-tauri/src/db/mod.rs)、[迁移](../src-tauri/src/db/migration.rs) | 读快照只服务一次操作，写锁内仅执行必要 SQL。持久层负责版本号、完整性与回退备份 |
| M04、M14 | [库命令](../src-tauri/src/commands/library.rs)、[目录](../src-tauri/src/db/catalog.rs)、[工作区](../src/workspace) | Rust 负责路径、扫描、监控与持久任务。壳按窗口取书、按 ID 导航。检查多根导入、末本、书架焦点、移库及历史 |
| M05 | [文档适配器](../src/pdf-engine/engine.ts)、[字节源](../src/pdf-engine/range-source.ts) | 唯一持有 PDF.js 文档、页面和渲染句柄的边界。文件路径由协议端核验。离线依赖、区间和错误映射在这层测试 |
| M06 | [调度器](../src/render/scheduler.ts)、[覆盖计算](../src/render/coverage.ts) | 接受可见页矩形。独占队列、LRU 和缩放停手计时器。按任务身份拒绝过期提交，测试图块并发、精绘与压力回收 |
| M07、M12 | [阅读会话](../src/reader/session.ts)、[视口](../src/reader/viewport.ts)、[页槽](../src/reader/PageSlot.tsx) | 会话负责打开与关闭。视口负责几何与交互。页槽持有 DOM。进度、选区与书签使用文档页号，不能依赖当前槽位下标 |
| M08、M11 | [文内查找](../src/reader/search)、[全库查询](../src-tauri/src/search) | 文内按字面量与 UTF-16 原文偏移定位。全库返回已发布的文献与页摘要。两者独立取消并保留键盘操作 |
| M09、M10 | [写入器](../src-tauri/src/index/writer.rs)、[任务存储](../src-tauri/src/jobs/store.rs) | 写入器控制批次大小及提交，任务服务控制生命周期。发布、取消、重试和失效按同一所有权条件仲裁 |
| M13 | [设置](../src/settings) | 用户偏好和主题令牌独立于 PDF 栅格比例。运行 `pnpm check-theme` 并实测重开 |
| M15 | [集成脚本](../scripts/rebuild)、[交付记录](rebuild/DELIVERY.md) | 分开记录算法、浏览器和桌面结果。只用新建样本和隔离数据目录 |

## 3. 修改边界时一起检查

- 改 IPC 同步 Rust DTO、TS 类型、命令注册、测试替身与 [05](05-api-contracts.md)。禁止将任意文件路径替代文献 ID 交给阅读器。
- 改索引写入同时检查可见性、计数、快照、异常退出、队列所有权与 [降级恢复](rebuild/index-rollback.md)。迁移向后追加，保留旧版样本重放入口。
- 改显示比例、坐标或视口同时检查文字层、旧图覆盖、锚点、滚动钳制、键盘操作和精绘。测量脚本要独立核对输出。
- 改打开或关闭流程同时检查切书、重复打开、释放延迟、任务取消与紧接着退出。用户手动暂停应在短暂交互结束后仍然有效。

[v1.2 模块说明存档](https://github.com/PinelliaCSU/legere/blob/61a5c14/docs/03-module-boundaries.md)
