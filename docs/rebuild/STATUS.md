# Legere 重构进度

**v1.3.0 交付记录 · 2026-12-17**　[交付与回退](DELIVERY.md) · [离线对照](performance.html) · [Windows 数据](windows-tables.md) · [干净重建](results/clean-release.json) · [打包验证](results/windows-package.json)

本页时间顺序保留失败、修复和复测。当前交付采用候选 25。下方早期候选的“待办”“进行中”和阶段性数据已由后续带时间的记录更新。离线核验请从对应 Git 源码根目录运行 `node scripts/rebuild/verify-results.mjs`。

2026-12-16 Windows x64。起点为 master，启动时 HEAD 与 origin/master 均为 v1.2 61a5c147f0ed29c496c5cc5bc9ddb8763965c2a9。原有未跟踪项仅 Legere_Rebuild/，保留在本地。旧版 git archive 存于被忽略的 .tmp/rebuild/base.tar。禁止用个人库启动或做迁移。

| 编号 | 范围 | 当前结果 | 正式实现和证据 |
|---|---|---|---|
| S0 | 对照与隔离 | 通过 | [对照程序](../../scripts/rebuild/prepare-baseline.mjs)，[隔离入口](../../src-tauri/src/isolation.rs)。两种模式旧版均在第 2 页阻塞。旧版提取闸门 0/4，写批闸门内 0/3。 |
| R1 | 目标页与恢复 | 通过 | [会话](../../src/reader/session.ts)，[进度](../../src/reader/progress.ts)。真实第 900 页可见、复制并翻到 901，显式跳转优先，快速重开不覆盖在途进度。 |
| R2 | 布局、缩放与释放 | 通过 | [几何](../../src/render/page-index.ts)，[视口](../../src/reader/viewport.ts)，[调度器](../../src/render/scheduler.ts)。19,200 次几何差分。已核对 480 帧缩放。25 图文书 [6,000 次翻页](retention.md)后抽样画布残留 0/480，WebView2 私有提交差值 +88.57 MiB。[交付版三组长测](retention-tables.md)合计 18,000 次按键，末次回收后抽样画布残留 0/1,440。 |
| R3 | 查找与高亮 | 通过 | [查找](../../src/reader/search/doc-search.ts)，[偏移压缩](../../src/reader/search/packed-hits.ts)。高频 226.8 万处全部可达。已覆盖阻塞提取的 100 次取消。[300 页和 1,300/1,500 页对照](probes.md)、密集高亮与混合语料均通过。 |
| D1 | 迁移、版本化发布、回退 | 通过 | [索引验证](index.md)，[回退 CLI](results/index-restore.json)。结构 1→3、2→3、崩溃与取消、三组副本导出通过。 |
| D2 | 后台调度、读写隔离 | 通过 | [闸门](results/index-gates-25.json)。提取中 24/24，写批中读 18/18，6 次保存待放行后完成。离线、阅读暂停与手动暂停独立。 |
| D3 | 分页、检索与增量扫描 | 通过 | [目录验证](catalog.md)。10 万页 200 本均可达，首页 60 行。204/2,004 本及 10 万本目录、重命名、断开重连、旧版嵌套根及 130 本交错扫描已测试。 |
| T1 | 分段传输 | 通过 | [候选](range-experiment.md)和[实机重放](windows.md)。256 KiB 首段、16 KiB 稀疏读取，大跨度采用 P4。交付对照 12,000 页传输 44,820,170→9,316,042 B。协议异常、图像比对及窗口关闭复测均通过。 |
| I1 | 桌面、浏览器、归档及同步 | 本地验收通过 | [实机方法](windows.md)，[浏览器](browser.md)。以本页末条和[交付报告](DELIVERY.md)为准。 |

## 交付索引与工作记录

本轮交付用 Windows 配置见 [windows.md](windows.md)。候选 17 为 f094f0e，18 为 413a64f，19 为 6bcb44b，20 为 e9686b8，21 为 f7d647f，22 为 6721a70，23 为 ca097cd，24 为 50ce7a2，25 为 a7184e2。验证脚本和测量数据另行提交。文档中 05、17、18 和 19 等均表示内部测量轮次，产品版本为 v1.3。历史对照仍可查阅，交付结论以 [DELIVERY](DELIVERY.md) 为准。

优先看末条带时间的记录。以下历史记录保留每轮构建的证据，后续结构和结果覆盖旧轮次。

- 最近通过 node scripts/rebuild/zoom-probe.mjs . --check，原始数据见 results/。对照 node scripts/rebuild/search-probe.mjs .tmp/rebuild/base . --pages=1500 --rounds=5。桌面测试 node scripts/rebuild/desktop.mjs，仅启动内含 LEGERE_TEST_ROOT 的构建。先按 scripts/rebuild/make-fixtures.py --out .tmp/rebuild/desktop-pdfs --extra --range --stress 生成样本。

- pnpm 10.26.1、Node 24.24.0、Rust 1.100、Python 3.13。受限环境无法访问 AppData，使用主机工具链和新建临时根，历史重放需要 Node 24。
- 旧版 check-theme、check-contracts、typecheck、Vitest 192 项、Vite、Windows custom-protocol 构建均通过。在独立归档正常 target 目录复跑已解决 rustdoc E0463，指定合成的 LEGERE_REAL_PDF 后 70 项全通过。旧版 300 页 search.mjs 正规范化缓存中位 2449/3/2 ms（并行编译，非受控对照）。旧副本 pnpm install --frozen-lockfile 与独立 test/build 已复跑通过。
- 本轮前端 check-contracts / check-theme / typecheck / 222 Vitest（包括 2 项碎片差分） / build 通过。当时 schema 002，使用在线备份。版本文件已改 1.3.0。cargo test --lib 117 通过，real_pdf_extraction_smoke 单独通过，正常 target 下 cargo test --doc 已通过。索引、目录和浏览器回归并行，主线负责隔离、阅读器、协议和最终集成。

- 11:36 UTC 接续。从 node scripts/rebuild/desktop.mjs --samples .tmp/rebuild/desktop-pdfs --indexing --integration 复测 wv13g 的页脚活动页、目录、书签、历史、三主题与后台恢复。--exercise 为 60 步桌面手势。v12 对照可用 prepare-baseline.mjs 重建。Chrome 首轮完整 55/55。最新版还需重跑。至此未提交、未推送。

- 11:47 UTC。自编译 Win32 WebView2 release wv13h 已跑通 --indexing --integration（含第 1199 页页脚命中、12000 页索引到发布与重开）及 --upgrade。全新测试根运行 1.2.0 → 1.3.0 → 导出合并 → 1.2.0，升级前进度与书签 900，回退后进度 901，书签 900/901，备份字节不变。记录 .tmp/rebuild/i1-h.json、up-h.json。D3 完整回放已通过；并行编译时极高频尾延迟超 200 ms，须单列。正在协调无编译时段 Chrome 和 Win32 正式 ABBA；剩协议审查、独立复查、打包、文档及 GitHub 同步。

- 11:55 UTC。Chrome 05 四档 DPI 全部 250 项通过，空闲对照进行中。DPR1 首块 479.9 → 420.9 ms，深页缩放帧 p95 58.3 → 8.6 ms。精绘延迟有代价，已据此调整等待策略，待复测。Rust 真实 release 闸门 3 轮 ABBA 已通过。新加协议请求号与实际快照测试，延后测试 ready 到工作线程建立后，分段传输按 8 个请求和合计 8 MiB 准入，显式页与进度并行。修订 README、02/03/04/06/08/19/20。下一轮先跑前端全套、Rust 全套、Windows 旧版后台对照试跑，待索引和搜索候选复测后冻结最终源码。尚未提交、未推送。

- 12:27 UTC 接续。Chrome 05 两档 ABBA 各新版 52/52，旧版各 20/52。06 新故障用例中 24 页并发取字后关闭，网络归零但文本 8 秒仍未返回。引擎改为显式登记在途请求，07 单测与真实 24/24 取消成功，首两档 140/140，剩两档与 ABBA。前端全部检查 227/227，Rust 普通 123 通过，5+1 另跑。旧版 WebView2 后台对照预跑首块 7400 ms，图块残余缺口 8.795 CSS px²，手势 60/60 空帧，保留预期失败。目前 D3 独占重测，后续顺序为重新编译、专项回归、I1 桌面 ABBA、独立审查、打包、发布前检查及同步。已修测试 ready、协议 ID、取消、日志目录清理，Clippy 8 条已分工。未提交、未推送。

- 12:38 UTC。D3 空闲 20%/100% 命中各 20 个热样本。原生 SQLite 首页中位 233.67/325.31 ms → 23.18/92.83 ms，p95 26.87/99.38 ms，全部 200 本可达。204、2004 及 10 万本已复验。125 项普通 Rust debug 与 release 通过，6 个专项已单独跑，Clippy 全目标 -D warnings 通过。12k 页专用线程 3 次 2.32–2.80 s，3×ABBA 拥塞下仅写事务恢复普通优先级使进度保存 p95 中位 33.833→10.591 ms。
- 独立审查。07 四档 278/278。追加的 12 项红测均复现，08 审查修复后含 range 30/30 通过。实际 WebView2 截图在高亮范围 58080 点的亮度 p10/p90 从 215/215 → 124/239，标题重新可见。另已修复进度读取失败保护、写入重试、虚拟高度中键平移、驱逐后位图释放、同页高亮复用、大文件整读回退。09 单页 100 次连跳，挂起 100→5，目标可选。wv13j 桌面后台单轮 0/60 空帧，缩放帧 p95 8.4 ms，停手 73.3 ms，键盘 33.6 ms。四档复跑中。
- 审查发现根路径重叠、重命名、残留 ID 复用风险。当前追加 003，做版本 1→3 与 2→3 隔离重放，旧的结构 2 数据仅为工程中途样本。下一步核验新旧源、独占浏览器与桌面 ABBA、书签清空和回退 CLI、全套检查、最终打包与同步。仍未提交、未推送。

