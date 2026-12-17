# 02 · Legere v1.3 系统架构

Legere 是本地 Windows 桌面阅读器。React 19 运行于 Tauri 2 的 WebView2。PDF.js 负责阅读，Rust 负责文件访问、文献库、后台提取和 SQLite。用户的 PDF 保留在原目录。应用退出后，阅读进度、书签、历史、设置和索引留在本机。

## 从书架到可阅读页面

```mermaid
flowchart LR
  Home[书架或搜索结果] --> Session[ReaderSession]
  Session -->|文献 ID| Native[文档地址与版本]
  Native --> Engine[PDF.js 适配层]
  Engine -->|文件区间| Protocol[Rust pdf 协议]
  Session -->|目标页尺寸| Layout[稀疏几何与视口]
  Layout -->|可见矩形| Scheduler[图块调度器]
  Scheduler --> Engine
  Scheduler -->|逐页订阅| Slot[画布与文字层]
  Layout -->|交互让位| Jobs[索引线程]
  Jobs -->|小批写入| SQLite[(SQLite WAL)]
  Home -->|分页目录与检索| SQLite
  Protocol -->|核对来源| SQLite
```

1. 应用壳按需取得书目窗口、上次阅读和当前文献。书架聚焦、正在阅读、搜索请求是三种状态。按 ID 取书可以越过当前目录页。旧异步回复要先确认请求仍有效。
2. [ReaderSession](../src/reader/session.ts) 并行取得地址、进度与偏好。显式页号优先，缺少进度时从第 1 页开始。先请求目标页，测得的尺寸是未知页的初始估计。用户后续导航可以覆盖尚未结束的定位。
3. [视口](../src/reader/viewport.ts) 只输出相交页、少量缓冲页和选区等必要保留项。稀疏前缀和定位页面，物理滚动窗口保护超长文档。每帧合并连续输入，屏幕点和文档点通过同一次布局校正。缩放停手后按最新比例和设备像素比精绘。
4. [调度器](../src/render/scheduler.ts) 独占栅格任务和精绘计时器。页槽独立订阅，命中、选字和画布共用页面坐标。已取消任务的回调不能提交到新文档。关闭时移除监听、终止传输、清空调度器并销毁文档。
5. Ctrl+F 搜索当前书的 PDF.js 文本，直接映射回原文 UTF-16 区间。Ctrl+K 通过 Rust 分词并查询已发布的页索引。两条路径分别支持未索引文献和全库检索。

## 大文件读取

[协议入口](../src-tauri/src/protocol/serve.rs) 在阻塞线程解析文献 ID 与来源版本。每次请求重新确认库根、删除状态和实际文件身份。句柄和段缓存共用元数据锁，同一本书的文件定位和读取另有锁。缓存命中也要重新验证。WebView 收到带总长、ETag 和请求号的响应。

大于 8 MiB 的源使用 [RangeSource](../src/pdf-engine/range-source.ts) 与 PDFDataRangeTransport。首段取 256 KiB，后续按 16 KiB 对齐，连续区间可以合并。限制每本书并发区间数和字节，取消覆盖排队与在途读取。异常回退要能证明是同一个文件版本。详见 [PDF 引擎](06-pdf-engine-design.md)。

## 从导入到可检索

- 多根扫描和文件监控使用同一套增量规则。后端把新增、变更和复活文献的任务持久化。UI 分页不限制后台入队数量。不完整扫描保护无法确认的旧身份。时间超前五分钟以上的文件会在独立扫描间复查完整版本，避免任务一直延迟。
- [AppState](../src-tauri/src/state.rs) 的短锁仅保护数据库共享句柄。文件读取、提取、分词、SQL 和事件分发各自运行。SQLite WAL 允许多个读快照与一个写事务并行。读连接池只保留少量空闲连接。
- [索引线程](../src-tauri/src/jobs/mod.rs) 在后台按任务处理，交互时可暂缓后续批次。解码期间不占写锁。[后台 PDF 输入](../src-tauri/src/index/pdf_input.rs)仍读一份完整源文件，在处理大型图文书时释放与文字无关的图像副本，保留对象和页面关系。页树或引用有歧义时使用常规解析。每批校验任务所有权与来源，在隐藏代次写入。整书完成后一次事务切换可见指针，随后分批清理旧代次。
- [全库检索](07-search-engine-design.md) 先按可见文献分组并确定排名和分页，再读首页真正要展示的原文。排名、计数和正文需使用一致的可见性条件。调用方对过期结果做请求序号检查。

## 启动、异常和恢复

[桌面入口](../src-tauri/src/lib.rs) 管理日志、应用状态、窗口、数据库、监控和索引线程。生产启动支持便携目录与 WebView2 目录不可用时的重试。数据库失败保留界面并返回明确错误。测试启动严格限定于自建临时根，任一路径无效即停止。测试不会退到正常数据目录。

旧库升级前创建含 WAL 的校验备份。升级失败回滚，未完成任务重开时重新核对。窗口销毁请求后台退出，释放监控器与文件缓存。用户数据的恢复和引擎或 UI 的代码回退要分别处理，详见 [升级与回退](rebuild/index-rollback.md)。

## 进一步核对

- [03 模块边界](03-module-boundaries.md) · [04 数据库](04-database-design.md) · [05 IPC](05-api-contracts.md)
- [08 渲染与性能](08-rendering-and-performance.md) · [19 复验步骤](19-manual-test.md) · [交付与原始记录](rebuild/DELIVERY.md)
- [v1.2 架构文档存档](https://github.com/PinelliaCSU/legere/blob/61a5c14/docs/02-system-architecture.md)
