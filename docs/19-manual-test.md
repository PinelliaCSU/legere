# 19 · v1.3 桌面与浏览器复验

## 1. 隔离原则

只用脚本生成的 PDF、临时书库与专用 WebView2 配置。不要直接双击测试程序、设置真实库根或在日常数据目录做迁移。旧版也要先应用测试路径补丁。两版对照只比较内嵌生产资源的程序。测试目录、样本哈希、实际数据库、进程号、日志和 WebView2 路径任一不符都应中止。

在仓库根目录执行 [构建步骤](../README.md)。需要 Node 24、Python 3、Rust MSVC、pnpm、Edge WebView2 和 Chrome。使用未占用的样本目录，已有样本可以复用。

```powershell
python scripts/rebuild/make-fixtures.py --out .tmp/rebuild/desktop-pdfs --extra --range --stress --large-scan
pnpm check-contracts
pnpm check-theme
pnpm typecheck
pnpm test
pnpm build
cargo test --locked --manifest-path src-tauri/Cargo.toml
node scripts/bench/search.mjs
pnpm bench:zoom
node scripts/rebuild/check-open.mjs
node scripts/rebuild/frame-trace.test.mjs
node --test scripts/rebuild/turn-validation.test.mjs
node --test scripts/rebuild/embedded-assets.test.mjs
node scripts/rebuild/verify-results.mjs
node scripts/rebuild/report.test.mjs
node scripts/rebuild/browser/run.mjs --samples .tmp/rebuild/desktop-pdfs --suite all --dpr 1
foreach ($scale in @(1,1.25,1.5,2)) {
    node scripts/rebuild/browser/run.mjs --samples .tmp/rebuild/desktop-pdfs --suite late-geometry,zoom-target --dpr $scale
    if ($LASTEXITCODE) { throw "几何校正失败，DPR $scale" }
}
node scripts/rebuild/desktop.mjs --samples .tmp/rebuild/desktop-pdfs --file extra/background-12000.pdf --deep --observe --out .tmp/rebuild/deep.json
node scripts/rebuild/desktop.mjs --samples .tmp/rebuild/desktop-pdfs --indexing --integration
node scripts/rebuild/desktop.mjs --samples .tmp/rebuild/desktop-pdfs --indexing --exercise
node scripts/rebuild/desktop.mjs --samples .tmp/rebuild/desktop-pdfs --observe --mode single --turns repeat
node scripts/rebuild/desktop.mjs --samples .tmp/rebuild/desktop-pdfs --observe --mode single --turns rapid
node scripts/rebuild/desktop.mjs --samples .tmp/rebuild/desktop-pdfs --observe --turns scroll
node scripts/rebuild/desktop.mjs --samples .tmp/rebuild/desktop-pdfs --observe --turns scroll --frame-trace --out .tmp/rebuild/scroll-trace.json
node scripts/rebuild/desktop.mjs --samples .tmp/rebuild/desktop-pdfs --audit --uia --verify-assets
node scripts/rebuild/desktop.mjs --samples .tmp/rebuild/desktop-pdfs --standby
node scripts/rebuild/desktop.mjs --samples .tmp/rebuild/desktop-pdfs --mode single --soak --cycles 60 --out .tmp/rebuild/soak60.json
node scripts/rebuild/desktop.mjs --samples .tmp/rebuild/desktop-pdfs --mode single --soak --cycles 60 --retention --out .tmp/rebuild/retention60.json
python scripts/rebuild/make-fixtures.py --out .tmp/rebuild/volume --volume --range --extra --stress --large-scan
node scripts/rebuild/desktop.mjs --samples .tmp/rebuild/volume --file extra/plates-1200.pdf --plate --out .tmp/rebuild/plate.json
node scripts/rebuild/desktop.mjs --samples .tmp/rebuild/volume --file extra/plates-1200.pdf --volume-index --indexing --exercise --observe --out .tmp/rebuild/plate-index.json
node scripts/rebuild/desktop.mjs --samples .tmp/rebuild/volume --file extra/plates-1200.pdf --mode single --soak --cycles 60 --retention --out .tmp/rebuild/plate60.json
git diff --check
```

