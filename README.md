# Legere v1.4

Legere 是一款 Windows 本地 PDF 阅读器。把存放 PDF 的文件夹添加为文献库，就能在弧形书架上翻书，也能凭记得的一句话找回原文所在的那一页。PDF 留在原目录，搜索索引、书签和阅读进度都保存在本机。

![Legere v1.1 实机截图：纸感主题下，草木线描环绕弧形书架，中央选中《林间观察手记》，下方可以继续上次阅读](design_pictures/home-v1.1.webp)

## 阅读特色

- **可以转动的书架。** 用滚轮、拖动或方向键翻过书脊，点中央书名打开选中的书。每次切书，主页都会随机画出一幅新的草木线描。想要素净的书架，可以在设置中关闭花纹。
- **从正在读的地方开始找。** 按 `Ctrl+F` 从当前阅读位置搜索，第一处命中出现后即可查看，再逐处向前或向后跳转。同页重复出现的词、跨行的短语和行末断开的单词都能定位并高亮。
- **在最近读过的书之间切换。** 点击阅读页右上角的「历史」，选择最近读过的其他五本书之一，即可从上次停下的页码继续阅读。
- **凭正文找回一本书。** 只记得内容时，按 `Ctrl+K` 搜索整个文献库中已索引的正文，点结果直达对应页。全文检索适用于带文本层的 PDF。
- **放大看图表和扫描件。** 阅读大幅地图、宽表或高清扫描页时，Legere 会优先绘制视口内的图块。缩放过程中会暂时保留原有画面，再逐块补清细节。
- **按自己的习惯阅读。** 支持连续阅读和单页阅读，可选浅色、深色或纸感主题。界面字号与 PDF 缩放可分别调整。下次打开时，从主页底部的「上次阅读」就能接着读。

## v1.4 更新

- **文内搜索**　按 `Ctrl+F` 打开右侧结果栏。输入关键词后按回车，点击带高亮的摘要就能跳到原文。按回车查看下一处，按 `Shift+Enter` 返回上一处。右上角可收起结果栏，为正文留出更多空间。
- **书名显示**　书架、上次阅读、历史、文献库和全库检索都使用原文件名，仅隐藏末尾的 `.pdf`。卷号、序号、下划线和括号都会保留。无需重建索引。
- **文献库**　滚动书目时，库信息、筛选框和分页控件保持在原位。文件夹与书目可分别滚动。按 `Ctrl+K` 检索全库时，搜索框也会留在顶部。

## v1.3 更新

- 从深页继续阅读时优先解析目标页。连续模式只挂载附近页面，超长文档也可直接定位到末尾。
- 连续缩放过程中保留已绘制的内容，停手后按屏幕实际分辨率补清。大 PDF 按需分段读入。
- 后台索引分批写入，整本完成再切换检索结果。大书库分页读取，搜索不再只从最先取到的一批正文中选书。

## TXT 与 Markdown 阅读（实验性功能）

从此分支构建的 Legere 可以在文献库中扫描并直接打开 `.txt` 和 `.md` 文件，扩展名不区分大小写。两种格式都支持全库检索、文内搜索、跳页、字号调整、书签和阅读进度。按 `Ctrl+F` 打开右侧搜索栏。

文献库工具栏可按 PDF、Markdown 或 TXT 筛选列表，也可以同时按目录和文件名过滤。

Markdown 默认显示离线预览，支持标题、强调、列表、任务列表、引用、代码块和表格。行内公式用 `$…$`，独立公式用 `$$…$$`，由 KaTeX 渲染。无法解析的公式显示源码，链接和图片显示为文本，文档中的 HTML 不执行。可在「阅读选项」中切换预览与原文。文内搜索命中后会切换到原文并高亮对应位置。

- **文件大小与编码。** 单个文件最大为 8 MiB，支持 UTF-8（含 BOM）、带 BOM 的 UTF-16 LE/BE 和 GBK/GB18030。
- **分页与检索。** 逻辑页码不随窗口大小或字号变化，阅读器和全文索引使用相同的分页规则。跨页的连续短语暂不匹配，Markdown 的链接引用与定义需要位于同一逻辑页。
- **实验版升级。** 若早期实验构建已索引的 Markdown 在升级后出现搜索结果跳页不准，可在文献库选择「重建索引」。分页调整也可能使已有书签的页码偏移。

## 安装与使用