- 12:44 UTC。当前数据库结构已为 3。结构 2 和 3 分别回退到 1 的离线工具实测通过，输入哈希未变。NTFS 在覆盖同名旧路径时可能继承创建时间，已将同根移动的一对一判断改为卷号与文件编号，缓存和发布仍校验完整版本。目录专项 36 项通过。前端已冻结到浏览器快照 10，契约、三套主题、类型检查、39 文件 240 个测试与构建通过。四会话设置读取由 3/2/2/2 降至 2/1/1/1，首会话含主题初始化，修复迟到设置覆盖用户的预取页数。09 四档 346/346。正在复验 10 四档，构建 wv13k 并复测结构 3 的书签清空与真机升级。下一步分时跑 Windows、浏览器、目录、索引、搜索和几何对照。未提交、未推送。

- 12:55 UTC。10 浏览器四档共 358 项通过。真实 WebView2 结构 3 的 i1-k、up-k 和 audit-k 均通过。首轮 Rust 全量发现 'now' 字符串阻塞日期索引，保护 002/003 及相应查询和保存、降级合并后，debug 与 release 140 通过，新增异常 FTS 导出后还需最终全套。D3 两端同特征 custom-protocol 10 万页对照见 catalog-desktop.json。20% 热中位 189.51→20.21 ms，100% 热中位 276.68→86.78 ms。
- 12:55 UTC。wv13m 64 KiB 与 wv13n 16 KiB 的 16 次真实开书见 .tmp/rebuild/chunk-64-16.json。12k 页由 33,416,906 B 降至 8,988,362 B，但目录集中样本由 7 次增至 20 次。在 wv13o 试验 256 KiB 首段与 16 KiB 后续段。文字闸门 100 页实测 100 项挂起降至 6 项，末页可选。226.8 万处命中正在压缩偏移实测，保留全部范围。前端 244/244 通过。下一步依次跑分段、索引五专项与争用、浏览器查找与默认 ABBA、桌面整套、检索与缩放脚本，再做终审、打包和 GitHub 同步。尚未提交、未推送。

- 13:05 UTC。32 次 m→o ABBA 已定首段 256 KiB、后续 16 KiB（12k 页 9,201,354 B），原始数据在 results/chunk-64-hybrid.json。35 MB 连续图精绘慢 24.6 ms。141 项 Rust debug、release 以及 5 项专项均过，Clippy 通过。12 项升级及三组 CLI 含受损 FTS 回退通过。争用 3×ABBA 中保存 p95 中位 35.680→9.902 ms。最后两根 2004 项目录专项第一次在受限环境找不到 Python，已在主机用相同程序和隔离数据复验通过。
- 高频 11→12 四次 12k 页 Ctrl+F 检出全部 2,268,000 处并可导航，GC 后结果堆 156.04→65.04 MiB，完整检索慢 2.7%。文字队列和偏移压缩已启用。目录弹窗、焦点和暂停时错误提示 6 项均见红再转绿。13 前端检查 247/247，正在跑四档。wv13o 对 WebView 刷新丢失自动恢复的新增回归失败，wv13p 在导航开始时只清阅读暂停，待复验。两种安装包已演练反解，Tauri 安装类型标记 MSI/NSS 之外字节相同。准备定版构建、桌面与浏览器 ABBA、专项脚本、交付归档和同步。尚未提交或推送。

- 13:15 UTC。13 浏览器四档 386/386，wv13p 的刷新暂停、I1、双根 204/2004 本、海报、35 MP 压缩与原图、升级回退通过。后台 ABBA 已跑完 8 次，第 900 页首块 A 8455–9766 ms、B 261–316 ms。6 组 Windows 仍在采集，保留这份完整结果作复验。独立交叉审查已发现文件改名先于监控、目录短暂断开重试、跨会话尚未落库的进度、读取失败后无效翻页、输入法确认和鼠标交互让位等缺口。先做可重复故障测试，修复后再跑最终构建对照。后续为 Windows 快速翻页与连续滚动、浏览器两档 ABBA、原 300 页和大样本查找、缩放几何、离线结果复核、打包测试、文档收尾与同步。未提交或推送。

- 13:22 UTC。首轮 48 次 release 已存 results/windows-initial.json，候选 24/24。深页首块中位，空闲 546.85→302.40 ms，索引中 9307.35→294.80 ms，老版 20 次未达精绘。未压缩 35 MP 由 765.75→903.75 ms 精绘。补充 turns-pilot 的两版 100 次逐帧单页翻页都来不及显示中间页。新增转页预测 3 红后 19/19、超过 4 个 8 MiB 窗口的连续段限额并发 3 红 2 绿后 24/24，拟独占对照 wv13q、wv13r。
- 进度、IME 和鼠标让位 13 的 9 项回归 8 红，14 全绿。含新增项的 14 四档 422/422，Vitest 253/253。文件移动/交换抢先于监控、临时断开已复现并修复，Rust release 147/147 另 5+1 专项待新版本。补查协议读取时是否越过尚未核对的原生文件身份。尚未推送。

- 13:34 UTC。快照 15 通过新增相邻页预测和 P2，16 改为 P4 并在单页连续步进间隔小于 20 ms 时启用同页临时预览。14/15/16 真 PDF 正反 120 次空帧分别为 120/120/8，最终精绘约 25 ms。16 契约、主题、类型和 263/263 通过。读取时校验身份的 3 项红测及缓存淘汰分支均复现后修复，Rust release 153/153，严格 Clippy 通过。
- wv13q/r/s/t 为 14 串行、15 P2、15b P4、16 P4+快速预览。长按节奏首轮空帧中位 303→4/400。已保留 results/turn-range-initial.json。35MP 连续图两次不同迭代在高系统负荷关闭阶段未正常退出，主流程成功仍判失败。补充诊断后要重跑 S8→P2、P2→P4 和定版。当前 P2→P4 成功，精绘中位 839.05→809.40 ms，峰值额度均 8 MiB。16 Windows 快速预览能显示 89–93/100 页，但峰值缓存约 160 MiB，准备翻过即回收的红绿验证。随后完成桌面、浏览器、Rust 专项、原始查找与调度对照、收尾文档、打包和同步。未提交推送。

- 13:43 UTC。根源码 17（src 117 文件汇总 SHA-256 3909b6317e18442921387afcf00f85e0a3cc8bf17c94b229ea2707af1ee22160）与浏览器冻结副本一致。前端 264/264、类型、契约、主题、Vite 和严格 Clippy 通过。Rust debug、release 各 153 通过，5 项专项另跑，12 项迁移和三组回退 CLI 均过。新 wv13u 与正式版 legere.exe 为 a283d98010b428f63b8040a06cfa0ae65c2e3d298ea90d074ac5ba5e1039d9ff，工具 837bd1a9b0ee98bc8753b78bcfa3057007dc4595116702a82fe72cd110d1bba6。
- 17 浏览器常规 422 项通过，临时画布在远跳后 38,366,208 B→0。Windows 10 组功能回归、204/2004 本和升级回退均通过，已更新 results/windows-*.json。关闭故障在 diagnostics 第 12 次复现，仍响应却未发出 close_requested。已确认进程默认句柄有时指向辅助窗口，改为核对唯一的 Legere 窗口后发送 WM_CLOSE，保持 4 秒限时，重放 12/12 正常。证据见 results/windows-shutdown.json。下一步为独占大图/预览回收和全量 Windows 计时、浏览器 ABBA、Node 与 Rust 最终对照、verify-results、打包载荷实测及同步。尚未提交推送。

- 13:49 UTC。快照 17 四档浏览器通过 486 项，扫描页 27,780,096 像素无差异。Windows S8/P2 重放 8/8，预览退役两轮 ABBA 8/8，缓存峰值中位 161.51→18.24 MiB，极限连翻暂时空白 9.5→11/100。正式开书第 13 次旧版后台索引首块 10,792.2 ms，过 12 s 仍不满足精绘，已存 results/windows-interrupted.json 和 windows-timeout.json。先完成 24 次翻页与滚动，再将上述超时固定为失败并收集后续操作，重跑完整 48 次开书。之后串行浏览器、Node、SQLite、交付包。

- 13:55 UTC。24 次 Windows 翻页、长按、滚动已全部完成，旧版 12 次末页未精确覆盖，新版 12/12。逐帧翻页 358/400 帧有当前页画布，连续滚动无空白，最高 6 页槽、布局 p95 最高 1.2 ms。完整开书第二次运行期间系统另有 Python 高负载，繁忙度 70.6%–100%。已存 8 份记录和第 9 次基线后台索引超时（无首块），见 windows-contended*.json。追加 --soak 同一 WebView 循环 12 次 × 100 页压力测试和干净归档重建检查。