`verify-results.mjs` 读取仓库内已归档的对照结果，检查样本、完整性和验收断言。`report.test.mjs` 在专用的 Chrome 配置中检查离线报告能否正确切换场景和轮次。实际重新测量阅读器、目录和索引需要另跑对应的程序。`--frame-trace` 用于单独的滚动脚本诊断。`--retention` 仅用于独立的内存诊断。`--verify-assets` 只用于不计时的 `--audit` 或 `--integration`。它核对页面实际加载的入口，再对 `dist/assets` 及 `dist/pdfjs` 逐个读取同源内嵌文件并核验 SHA-256。需要与待测程序一起生成的 `dist`。调试映射文件只检查源码路径，不计入运行资源。测试书库、浏览器个人配置和打包产物都无需提交。

[浏览器矩阵和故障用例](rebuild/browser.md) · [Windows 基线构建、升级与 ABBA](rebuild/windows.md) · [重复使用和内存观察](rebuild/retention.md) · [目录、导入与全库检索](rebuild/catalog.md) · [精确验收记录](rebuild/DELIVERY.md)

### 从 Git 归档复验

按 [Windows 对照步骤](rebuild/windows.md)生成带严格隔离入口的旧程序。提交全部产品源码、锁文件、驱动脚本和两份随包说明后，运行 [干净重建](../scripts/rebuild/clean-release.ps1)。该脚本会解出新的 HEAD 副本，使用独立的 Rust 输出目录，验证全部常规和按需测试，随后用内嵌前端检查阅读、重开、旧库升级和回退。离线运行需要提前备好锁定依赖。

```powershell
pwsh -NoProfile -File scripts/rebuild/clean-release.ps1 -Offline -Baseline .tmp/rebuild/v12.exe
if ($LASTEXITCODE) { throw 'Clean release verification failed' }
```

记录脚本报告的提交、源码树及结果 JSON。核对界面输入、后端源码和配置、迁移及测试脚本的摘要。再将随包的 `WINDOWS.txt` 与 `index-rollback.md` 逐项对照。不同构建位置可能产生不同的程序摘要，需分别核对程序内嵌资源、测试清单和实际读写结果。交付 ZIP 的摘要以打包时产生的 .sha256 文件为准。

## 2. 在隔离实例内核对产品行为

| 操作 | 通过条件 |
|---|---|
| 书架、设置与主题 | 方向键、拖动、滚轮和书名可开书。居中书脊、标题和键盘焦点一致。草木纹样可开关，三主题与界面字号重开保留 |
| 深页续读与显式定位 | 恢复 900，选择与复制文字，跨至 901。显式搜索命中优先。阻塞第 2 页仍能打开目标，迟到进度不夺回当前页 |
| 连续与单页 | 前后页、目录和书签可达。超长书放大到 400% 后检查第 11750 页、最后一页及返回首部。窗口最小化后再恢复 |
| 缩放和横移 | 相同页内点漂移至多 1 CSS px，边界钳制另报。旧图填充空缺，停手后逐块核对实际 DPR 的最终覆盖。跨屏切换 DPI 再核对 |
| 文本与查找 | Ctrl+F、Enter、Shift+Enter、Esc、输入法组合、复制、跨页选区、旋转及双栏。按原文核对高亮、摘要和游标。未完成查找时切书 |
| 全库与历史 | Ctrl+K 打开明确命中页，从「历史」回到前一本书。切回首页后书架焦点正常。重复按键、打开和关闭不会产生重复监听 |
| 后台索引 | 正在提取时进书、缩放、翻页和保存。暂停后观察同书停止开新批次。手动暂停在交互结束后继续生效。取消、重试、重启后只见完整索引 |
| 损坏和异常 | 检查无文字、加密、截断、源替换、失败页及目录失败。界面可返回、重试、打开其他书，错误不得覆盖已有进度 |
| 升级和回退 | 在全新根启动 v1.2 并写入进度和书签。升级至 v1.3，新增记录。退出后以备份和新版副本导出到新目录，由 v1.2 验证保留记录 |

## 3. 如何判断测量结果

记录构建和样本 SHA-256、视口、DPR、显示器刷新率、后台工作、进程启动方式及原始时序。新进程不能证明磁盘缓存已清空。前端时间使用单调时钟，Rust 计时独立记录，用请求号关联。分列帧间隔、脚本耗时、停手清晰时间、画布记账、进程工作集。保留失败样本，尤其是首块后仍未精绘、间歇空白、资源释放延迟和极高频词的长尾。

只提交脱敏记录与生成器。不要上传书库、备份、用户名、绝对路径、正文、查询词、WebView2 配置或完整应用日志。以上为复验清单，实际已执行范围以交付报告为准。

[v1.2 复验文档存档](https://github.com/PinelliaCSU/legere/blob/61a5c14/docs/19-manual-test.md)