[GitHub Releases](https://github.com/PinelliaCSU/legere/releases) 提供已发布的 Windows x64 安装包。下载前核对版本，EXE 与 MSI 任选一种即可。运行需要 Microsoft Edge WebView2 Runtime。当前源码版本为 1.4.0。

从 v1.3 升级时，请先退出已打开的 Legere 窗口，再安装 [v1.4](https://github.com/PinelliaCSU/legere/releases/tag/v1.4)。此版本沿用原来的书库、阅读进度和书签。

**从 v1.2 升级前请退出全部旧实例，留足备份和迁移空间。** 首次升级会在数据库旁保存经校验的 `.v1.bak`。请保管好备份。若需回退，先按[书库升级与回退](https://github.com/PinelliaCSU/legere/blob/v1.3/docs/rebuild/index-rollback.md)导出独立副本，避免旧程序直接打开新版数据库。

首次打开后，进入 **文献库 → 添加文献库**，选择 PDF 所在的文件夹。Legere 会扫描其中的子文件夹，之后即可离线阅读和检索。

## 从源码构建

Windows x64 需要 Visual Studio C++ 生成工具与 Windows SDK、Rust MSVC 工具链、Node.js 24、pnpm 10.26.1 和 WebView2。安装完成后在 PowerShell 7.2 或更新版本中，进入仓库根目录运行以下命令。

```powershell
pnpm install --frozen-lockfile
pnpm build
./scripts/rebuild/release-env.ps1
cargo build --locked --release --features custom-protocol --manifest-path src-tauri/Cargo.toml
cargo build --locked --release --features custom-protocol --manifest-path src-tauri/Cargo.toml --example restore_v12
pnpm exec tauri bundle --bundles msi nsis --ci
```

程序与安装包在 `src-tauri/target/release/` 和下级 `bundle/`。回退工具在 `examples/restore_v12.exe`。直接启动桌面程序或双击 `run-release.cmd` 会使用正常数据目录，可能升级日常书库。做开发验证请遵循[隔离复验步骤](https://github.com/PinelliaCSU/legere/blob/v1.3/docs/19-manual-test.md)。`diagnose.cmd` 只显示本次构建和已有日志的位置，不会启动阅读器。分享错误信息前请隐去个人路径和文献内容。

如需同时生成带回退工具、操作说明与 SHA-256 清单的交付包，在 PowerShell 7.2 以上且已配置 Python 3 的环境中，将最后一行换成 `./scripts/rebuild/package.ps1`。脚本会解包核对 MSI 与 NSIS 内的程序，再将 ZIP 和校验文件写入 `artifacts/`。若同名交付包已存在，可以追加 `-Suffix rc2` 保留两次输出。

交付包包含 [Windows 使用说明](scripts/rebuild/WINDOWS.txt) 和 [v1.3 存档](#复核-v13) 中的回退说明。普通源码构建和生成 MSI、EXE 安装包无需存档。

## 历史版本

v1.2 新增阅读历史菜单，升级后可以直接使用已有的阅读记录。[完整更新记录](https://github.com/PinelliaCSU/legere/releases/tag/v1.2)

## 复核 v1.3

代码注释中的 `docs/` 编号对应 [v1.3 文档存档](https://github.com/PinelliaCSU/legere/tree/v1.3/docs)。可直接查阅[架构说明](https://github.com/PinelliaCSU/legere/blob/v1.3/docs/02-system-architecture.md)和[性能对照与已知限制](https://github.com/PinelliaCSU/legere/blob/v1.3/docs/rebuild/DELIVERY.md)。

完整克隆中，复核脚本通过 Git 和 tar 临时解出 v1.3，退出时自动清理。如果使用浅克隆或源码 ZIP，可解压 [v1.3 源码包](https://github.com/PinelliaCSU/legere/archive/refs/tags/v1.3.zip)，将环境变量 `LEGERE_V13_ROOT` 设为解压后包含 `package.json` 的目录。

用 Node.js 24 运行 `node scripts/rebuild/verify-results.mjs` 可离线核对 v1.3 发布时的源码摘要、实测记录、性能表和交付包清单。这个命令不启动应用，也不访问本机书库。要测量当前代码，请按 [Windows 桌面复测](https://github.com/PinelliaCSU/legere/blob/v1.3/docs/rebuild/windows.md#一次执行桌面复测)和[浏览器回归](https://github.com/PinelliaCSU/legere/blob/v1.3/docs/rebuild/browser.md#复跑)生成独立样本。