- 14:05 UTC。Windows 又一次突发满载，已存 windows-burst*.json。开书探针将 12 秒以后的结果单列，超时固定判失败，另有 6 个诊断回归用例通过。正在串行跑 windows-u4（先索引后空闲），前八次后台索引首块中位 8850.75→312.05 ms，新版 4 次无空帧。12 及 60 轮长测全部通过，60 轮工作集自然休息 668.55 MiB，诊断 GC 后 474.92，480 个抽查画布无存活。仍需定位残留、Windows UIA、浏览器预览候选 A/B/C、最终 ABBA、Node/SQL、打包载荷与干净源码回归、同步。应用暂存 136 个文件，未提交。

- 14:10 UTC。windows-u4 首次完整重跑通过，results/windows-final.json 48 次，旧版 20 次初始精绘失败，17 版全过。空闲首块 553.95→272.35 ms，索引 8850.75→312.05，12k 页 816.70→537.10，未压缩扫描页精绘 769.90→785.95 ms。已写 Windows 开书表和长测表。原生 UIA 和每 10 轮的私有内存诊断入口、安装包 6 组自动化就绪，尚未执行。verify-results 已通过桌面、长测与矩阵项，停在待生成的 search-300.json。浏览器代理正比较 17 和两种不改图块预算的翻页预测。仍需正式浏览器 ABBA、Node、SQL、独立审查与回归、打包、干净提交归档复跑和推送。

- 14:17 UTC。原 300 页 ABBA、1300/1500 页各 5 轮、6 组调度对照和覆盖碎片探针均已通过。1500 页未命中二次读取 1500→132，1300 页 0→0。原版 300 页脚本在工作目录运行时观察到超过 7 万进程句柄，已保存 search-300-initial.json，增加独立 Vite 监听范围检查。浏览器 A/B/C 对照已完成，提前获得第 4 页几何的 B 在 CPU 3 倍降速下少 27/480 帧空白，常速相同。
- 23:49 UTC（北京时间 12 月 17 日 07:49）接续。暂存的 136 项应用与测试、未暂存文档、脚本及所有对照记录均保留，master 仍为 61a5c14，未推送。DE 临时实验原有 10/24 份单进程输出，已让独立代理用新输出复跑，另两名代理只读复审。待实测 Vite、UIA、接缝、内存、SQL 和翻页候选定夺，再复验浏览器和 Windows、打包、干净归档验证、提交同步。

- 23:54 UTC。候选 17 已保存为本地提交 f094f0ef190482f77973cf6935f91f5d4b14e57b，树 e3638557b62e91f09684a3e9b45eca310f191eb6。远端 master 仍为 61a5c14，无 v1.3 标签。独立复审在 6 项文件身份回归中复现 5 项失败，另在目录分页返回时发现状态丢失，两处在修复。17 的 Windows UIA 读到唯一页、标题和两个可聚焦按钮；旧版 35MP 图块交点已复现像素失真。浏览器两组预览试验各 96 项，旧中断组保留 10 份独立记录。B 提早测量、D 短暂延后略过页文字，两者需在真实 WebView2 验证，E 常速停手更慢暂不采用。继续执行 Vite、内存、正式对照和归档。

- 2026-12-17 00:00 UTC。文件身份修复 575b1ef（新增 7，debug 定向 46/46）及目录分页修复 aa4aadb（17 版 3 红，另补 1 项折叠竞态，四档各 16/16）已本地提交。保留原完整 ABBA 为 results/windows-17.json 与 windows-turns-17.json。接缝首轮受浮动栏遮挡，保留 initial 后在同一纸面位置复核未遮挡的 102,400 个像素，压缩及原始图 23,462→0 差异。扩充 verify-results 后已检查到待生成的 catalog-u.json。
- 17 归档分别构建 B、D 和 BD，正在做实际 Windows 翻页两轮 ABBA 每组 32 进程，输出 .tmp/rebuild/turns-lab-*.json。B 第一组常速逐帧的空白 13→4/100，三倍 CPU 限速 98.5→99.5，停手后均完成精绘。需再排查限速时的测量拥堵。候选确定后复跑 18 Chrome 正式矩阵和 Windows，待办仍有 Vite、内存、Rust/SQL、安装包和独立干净构建，尚未推送。

- 00:14 UTC。17→B/D/BD 各实机 32 次已归档，见 [Windows 翻页试验](turns.md)。常速逐帧 B 空白 66/400→17/400，D 的改善有限，三倍 CPU 限速下仍接近全空白。另测 17 同样 100 步在小文件 19、分散 99、集中 100 帧空白。首轮测量只读到几何与图块，区间层早于输入绑定 fetch，已改探针准备单独复查。新增尺寸预测 F、FD 和延迟模块 L 在 .tmp/rebuild/turns-b8RrV4 编译，G 是顺序读取试验，尚未采用任何改动。
- 追加 R3 独立复审，单次保留超过 4 万个高亮 DOM 和软连字符重复前缀的热点均已复现。超密集页面改用分块 SVG，当前命中保留原 CSS 覆盖和定位，4 档各 4/4，40,000 节点降到 627。查找 47,350 组差分及 3,000 页随机多语言计费相同，12,000 页 36,000 命中，二次摘要读取 12,000→60。全前端 287/287、主题、契约与 tsc 通过，尚待独占对照和搜索、浏览器、Windows 全量复验。迄今 master 为本地 aa4aadb，未推送。

## 12 月 17 日交付复核

- 00:25 UTC。查找与密集页面修复已保存为本地 fb04b10。17、F、FD、G、BG、FG 在两种 1,200 页布局上的 24 份顺序翻页记录见 .tmp/rebuild/diag-turn-{A2,F,FD,G,BG,FG}-*.json。G 把请求次数从 55/58 压至 9/8，单进程三倍限速仍有 98/100、100/100 帧空白，另做 B 对 BG 两轮 ABBA 检查常规长按收益。L 的首页延迟加载两轮 ABBA（.tmp/rebuild/shelf-l.json）初始 JS 824,523→359,392 B，堆中位 5,594,524→4,265,874 B，转盘可见中位 170.5→161.35 ms。准备合入 B、L，G 待对照后决定。
- 独立二次审查。快照 17 的 navigation,range,prediction 专项新增断言产生 33 通过、4 失败（.tmp/rebuild/review-pre.json）。未测几何首次跳向第 3 页向下偏 54 px、901 向右偏 226 px。另有一次性文字层错误、来源变化后点击重试、预测第 4 页。页面定位和文字层修复中，另加输入法与焦点。后端补合成库硬链接保护和旧机器时钟超前时的保存。待统一绿测。未推送。

- 00:39 UTC。B 对 BG 的 32 进程已完成，三倍限速长按空白 513/1600→185/1600，常速长按不变，多读 48 KiB。采用 B、G（单个 128 KiB 方向窗口）和 L。H 放宽到 45 ms 会让常速长按停手精绘从 9.3 ms 增至 33.55 ms，不采用。见 [翻页](turns.md)和[实机](windows.md)。J 也排除，最后一项 K 在试验。混排落点、一次性取字、输入法焦点、无效来源重开、快速翻页预览回归均有红绿结果，见 [38 项](results/browser-revision-green.json)。最近前端 300/300、契约 35/29/12、主题、tsc、多人窗口 app 11/11、后台 28、定向隔离/升级 4 项通过，新增回退历史校准后正在全量复验。
- 重新从 61a5c14 只更换隔离入口构建 .tmp/rebuild/v12h.exe，SHA-256 c2689ad3eb70512879328ae871ef7ae6d03717636724fb6811392f9b9a3f7816，供定版所有桌面对照和升级。旧版路径与用户目录脱敏前的构建仅作本地对照。新增 .tmp/rebuild/volume-v/extra/plates-1200.pdf 为 551,608,801 B 灰度图文书，之前 10 个样本哈希相同。当前源码运行 release-env.ps1、pnpm build、cargo build 两个程序，日志 .tmp/rebuild/build-bg.log。原先的未映射程序含本机编译路径，严禁发布。8 项包装负测通过。待完成 Rust 全量、测量、安装包、归档与远端同步，尚未推送。

- 00:48 UTC。当前 v1.3.0 生产源码冻结在 413a64f（下称 18）。隔离基线沿用 v12h。最终脱敏 Windows x64 legere.exe SHA-256 b99c604ec8f5e4991a363a8a85c161439010e2c364bc354344691f6b892c7b79，restore_v12.exe 1d1c861c62ecebbfa084af11a39a3f8cd4132920ca603f4aee67d09fc2a70c01。前端 300 项、Rust debug 168 项、全目标 clippy 拒绝警告、release 168 项与 5 项规模专项、15 项迁移和 3 组独立导出通过，见 [release 统计](results/release-rust.json)、[回退](results/index-restore.json)。[后备窗口](results/windows-standby.json)在外部持有租约时拒绝假暂停，释放后 1,974 ms 接管。K 不采用。四档浏览器正在准备独占复跑。接下来 Windows 48+24+8 进程对照、专项、长测、包验收、干净归档及同步，未推送。

- 00:59 UTC。前次会话中断的浏览器输出只有元数据，已改用新目录 .tmp/rebuild/browser-18-head413b 及同一份 413a64f 源码，指纹 46c10a1377ff6a2c142cb3394774d75a60e06469494d721ec6da900d89ebdbd7。四档常规 446/446 通过，扫描、翻页与 ABBA 在跑。[索引](index.md)、[目录](catalog.md)、[请求明细](turns.md)补上最终数据及未采纳实验。git ls-remote 确认 master 仍为 61a5c14，尚无 v1.3 标签。后续按末条批次依次执行，审批后使用 Node 24.24.0，四档 Chrome 驱动沿用 Node 22.22.0。

- 01:06 UTC。已存本地 b836faa 和 9df246f，包含 Windows 驱动、打包及干净归档脚本。四档 514/514 及 27,780,096 像素比对通过，Chrome DPR1 ABBA 旧侧 20/52、新侧 52/52，繁忙度 54.1%–94.1%，DPR1.5 收尾中。电脑还有其他非项目计算，不中断其他程序，先运行 300 页逐条比对和 526 MiB 灰阶图鉴别，忙时与较空闲时分开记录。早期桌面功能、查找与缩放证据另存 results/*-prior.json，定版批次会更新同名无后缀记录。前端和 Rust 生产文件仍与 413a64f 相同。

- 01:13 UTC。浏览器脚本已提交 23e377e。四档 Chrome 514 项全过。DPR 1 和 1.5 两轮 ABBA 旧版 40/104，新版 104/104，48.2%–99.4% 忙率另列，计划再作低负载对照。[跨版本文内查找](results/search-equivalence.json)在 300 页原样本三种起点逐条核对全文区间、摘要和 20,814 步游标。[526 MiB 图文书](results/windows-plate.json)页面 900 的 16 阶 4096 个像素逐一相符。
- 01:08 UTC 的首次 I1 在调用手动暂停时返回对象错误，未进入计时。原驱动假定数据库就绪等于工作者就绪。手动暂停在 starting 阶段按契约拒绝，修改驱动检查 local 后才发命令，显式保留 IPC 错误码。未改产品与阈值。Windows 18 串行批次 01:09:42 UTC 开始，.tmp/rebuild/windows-v.json 前 16 个进程完整，后台首块 8351.30→297.25 ms，空闲 532.35→282.70 ms，新版缩放 480 帧无缺口，最大漂移 0.421 px。随后为 windows-turns-v 和 windows-volume-v。后续补全桌面 I1，两个 60 轮内存实验、Vite、SQL 与查找等实验、独立审查、打包、干净归档和远端推送。

- 01:20 UTC。Windows 18 第一批 [48 个进程](results/windows-final.json) 已完成，新版 24/24 通过。12,000 页首块 871.05→549.60 ms，最高页槽 3,620→5。35 MP 未压缩图初次精绘 703.65→830.20 ms，主程序峰值工作集 233.19→70.34 MiB。独立复核认为同页边缘任务可能在最后一块已完成但尚未提交的窗口重复降采样，准备归档构建单变量实验，保持合帧通知、相同像素、3 路并发、256 MiB 位图缓存及 8 MiB 在途请求上限。翻页和 526 MiB ABBA 紧随开书批次，先复验 SQL，实验通过再决定是否重新构建。

- 01:22 UTC。候选 18 的 [80 个进程](windows-tables-18.md) 全部结束，B 40/40 通过。526 MiB 书首块 4,580.85→246.25 ms，开书传输 551,608,801→2,646,497 B，主程序峰值工作集 4,207.92→37.50 MiB。每帧一次键输入，视口无图 400/400→18/400；四帧一次为 400/1,600→16/1,600，空白仍未消除。旧版 36 项可见区覆盖失败原样保留。目录检索 release ABBA 在跑。新增候选 M 只顺延订阅页通知前的同页边缘预绘，准备和同构建环境 413a64f 对照。

- 01:26 UTC。SQL 已完成，[常见词/极频词](catalog-u-18.json) 首页中位分别为 178.240→20.207、274.069→89.848 ms，均能到 200 本。候选 18 的 80 进程结果保留为 [18 版表](windows-tables-18.md)与 results/*-18.json。所有量表继续按原规则。
- [M 独立 Windows 实验](results/windows-scan-am.json)两轮 ABBA 全过。首块至精绘旧顺序 168.7、151.3、156.9、159.3 ms，M 为 2.7、4.2、7.4、1.8 ms。九块全部绘制，预算、分辨率、传输、裁剪不变。三个新单测修复前均显示帧前错误启动 9 块，合入 [M](../../scripts/rebuild/browser/trials/M.patch) 后调度器 22/22。以合入版（候选 19）重建发行程序，完整重做 Windows、浏览器及长测。旧程序已安排保留为 .tmp/rebuild/legere-18.exe，当前批次日志 .tmp/rebuild/*-w.log。未推送。

- 01:32 UTC。生产源码现为 6bcb44b2f054dc9319b980e086080d941c5aa808。候选 19 脱敏程序 SHA-256 1794f0cd81d1f7281c9b555d791b74753d28432cefd97617f12f054491936c61，导出工具 f8a599f186567cee0a077600f30446a7290c361c38db2fbdb177e9608c6b4691。前端 303、契约、主题、类型和构建均通过。定版[常规 168 及专项 5](results/release-rust.json)、[迁移 15 和导出 3 组](results/index-restore.json)通过。候选 18 已用相同源码补测低负载 DPR 1，旧 20/52，新 52/52。DPR 1.5 在运行。候选 19 归档 .tmp/rebuild/front-6bcb44b。
- 复审发现原滚动统计仅涉及布局和事件派发，不能当作整帧脚本时间。新增 --frame-trace 诊断，独立于原组记录主线程可归因的 JS 回调与微任务区间并集，待实测。接下来 19 的 Windows 80 及独立 scrollTrace、Chrome 514 项与两轮 ABBA、Windows 功能和长测、查找、打包、干净构建与最终审查、推送。

- 01:43 UTC。候选 18 的[两档重复](browser-quiet.md)完成，输入相同，主机繁忙 15.7%–51.6%，B 104/104，A 40/104。首次 19 的滚动跟踪 240 帧，scriptMs p95 2.335 ms，最大 4.107 ms。19 的[Windows 48 个进程](results/windows-final-19.json)完毕，B 24/24。索引中首块 8,974.6→305.1 ms，12,000 页首块 820.75→505.70 ms，35 MP 首块 650.9→652.95 ms、精绘 709.1→659.2 ms，主程序峰值工作集 195.18→67.10 MiB。M 修复已在正式程序复现，后续真实 WebView2 逐像素复核。windows-turns-w、windows-volume-w、windows-trace-w 依次运行。已写离线交互报告生成脚本与 5 种宽度的自动复核，等长测完成再生成。准备增加 400% 恢复真实 11,750 页、末页、返回及选字专项。

- 01:48 UTC。候选 19 翻页 24 进程 B 12/12，快速按键无图 24/400、按住 16/1,600、滚动 0/960，滚动主机繁忙度 50.8%–99.7%。复审不以 19 作为交付终点。发现两条需要回归的路径。① 原文件移入暂不可读的子目录，另一身份的文件占用旧路径，不完整扫描可能将旧记录交给替换文件。已留 6bcb44b 加新测试的独立副本 .tmp/rebuild/before-20 和 before-20-red.patch，等待运行。② 连续模式跳页后，以其他可见页为锚点放大到原页不可见时，页码可能仍锁在原页，影响下次恢复。Chrome 红测使用 .tmp/rebuild/front-6bcb44b。修复后将完整验收候选 20，19 的原始数据仍保留。Git 远端当前 master 和 v1.2 均为 61a5c14，无 v1.3，尚未推送。

- 01:56 UTC。阅读器跳页锁定在 [原版第 900 页](results/anchor-red.json) 复现，提交 d79f86a 改为锚定缩放后若原页已离开视口则释放跳页目标，[修复后页号与保存进度均在 902](results/anchor-green.json)。已启动 Chrome 全矩阵 .tmp/rebuild/browser-20-version20。候选 19 在 Windows 400% 从第 11,750 页恢复、跳末页再返回等七个落点全部选字成功，见本机 .tmp/rebuild/deep-w.json，交付构建还要重测。
- 目录替换误继承已在 .tmp/rebuild/scan-red-20.log 复现，修复后 scan-green-20.log 37 项通过。继续发现明日时间戳反复推迟导入和索引重新排队，.tmp/rebuild/before-clock 仅加入两项新测试复现，clock-red-20.log 退出 101。等待审核受限观察窗口及整套回归后重建 20。尚未推送。

- 02:03 UTC。Chrome 20 主测共 514 项通过。四档 DPR 合计 27,780,096 像素无差异，快速正反向输入 56/480 次无图，所有稳定落点正确。DPR 1 两轮 ABBA，A 20/52，B 52/52。DPR 1.5 进行中，完成后才开始编译，以免干扰计时。浏览器归档由 `node scripts/rebuild/browser/matrix.mjs --revision 20 --run version20 --step summary --subject .tmp/rebuild/front-20 --samples .tmp/rebuild/desktop-pdfs --large .tmp/rebuild/desktop-large` 复核。
- 本轮复查又发现首次复查时钟偏差跨过五分钟阈值、同时连续两次换成大小和时间相同的新文件时，旧任务不应放行新对象。修正前版本在 .tmp/rebuild/before-boundary 下，准备复现反例。最终改动限于扫描、索引、Db 及两组测试，含 9 项新增覆盖。发行验证新增每个桌面进程与实际程序哈希绑定、两种安装包内容复验及干净源码回放的校验。原始临时目录和安装包均不进 Git。

- 02:09 UTC。[Chrome 20 两档原始数据与汇总](browser-final-20.md)完成。16 个独立进程中 A 40/104、B 104/104。四档 514/514。慢速大页停手精绘的退化已列在[详细报告](browser.md)中。目录时间边界在旧源码实际得到 (updated,settling)=(1,0)，修正后 9/9 通过。首次全仓 fmt 查出 7 个文件仍有格式偏差，已统一格式化，正在跑完整 debug、clippy。新增 index_volume 独立进程测试，准备对 526 MiB 等四份样本比较后台解析内存和正文，当前提取器仍保留所有图像对象。

- 02:17 UTC。已提交 e6a36ce（全库 rustfmt 余项）、da13d4a（身份保护与时钟校正）、247d0de（提取器对照）、e9686b81a0a3eb01af80fde084b4d3ef45cb6377（图像流内存和字体解压）。[第 1 轮](results/index-volume.json)、[第 2 轮](results/index-volume-repeat.json)、[第 3 轮](results/index-volume-third.json)为四个 PDF 各三组双 ABBA，96 个独立 release 测试进程，指纹完全一致。526 MiB 样本峰值中位 1,065.46→540.08 MiB，首次逐页回调 539.45→14.04 MiB。12,000 页耗时差异方向不稳定，三轮都留存。
- 完整 fmt、182 项 Rust debug、全目标 clippy、303 项前端以及主题、契约、类型和生产资源构建已通过。候选 20 正从 e9686b8 构建（.tmp/rebuild/*-x.log）。索引器独立测试会联动生成主程序，临时的 19 主程序已被后续编译覆盖，保留 6bcb44b 源码及 19 的原始证据；20 另存独立副本。待完成 182+5 release、回退、Windows 原 80 进程 + 8 组滚动跟踪 + 8 组图文书与索引并发、功能和 180 轮长测、查找和 SQL、打包与干净源码验证。未推送。

- 02:24 UTC。已从 e9686b8 完成 [Windows release 182+5](results/release-rust-20.json)、15 组迁移用例及 [3 组隔离回退](results/index-restore-20.json)。候选 20 主程序 SHA256 `02e6e43d2d415f94df8f638b01be426fc90007fff387fffa8eb27044a0b41842`，单独保留 .tmp/rebuild/legere-20.exe。12,000 页后台索引中前台 95 轮，进度读取、检索、保存 p95 分别 0.231、0.685、17.250 ms，最长写锁等待 28.317 ms。
- [旧程序第一次观测](results/windows-stalled.json)在 17,124 ms 后索引完成，12 s 开书上限和额外 90 s 诊断均未等到画面，没有 PDF 请求，进程可响应，首次尝试中止。与旧版 jobs/mod.rs:177 整书持锁、core/ipc.ts:11 默认 15 s、AppShell.tsx:237 续读失败留在主页的机制吻合，未捕获到具体 IPC 的异常。02:23:36 UTC 开始新一轮完整 ABBAABBA，阈值、程序和样本不变，首份 A 8,390.5 ms 出图且覆盖断言失败。当前 .tmp/rebuild/windows-x.log，接下来 turns、volume、trace、volume-index。

- 02:30 UTC。候选 20 的 .tmp/rebuild/windows-x.json 已完成 48 个进程。B 24/24，连续缩放无图 0/480、缺口 0/480，索引中首块 8,309.70→311.75 ms，12,000 页 865.70→553.50 ms，35 MP 原图精绘 714.35→636.55 ms。其余四组 .tmp/rebuild/windows-{turns,volume,trace,volume-index}-x 按原计划独立运行。
- 并行独立复审确认需要再测一版。短小目标页相邻页高迟到、图形状态切换后的字体恢复、带参数或多层过滤器的截断正文均有新反例。保留 e9686b8 与新增测试的 .tmp/rebuild/before-21、.tmp/rebuild/front-20 及待测 .tmp/rebuild/front-21。正式路径和测试已修改，尚未跑编译与完整回归。摘要两端截到非 BMP 汉字或表情时，旧版两次 isWellFormed() 均 false，修复后均 true，区间仍为 [19,20)。另改旧诊断命令为只读、补充回退目录说明、明确干净源码的离线标志。候选 20 数据将带 -20 后缀归档。待验证 21 后再以其正式程序从头重跑，时间和规模不变。尚未打包或同步。

- 02:39 UTC。[候选 20 的 96 个进程](windows-tables-20.md)完成。B 48/48，额外并发图文书 11,545.45→258.70 ms，B 缩放 240 帧零缺口。每帧键入、每四帧键入和滚动无图分别为 19/400、16/1,600、0/960。跟踪滚动脚本 p95 2.196–2.746 ms。早先超时另计。证据均带 -20 后缀。
- 21 的浏览器反例已在 20 的 DPR 1 和 1.25 上复现，每档 3 个失败，保存进度 900→901、1,200→1,199、900→901。正在做四档新旧 .tmp/rebuild/late-{red,green}-*.json，再跑 extract-red-y、extract-green-y、debug-y、clippy-y、index-engine-21、browser-21-version21。已修复旧提取器对照脚本只适配早期 API 的问题，旧回调用 f094f0e 固定，新侧直接复制正式源码。diagnose.cmd --no-pause 在含空格及 & 的假目录上只读执行通过。

- 02:47 UTC。独立复审第一轮修复完成。源码提交 a0b8924 含提取器和对照工具。[4 个新增用例](results/extract-regressions.json)在 e9686b8 加等价测试后全部失败，修复后 9/9，完整 debug 186/186，全目标 clippy 及 fmt 通过。[27 份文献](results/index-engine-21.json)的 SHA-256、文字、分词、元数据及错误码与上次全部匹配。扫描和索引未接触用户库。
- 四档 [迟到几何](results/late-geometry.json)旧 16/28，新 28/28。21 的 Chrome 矩阵原 514 项均通过，像素 27,780,096 个，差异为零。120 步往返时各档无图 10、12、10、10，共 42/480，无错页和页号滞后。正在独占运行两档 ABBA，目录 .tmp/rebuild/browser-21-version21，源 .tmp/rebuild/front-21。随后测试 --test index_volume，正式构建 .tmp/rebuild/*-y，重放迁移、完整 Windows 96 进程及桌面流程、三组 60 轮长测、查找、SQL 和打包。须先提交契约 docs/05 及全部驱动再做 git archive 干净源重建。未同步。

- 02:57 UTC。产品源码冻结于 f7d647f，阅读器修复另见 bf3a074。候选 21 [Chrome 矩阵](browser-final-21.md)两档各 ABBAABBA，旧版共 40/104，修复版 104/104。已归档 514 项和 16 个进程的结果。4 项资源和主线程测试、开书时限自测、8 项包检查、前端 305/305、类型、主题和契约通过。32 个隔离进程完成 .tmp/rebuild/index-volume-21.json。Windows release 已编译，正在验证 release 单测、专项、回退 CLI 和内嵌资源，随后执行 96 进程对照、13 项桌面流程及三组长测。

- 03:02 UTC。候选 21 正式构建主程序 SHA-256 为 `eb82f7745014c4b4082ac4fb8c454d6eea9754352378fcc56d35833d9e8266e5`，另存 .tmp/rebuild/legere-21.exe。回退工具为 `165875f9b15134e8d333121bea1bc8996f21eb8d3f773f5171c31850e262e83c`。常规 release 186/186、专项 5/5、升级 15/15、[回退](results/index-restore-21.json) 3/3 通过。[Windows](windows.md)首次验证 208 个内嵌资源，入口、长度和散列与本轮 dist 一致。[提取器复测](results/index-volume-21.json) 526 MiB 图文书工作集峰值 1,065.46→540.11 MiB。
- 正在运行独占 Windows 五组对照 .tmp/rebuild/windows{,-turns,-volume,-trace,-volume-index}-y.json。前两项后台索引和暂停时首块中位数分别 8,390.90→305.25 ms、537.75→286.30 ms。两个场景 480 帧缺口 480→0。首轮启动 02:58 UTC。随后按进度复测桌面、长测、查找、SQL 和 3 轮 ABBA 索引闸门（另存 index-gates-21）。升级与打包前须核对本条 SHA-256。

- 03:04 UTC。第 33 个进程 v1.2 的 12,000 页场景实测窗口为 960 × 1,036，与前 32 个进程 1,280 × 860 不符，严格环境检查中止。保留[中断记录](results/windows-resized.json)及本地 .tmp/rebuild/windows-resized-y.{log,json}、windows-vuTKcg/32.json。从第 1 个进程重做 48 次开书对照，不混入前述数据。主程序、DPR、样本、两轮 ABBA 和失败判定不变。

- 03:10 UTC。完整复跑 .tmp/rebuild/windows-y.json 共 48 个进程，窗口 1,280 × 860，DPR 1.5，旧版 4/24，新版 24/24。索引中第 900 页首块中位数 8,923.10→295.10 ms、暂停时 552.95→287.80 ms，480 帧无图 480→0，最大漂移 0.421 CSS px。12,000 页 870.00→519.90 ms，35 MP 单图精绘 762.25→645.85 ms，WebView2 工作集峰值中位 1,696.44→1,549.39 MiB。以本次完整运行替代 03:02 的中断批次。正在顺序测翻页与滚动 24、图文书 8、主线程跟踪 8 和并发图文书 8，完成后更新 windows-tables-21.md。

- 03:15 UTC。Windows 72/96。翻页和滚动 24 进程已完成，.tmp/rebuild/windows-turns-y.json 中新版 12/12。每帧输入无图 400/400→17/400，每四帧 400/1,600→16/1,600，停手到精绘各为 33.10、9.10 ms。连续滚动两侧 0/960，均停在第 907 页，页槽峰值 1,200→6。正在跑 526 MiB 图文书开书，随后独立跟踪及图文书并发。

- 03:20 UTC。[候选 21 的 Windows release](windows-tables-21.md)完整 96 个进程已归档并更新 [交付表](DELIVERY.md)。B 通过 48/48，A 通过 4/48。独立跟踪每次 240 帧，主线程区间 p95 4.647–8.505→2.234–2.558 ms。526 MiB 图文书单独打开 4,227.60→271.65 ms，并发索引时 12,432.55→268.10 ms，旧版 4 次都超时，B 缩放 240 帧零缺口。开始 13 项桌面功能，随后 natural-60、retention-60、plates-60，检索、目录 SQL、闸门、干净 Git 归档构建、打包及同步。

- 03:22 UTC。13 个[Windows 专项流程](windows.md)和 16 次退出通过，均使用正式构建。[400% 超长文献](results/windows-deep-21.json)七处选字、精绘与末次进度通过，35 MP 的两张图共比对 204,800 像素无差异，图文书 16 档灰度正确。2,004 本目录全量发布、末页和移除根均通过。以双版本验证实际升级和回退。进入第 1 组 60 轮长测（.tmp/rebuild/natural-60.log）。

- 03:26 UTC。[自然长测](results/windows-natural-60-21.json) 60 轮 6,000 次翻页通过。末三组工作集中位数 668.66、671.16、669.38 MiB，诊断回收后 453.39 MiB，较开书前仍多 115.84 MiB。抽查 480 个画布，关书后零像素，回收后零保留。正在每十轮采样私有内存 .tmp/rebuild/retention-60.log，接着运行 plates-60。

- 03:31 UTC。[混排书诊断长测](results/windows-retention-60-21.json)通过。6 次回收后均为 3,500 个 DOM 节点、161 个监听器、零抽查画布。第 60 轮回收后到额外停留 3 秒期间，GPU 进程私有提交量由 431.80 降至 196.74 MiB。正在运行 plates-60。新增脚本 scripts/rebuild/browser-inputs.mjs 已核对冻结样本与工作区的 SHA-256，干净归档构建与最终复核都要求该值一致。

- 03:35–03:37 UTC。[旧图文书长测](results/windows-plates-60-21.json)60/60 次末页清晰并保存 1,000，回到主页零挂载，回收后零画布，但连续输入实测 3,000/3,000 帧无图，长按 5,932/12,000。不能把末页检查当整组通过。旧 soak 未记录窗口尺寸，已增强此后的每轮尺寸核对。图文翻页新增测试入口 --turns rapid/repeat --file extra/plates-1200.pdf --turn-profile，核对固定 SHA，另设 platesRapid、platesRepeat。21 的第一份诊断在 .tmp/rebuild/diag-turn-21-plates-rapid-1.json，197 次取消、100/100 无图，209 次协议请求。独立调度和读取审查后增加 P、R、V 三份试验补丁，用脚本 turn-candidates.mjs --plates 将 f7d647f 取到临时目录构建，不改正式程序。首组 .tmp/rebuild/plate-turns-7zLATb。若改动默认路径，应归档 21 的全部结果并复跑完整新版本。尚未打包同步，检索、SQL、闸门和干净构建均待最终代码。

- 03:43 UTC。已将候选 21 的 26 份原始结果及 windows-tables、browser-final、retention-tables 归档为 -21，同名无后缀文件留待候选 22 复跑替换。保留抵达当前页的预览 PR 仍为 100/100 帧无图，加入第四页文字与资源预取 PRV 为 56/100，首幅完成时立即通知 PRVW 为 29/100、9/400。每个只跑了一次诊断，不能作为正式成绩。PRV、PRVW 在 .tmp/rebuild/plate-turns-d9FYWS。正在比较 X 的预览次序和 Z 的六页提前量。

- 03:50–03:52 UTC。首轮 60 次重图翻页中间方案 PRVW 已运行完，逐帧无图 1,881/3,000，四帧一次为 344/12,000，最差分别 78/100、16/400。六页预读或倒序渲染未在单次诊断中更好。增加 Y 与 U 两个 14 ms 内避免重复绘制的隔离变体 .tmp/rebuild/plate-turns-fGZ2wW，U 已启动同等长测 .tmp/rebuild/trial-prvwu-60，PRVW 为 .tmp/rebuild/trial-prvw-60。正式源码已接入 PRW 与单次有界的第四页文字预取，额外预热和长按预测只用于超过 32 MiB 且每页平均至少 128 KiB 的书。新断言在 scripts/rebuild/turn-validation.mjs，--turn-profile 诊断仍可保留中途无画布的样本，正式 1.3 两档要求输入期至少一个 901–999 页同时有提交及目标页画布。长测逐轮保存进度回读、窗口尺寸和末页连续两帧结果，旧 21 数据只检验当时已有字段。两项负例单测通过。正式 21→22 图文 ABBA 需 --baseline-version 1.3.0，不用 --tuning。

- 03:57–03:59 UTC。候选 22 阅读路径已提交 6721a70。315 项前端测试、契约、主题、类型与 Vite 构建通过。Windows 发行编译 .tmp/rebuild/build-z.log 进行中。图文 [16 份诊断](results/windows-plate-profile.json)、[PRVW](results/windows-prvw-60.json) 与 [PRVWU](results/windows-prvwu-60.json) 的 60 轮长测已归档。U 逐帧无图 1,981，最差 99/100，未采用。合并读取 PRVWT 逐帧 88/100，也未采用。复测采用有界预测并优先精绘，未改变协议。详见 [翻页实验](turns.md)。还需运行两档主程序与 21 对照、旧版完整 ABBA、浏览器、专项、长测、归档重建、发包及同步。

- 04:02 UTC。候选 22 主程序 SHA-256 `e41186909634a32560d8196ca72e23947416b8600cdc8b6b23f3df03aa14fa4c`，回退 CLI `c207b198288443c0e9e88fbb82c56902193dfc1b89bb34aa14aeaab0e5975bca`。[186+5](results/release-rust-22.json) 与 [15+3](results/index-restore-22.json) 通过，内嵌资源校验和辅助功能入口冒烟通过。21 与 22 的独立桌面对照 .tmp/rebuild/pturn-21-22.json 正在执行。逐帧按键旧版 400/400 无图，22 为 263/400；22 每次有 8–60 个中间页既提交又进入视口，仍受负载影响。

- 04:08 UTC。[两档图文书 16 次交叉对照](results/windows-plate-turns-22.json)已通过独立复核，21→22 逐帧无图 400→263/400，四帧一次 95→43/1,600。后者停手中位从 9.65 增至 33.40 ms。[22 的图文长测](results/windows-plates-60-22.json)60/60 通过，逐帧无图 1,839/3,000，四帧一次 338/12,000，末次回收 0/480 抽样画布。临时原件 .tmp/rebuild/plates-60-z.json。再用冻结 6721a70 构建 S、Q，分别独立检查六页文字资源预读与 PDF.js enableHWA，不改默认版本。其余两组长测、完整对照、专项等按前述工作继续。

- 04:13 UTC。[逐页匹配](results/windows-plate-lead.json)确认较早发起的正文请求与预览完成相关。已补上一次只改一项的诊断 Q（PDF.js enableHWA）与 S（仅每帧快速步进时把已准入的文字资源预读改到第六页）。S 逐帧无图 17/100、Q 54/100、对照 22 为 38/100。[22→S 两轮 ABBA](results/windows-plate-distance.json)为 166→71/400，精绘 54.35→41.85 ms，选择 S。正式源码 23 提交 ca097cd，文件名后缀 r23。316 项前端通过，正在重建 Windows release。重跑 21→23 图文 ABBA、图文 60 轮，然后 Chrome、完整 Windows、UI、另两组 60 轮、检索、目录 SQL、闸门、包验证和干净重建。22 未执行完整 Chrome 矩阵，其四份测量已单独归档为 -22。

- 04:19 UTC。候选 23 的 [Windows 同场对照](results/windows-plate-turns-23.json)保留失败，逐帧 21→23 无图 400→371/400。23 中间有图 27、2、0、0 页，后两次整机繁忙度 89.5%、88.2%，因此不能过验收。四帧一次 414→53/1,600，8 次均有中间页。已归档 -23 的 release-rust、index-restore。以 ca097cd 独立构建 N、O，试验连续八次未出图时，将原有三个预览位置中的一至两个留到第 16 或第 8、16 页到达。当前页精绘、位图预算、并发数及验收条件不变。

- 04:22 UTC。独立审查新增三项工作。正在为 v1.2 的父子重叠书库补跨根重复路径兼容性测试，避免一个已归属的绝对路径导致整批新书回滚。文字队列补已启动提取的可撤销订阅，预防长期卡页持有已卸载 DOM 和过期查找回调。干净重建增加后端输入和随包恢复说明摘要，弥补纯前端指纹覆盖不足。正式候选 24 将在三项审查与图文预览改进合并后重建。

- 04:26 UTC。7820101 修复已启动的同页文字提取无法解绑单个调用者。定向测试 35/35 和类型检查通过。第一次新增测试捕获到 Vitest 模拟函数在任务上自动附加的 then，现在直接计数，要求底层恰好一个回调不变。旧版双根隔离场景与 130 本交叉扫描已通过，identity 18/18，先前编译时发现 rusqlite 不支持直接读 usize，改由 u32 读取本地生成的批内序号。阅读恢复指令的重试保护已进入测试。

- 04:31 UTC。已提交 f5ffe7c（保留旧版重叠根归属）、d9e401f（单窗口单一退避任务释放阅读暂停，不影响手动暂停）、50ce7a2（24 的阅读器）。8 项让位测试、42 项渲染与翻页测试和 TypeScript 通过。23→I 不限速 ABBA 逐帧无图 54→58/400，三倍 WebView2 限速 400→353/400，I 四次合格，23 四次均无中间页。24 在 I 的三处固定目标上补远端早就绪时归还近端预览位和显式距离校验。原始诊断和两档对照已归档。24 的完整 SHA 为 50ce7a2e785035f5e0d7d40e74aa739203010d0e。正在重建 release，后缀 r24。仍需 21→24 图文 ABBA、23→24 加压、三组 60 次、完整浏览器和桌面、专项、目录、闸门、离线报告、打包及归档重建。

- 04:34 UTC。24 [主程序与回退工具](results/release-rust.json)对应 SHA-256 前缀 339610be 与 bca4c389。前端 330 项、Rust release 188 + 5、[迁移 15 项和三组 CLI](results/index-restore.json)、独立资产和阅读器审查通过。程序备份 .tmp/rebuild/legere-24.exe。按顺序执行 pturn-21-24、pturn-23-24-slow、plates-60-r24、browser-24-version24。加压 --tuning 的旧程序失败也会返回非零，须复核 8 项的实际状态及原因。所有对照与桌面计时串行。

- 04:39 UTC。24 在 [21→24 两档](results/windows-plate-turns.json) 和 [23→24 三倍耗时](results/windows-plates-pressure.json)共 24 个进程中，12 次新程序全部通过，旧版的 8 次逐帧输入全程无图，验收正确拒绝。无图 400→148/400，52→48/1,600 及 400→348/400。24 的长按精绘 10.85→33.45 ms，约多启动 100 次绘制，限速帧间隔 p95 16.80→24.95 ms。已增强对中间页相交计数、末页质量及版本输入的核验。图文长测完成 30/60，回收检查点未见抽样画布残留。准备 K0、K1、K2 三种隔离试验，仅分配既有四个预测绘制位置，检查减少长按预览是否能稳定改善精绘和无图情况。待现有矩阵结束再运行，避免计时相互干扰。

- 04:42 UTC。[24 图文长测](results/windows-plates-60.json) 60/60 通过，1,067/3,000、361/12,000 帧无图，6,000 步无滞后，所有末页进度为 1,000。末次抽样 0/480 残留，JS 5.45 MiB，WebView2 私有提交差值 +104.33 MiB。启动四档浏览器回归，加入独立 28 项尺寸迟到与缩放回归，之前的 21 原始对照留在 late-geometry-21.json。复测会写入同一浏览器版本下生成的视口 SHA-256。三份限速与 21→24 交叉对照均已通过独立字段检查，历史失败保留。

- 04:46 UTC。冻结 24 的 Chrome 四档 514/514，额外尺寸迟到和缩放 28/28，输入 SHA-256 f5f38f46de8cf80f519928a1755a2a626048df533bd24f0adf9d29822dd029dd。像素比较 27,780,096 个，差异为零。480 帧往返有 29 帧无图，无错页、局部图或页码滞后。双档 104 项交叉计时中。原始输出 .tmp/rebuild/browser-24-version24/，完成后用 ready/ 中的 late-geometry.json 及五份 browser-*.json 替换最新归档，保留 21 原件。

- 04:55 UTC。24 [Chrome 双档计时](browser-final.md)第二档也已完成，每档新 52/52、旧 20/52，480 帧连续缩放旧版全空、新版零空白。旧版初始化更快的项目在 [browser.md](browser.md) 单列。四档和附加迟到测试已用 24 的冻结源码更新原始证据。完整 [Cargo debug](results/cargo-tests.json) 188 项和格式检查通过。脚本语法 75 JS + 8 PS + 4 Python，七项帧/资源与翻页断言、超时用例和八项归档完整性通过。K0、K1、K2 以 50ce7a2 独立构建，目标保持长按图像可用性且减少重复绘制。后续仍需 96 进程桌面对照、13 项 UI、两份混排长测、Node 专项、目录 10 万页和闸门、汇总复核、打包、干净重建、提交和远端同步。

- 08:27 UTC 断点恢复。本地 master 50ce7a2，候选 24 的程序及 Chrome 证据仍在。K3 长按对照原记录在 .tmp/rebuild/pturn-24-K3-repeat.json，已完成 12/16 个进程。恢复时首次误用小样本目录，驱动在启动前拒绝缺失的图文书哈希。改用 .tmp/rebuild/volume-v 全量样本，从头执行完整 16 个进程至 pturn-24-K3-complete.json，单独保留中断记录。其余正式计时按顺序串行运行。

- 08:32 UTC。K3 与 24 正式 16/16 全部通过，普通负载无图 41→24，三倍 CPU 耗时 582→305，均为每档 1,600 帧。两档精绘中位 33.4→8.95、37.1→19.8 ms，限速最长一次 119.5 ms。[原始交叉和中断记录](turns.md)均保留。25 采用这项优化，增加两项双向测试。另用临时库复现 v3 导出回 v1 时带空格续读设置未匹配，旧 SQL 返回 QueryReturnedNoRows，改用与在线查询一致的 trim 后原值保留，复验通过。前端 46 文件 332 项通过，契约、主题、typecheck、build、cargo fmt 通过。候选 24 的发布、图文书、双档 Chrome 和迟到尺寸原始结果另存 -24，25 将按相同规模重测。

- 08:34 UTC。产品源码固定为 a7184e2（翻页 d884b8d、回退 a7184e2）。候选 25 .tmp/rebuild/legere-25.exe SHA-256 d4111ec6b3a99ef97cf7f30865a359cdbae26ca22fd9223e740a3e7a358fbb0d，恢复工具 399785a2207dd7599b35ecbfe7341421a24c0230d2ff682e7672d08a1cb11287。debug 188 通过，release 188+5、15 项升级及 3 组独立回退均通过。已更新 results/{cargo-tests,release-rust,index-restore}.json、catalog.md 和 index.md。正式进程顺序为 .tmp/rebuild/pturn-21-25、pturn-23-25-slow、windows-plates-60-r25、browser-25-version25。

- 08:37 UTC。候选 25 正式图文对照完成。21→25 逐帧无图 400→99/400，长按 41→24/1,600，23→25 限速逐帧 400→350/400，帧间隔 p95 增加 7.25 ms。所有 12 次新侧及旧侧长按 4 次通过，旧侧 8 次全空失败保留。[实验与退化](turns.md)已归档。新增 scripts/rebuild/desktop-matrix.mjs 串行执行三阶段并保留每一组中断点，实际运行将使用 --run v25 --samples .tmp/rebuild/desktop-large --volume .tmp/rebuild/volume-v --baseline .tmp/rebuild/v12h.exe --subject .tmp/rebuild/legere-25.exe。

- 08:42 UTC。候选 25 [图文书长测](retention.md)第 60 轮完成，所有进度与末页精绘通过，快速/长按无图 756/3,000 和 180/12,000，抽样画布残留 0/480。Chrome 首次尝试 v25 的默认样本目录缺少 background-12000，预检在启动浏览器前终止。已比对全部文件摘要，用 --samples .tmp/rebuild/desktop-large --large .tmp/rebuild/desktop-large --revision 25 --run v25full 重跑，冻结输入 9a48e52241765fa9dd6dc711d7344aaa0d817caf81d94808da92239b658b07c1，目录 .tmp/rebuild/browser-25-v25full/。

- 08:47 UTC。25 的四档浏览器 514/514（446+56+12）和尺寸迟到与缩放 28/28 通过，27,780,096 像素差异 0，四档锚点最大偏移 0.875 CSS px。混排往返 29/480 无图，无错页或页码滞后。双档 ABBA 计时中，完成后归档 .tmp/rebuild/browser-25-v25full/ready/ 六份无后缀结果。然后使用 desktop-matrix.mjs，不能并行跑计时。

- 08:51 UTC。候选 25 Chrome DPR 1 完整 ABBA 旧 20/52、新 52/52。连续模式首块 410.85→439.30 ms，几何就绪提前但距画布提交仍慢。计划正式 96 个 Windows 进程、UI、长测与 SQL 后追加完整 13 场景 2 轮 ABBA 复审，记录 browser-verify-25-dpr1.json，保留原组不合并替换。

- 08:54 UTC。Chrome 25 交叉表和 6 份原始结果已归档，旧 40/104、新 104/104，连续模式 DPR 1 首块中位上升 28.45 ms，DPR 1.5 降低 108.85 ms。Windows release 96 进程于 08:53 UTC 启动，目录 .tmp/rebuild/desktop-v25，统一入口 desktop-matrix.mjs --run v25，检查 compare-complete、journeys-complete、soak-complete 三份 JSON 后分别转存对应 windows-*.json，保留 -21 旧记录。

- 08:57 UTC。Windows 索引与暂停对照已各完成两轮 ABBA，首块中位分别为 9,384.85→342.85 和 648.15→317.60 ms。两组 480 帧目标页无图 480→0。结果仍保存在 desktop-v25/windows-final.json，需完成全部 12 场景后统一生成表格。主机有其他正常负载，保留每个进程的忙率和失败，不剔除慢进程。

- 09:01 UTC。Windows 前 48 个进程完成。25 端 24/24，12,000 页首块 965.95→566.80 ms，35 MP 原始图首块 686.40→700.60 ms，精绘 749.05→707.30 ms。为核查后者首块上升，独立复审再按原脚本对 raw 跑两轮 ABBA，留存 windows-review-raw-25.json。翻页和滚动进行中。

- 09:08 UTC。翻页、图文书与主线程跟踪均已结束，累计 88/96 个进程。混排逐帧无图 400→52，长按 401→16，连续滚动 0→0。图文书 4,908.40→294.85 ms，WebView2 子树峰值 3,339.93→406.12 MiB。跟踪组新版脚本 p95 2.417–4.331 ms。并发图文书最后八个进程中。

- 09:10 UTC。Windows 正式 12 场景、两轮 ABBA 的 [96 个进程](windows-tables.md)已通过汇总结构校验，基线 4/48，25 为 48/48。大图文书与索引并发 13,368.65→295.05 ms，开书超时 4→0。五份结果及 DELIVERY.md 的数字已从本次数据更新。独立界面验证已确认 208 个内嵌资源、全链路重载与重启、v1.2→v1.3→v1.2 往返，正在跑 2,004 本和其他场景。

- 09:12 UTC。独立 UI 13 项全部通过并归档，双目录 204/2,004、双实例、资产、UIA、重启、升级回退、接缝和跨首尾均通过。两份 60 轮混排长测执行中。后续依次执行 watcher、300 页原基准与等价、1,300/1,500 页与覆盖、密集高亮和 226.8 万次命中、Rust SQL、闸门、追加 DPR 1 和 35 MP 复审、报告与打包。

- 09:16 UTC。混排书自然回收组完整 60 轮，主程序 / WebView2 工作集峰值 44.02 / 751.51 MiB。静置后仍有 4 个已无像素的抽样对象，末次回收后为 0/480，子树工作集比启动高 136.53 MiB。诊断组进行中。

- 09:20 UTC。desktop-v25 三阶段全部通过。三组长测共 180 轮、18,000 步，末次回收抽样残留 0/1,440，监测组私有提交仍高 77.66、88.57 MiB。已重建 [桌面](windows-tables.md)、[长测](retention-tables.md)及[离线报告](performance.html)，独立临时 Chrome 五种宽度 675 项通过，已人工目视检查桌面版布局。本地路径校验 730 项通过。Node 与 Chrome 专项启动，预留本地结果后缀 -y。

- 09:24 UTC。旧探针只等 Vite 的 ready 就取样，[旧配置首报](results/watch-early.json)仅出现 2 个 src 输入和 1 个 public 输入。新配置也发生不完整采样，已将该轮排除出对照。两侧新探针逐项检查路径，文件和系统监听资源数连续稳定至少 2 秒才可通过，保留原 ready 时间及 240 秒上限。新增 [3 项回归](../../scripts/rebuild/watch-sample.test.mjs)通过并接入干净重建。正在按 -y2 复跑。

- 09:27 UTC。[监听](probes.md)两侧 src 132 项、public 207 项均全，系统监听 89,246→1,023。300 页 [ABBA](results/search-300.json)与[等价](results/search-equivalence.json)通过，10,407 处、20,814 次跳转均一致。17 对 25 的三千页随机 Unicode 连字符复测发现旧摘要末尾切断 𐐀，与第 21 版已修复的截断问题一致。新探针分别独立构造旧切点与按码点遍历的完整边界，逐一对比，保持原测试规模。Chrome 密集 17 对 25 已跑完，高频交叉进行中。GitHub 仍为 61a5c14。

- 09:31 UTC。R3 [交付复验](probes.md)通过。两档合成文本各 5 轮，1,500 页二次读取 1,500→132，6 组缩放与原件完全一致，47,350 组连字符对照和 2,812 个命中页的摘要、位置与跳转全部正确，旧截断 183 处。密集旧 0/16、交付版 16/16，高频查找对照 4/4。ABBA 内部对照脚本堆采样峰值 218.121→149.199 MiB，检索 23,012.65→23,421.35 ms。10 万页 Rust 基准运行中。

- 09:33 UTC。[SQL 复验](catalog-u.json)结束，旧两次如期退出 101，仅可达 50/13 本。新两次及单独剖析均达 200/200，首屏只读 60 行原文，常见词和极频词首页中位分别 261.127→32.206、420.395→128.705 ms。临时二进制的 SHA-256 保持不变。脚本语法 78 JS、8 PowerShell、4 Python，10 项 Node 单元、截止时间和 8 项交付包完整性单元测试均通过。766 个本地链接有效。独立复核次序为后台闸门 12 进程、Chrome DPR 1 全 13 场景 ABBA 两轮、Windows 35 MP ABBA 两轮、校验归档与两种安装器、从 Git 源码离线重建。

- 09:34 UTC。三轮 ABBA 共 12 个进程的 Rust 读写测试结束，交付轮 [闸门记录](results/index-gates-25.json)全数符合预期。程序文件哈希未变。已启动第一项追加对照，原始数据只追加，保留正式矩阵。

- 09:39 UTC。两项首块复验完整归档。Chrome DPR 1 追加旧 20/52、新 52/52，连续模式首块 685.10→537.70 ms。Windows 原图 8/8，首块 734.25→732.25 ms。两项均与主测的差值方向不同，不宣称稳定提速。verify-results 已检查到待生成的 windows-package.json。主程序 d4111ec6、旧版 c2689ad3、回退工具 399785a2 均已重新校验，启动正式打包。

- 09:41 UTC。验收脚本、架构和包内说明在 [aed0e27](https://github.com/PinelliaCSU/legere/commit/aed0e27c8bfba9589fd4d0fedc8a504c19d0b317)。交付 ZIP 38,327,973 B，SHA-256 2ebbceef600a54c0cb3180467c0b5a3f15cd1008f2d21d7b3b0f973fd6442873。[解包及六条功能检查](results/windows-package.json)通过。第一次 clean-v25 在 pnpm 离线依赖处遇 ERR_PNPM_NO_OFFLINE_TARBALL，未进入编译。使用空目录与相同锁文件，从 npm 官方源预置 92 个依赖，禁用安装脚本。第二次 clean-v25b 全新目录离线运行，已完成前端、脚本和样本生成，进入独立 Cargo 构建。仍待完整结果校验及同步。

- 09:47 UTC。第二次[干净重建](results/clean-release.json)25 步通过，332 前端、188+5 Rust、3 本索引、12,000 页命中和 900→901 页升级回退。全量 verify-results 随后捕获浏览器输入摘要 9a48e522 与归档 ac8d0a25 不同，已确认仅[13 个浏览器驱动各一处 CRLF](results/driver-line-endings.json)，每项转为 LF 后与 Git 对象完全一致。保留第一轮 Windows 原始数据和摘要，使用与 Git 同字节的驱动重新独立跑全部四档和两档交叉，运行名 v25git，第一档常规通过。

- 09:49 UTC。Git 同字节复验常规 113+111+111+111 共 446 项通过，扫描和预览进行中。对照两份 PE 的 [分区差异](results/build-diff-25.json)，主程序和回退程序各自 .text 完全一致，文件头各差 2 字节，.rdata 各差 2,153/22 字节。完整程序哈希分别绑定到实际打包和重建记录。

- 09:52 UTC。v25git 四档 514/514 及独立 28/28 均通过，扫描共 27,780,096 像素无差异。已按 [换行清单](results/driver-line-endings.json)在内存独立重建整套 396+28 个文件的两次摘要，结果完全复现。等待两档原版对照完成后，从 .tmp/rebuild/browser-25-v25git/ready 归档六个 *-git.json。原始工作树报告仍保留。

- 09:54 UTC。v25git 100% 完整 ABBA 复验旧 20/52、新 52/52，连续模式末次归档前首块中位 488.45→465.85 ms，首块时挂载 1,030→5 页。150% 档从 09:54 UTC 起重测。Git 31 个待推送提交中的 402 个文件版本经内容复查，路径规则只命中两份为隐私防护专门构造的测试。未提交临时归档、安装包、文献或用户库。

- 09:58 UTC。v25git 两档 [ABBA](browser-git.md) 旧版 40/104、交付版 104/104。全量离线校验退出 0，共 255 份 JSON 与文本、96 个正式桌面进程、7 轮历史及交付浏览器矩阵。校验脚本 411bbb7，79 个 JS、8 个 PowerShell 和 4 个 Python 语法有效，10 项 Node 单元、打开截止判定和 8 项 Python 打包单元全部通过。复核 ZIP 及内部六文件字节数和 SHA-256 一致。

## 交付与接续核验

- 正式产品源码 a7184e2，源码重建点 aed0e27，验证脚本 411bbb7，交付标识为 `master` 和注释标签 `v1.3`。其后只有工程证据和说明。发布时先从当前提交导出全新归档，执行离线校验，再把分支与标签原子推送。用下面的命令比较本地与远端，远程 master 应与标签指向的提交相同。若后续分支继续开发，以 v1.3 解引用后的提交为准。
- 包名 `artifacts/Legere-v1.3.0-windows-x64.zip`，同级有摘要文件。本机保留原始整合包和临时实验，未纳入源码或 ZIP。源码同步与安装包公开分发分开操作。
- 仍需关注[极快翻页的无图帧](turns.md)、[停手至精绘时间](browser.md)、[WebView2 私有提交](retention.md)和[极频词排名成本](catalog.md)。没有在个人库上迁移，没有执行系统安装或卸载，实体多屏和真人读屏未测。使用前请退出全部 v1.2 实例，确保有备份空间。

```powershell
git rev-parse 'v1.3^{}'
git ls-remote origin refs/heads/master refs/tags/v1.3 'refs/tags/v1.3^{}'
node scripts/rebuild/verify-results.mjs
```
