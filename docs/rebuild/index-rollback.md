# 书库升级与回退

本文中的 v1.2、v1.3 是产品版本。它们分别使用 SQLite 结构版本 1 和 3。结构版本 2 是重构期间的过渡结构。升级和回退的测试全程使用合成文献与隔离数据库。

## 首次启动 v1.3

1. 退出所有 v1.2 实例。避免两个版本同时接触一个书库。v1.3 在启动文件监控和索引线程之前打开数据库，取得 SQLite `BEGIN IMMEDIATE` 写入保留锁。
2. 升级现有结构版本 1 时，在数据库同目录生成独立的 `legere-<时间戳>-<进程号>.v1.bak`。SQLite 在线备份读取包含已提交 WAL 内容的一致快照。备份改用 DELETE 日志模式，关闭后只读重开，核对版本和 `integrity_check`，计算 SHA-256，随后无覆盖发布。新库的 `migration_origin` 记录这份摘要。全新书库没有旧版备份。
3. Windows 会先检查所在卷，按数据库逻辑大小的两倍再加 16 MiB 预估所需可用空间。备份、迁移时的表副本、临时表和 WAL 仍可能需要更多空间。空间不足或校验失败会中止迁移。保留已经验证过的完整备份，清理空间后可重试。
4. 追加的 [002 迁移](https://github.com/PinelliaCSU/legere/blob/v1.3/src-tauri/migrations/002_index_generations.sql) 保留原文行号。逐一核对 FTS 与原文行号，异常记录写入 `migration_repairs`。有缺页、中断任务或不确定完整性的旧索引暂时隐藏并自动排队重建。v1.2 未区分被省略的空白页与中断丢失的页，因此含空白页的旧文献也可能进入复查。书签、历史、设置和进度在此期间保持可用。
5. [003 迁移](https://github.com/PinelliaCSU/legere/blob/v1.3/src-tauri/migrations/003_record_ids.sql) 记录已用库根和书签编号的上限。仍有自动续读设置却已移除原文献时，分配新文献 ID 将跳过该编号。旧设置本身不改动。
6. 提交前按主键逐行复核阅读记录、书签、设置、库根及文献原有字段的带类型摘要。允许变化的旧字段只有派生的 `text_state`。同时检查编号上限、外键、SQLite 完整性、FTS5 内部一致性、双向行号和可见代次。任何一项失败都会回滚这次迁移。已升级的库再次启动不会重复备份或重建表。

结构版本 1 升级时，002 与 003 在同一个事务内执行。即使 003 失败也会回到版本 1。若已在重构测试中运行过结构版本 2，升级只执行 003，另存一份 `.v2.bak`。先前的 v1 备份和摘要保留。回退到产品 v1.2 时仍须使用 `.v1.bak`。

备份包含与原库相同的敏感阅读数据和索引内容。应按原库的权限保管，避免将备份、日志或导出文件提交到仓库。

## 准备回到 v1.2

先确认书库的位置。Windows 正常启动时，Legere 依次尝试 `LEGERE_DATA_DIR` 指定的目录、`%APPDATA%\com.legere.reader`、`%LOCALAPPDATA%\Legere` 和 `%TEMP%\legere`，在首个可写目录中打开 `legere.db`。如果找到多个同名文件，查看最近一次成功启动的日志中“数据库就绪”一行的 `db` 路径。日志优先写入 `LEGERE_LOG_DIR`，其次是上述候选目录中的 `logs`。没有足够信息时先保留各份副本，避免误用旧库。

**始终保留原书库和升级后的完整副本。** 旧程序无法理解结构版本 2 或 3。不要让它在升级后的数据目录上运行，也不要手工修改 `schema_migrations`。即使程序已退出，也要一起保留主文件、可能存在的 `legere.db-wal`、`legere.db-shm` 和同目录的原始备份。运行中的数据库不能只复制主文件。

退出所有 Legere 进程后，在独立工作目录准备一份完整的停机副本。优先使用随 Windows 发行包提供的 `restore_v12.exe`。从可信来源获取 ZIP，核对发布的 ZIP 摘要后解压。在解压目录打开 PowerShell，先用同目录的 `SHA256SUMS.txt` 校验工具。无需安装 Rust 或编译源码。

```powershell
$ErrorActionPreference = 'Stop'
$tool = $null
$candidate = (Resolve-Path -LiteralPath '.\restore_v12.exe').Path
$entry = @(Get-Content -LiteralPath '.\SHA256SUMS.txt' -Encoding ascii |
    Where-Object { $_ -cmatch '^[0-9a-f]{64}  restore_v12\.exe$' })
if ($entry.Count -ne 1 -or (Get-FileHash -LiteralPath $candidate -Algorithm SHA256).Hash -ne $entry[0].Substring(0, 64)) {
    throw '回退工具与随包清单不符，请停止操作并重新核对发行包'
}
$tool = $candidate
```

校验通过后，继续使用同一 PowerShell 窗口。将下面三个路径替换为停机副本中的原始备份、当前数据库和**尚不存在**的目标目录。目标的父目录应已经存在。

```powershell
$backup = 'D:\Legere-recovery\copy\legere-<时间戳>-<进程号>.v1.bak'
$current = 'D:\Legere-recovery\copy\legere.db'
$output = 'D:\Legere-recovery\restored-v12'
& $tool $backup $current $output
if ($LASTEXITCODE -ne 0) { throw '回退副本未通过校验，请保留两份源数据' }
Get-Content -LiteralPath (Join-Path $output 'unmerged.json') -Raw -Encoding utf8
```

命令行工具不启动桌面应用，不读取默认用户目录。它只读打开两份输入，接受结构版本 1 的原始备份与结构版本 2 或 3 的当前副本，校验数据库版本、SQLite 完整性以及原备份与升级记录的 SHA-256。备份旁有未处理的 WAL 或回滚日志、已存在的目标目录、备份来自别的书库、当前书库没有 v1 前身都会被拒绝。导出中断时请保留现场，使用另一个全新目录重试。只有校验成功才会产生名为 `legere.db` 的结果。

| 输出文件 | 用途 |
| --- | --- |
| `legere.db` | 经校验的结构版本 1 副本。保留有效的原版索引与文献列表，合并身份可信的阅读数据 |
| `reading-v13.sqlite` | v1.3 快照内的文献身份、路径、阅读历史、进度、书签与设置。包括无法自动合并的记录，不含 PDF 正文 |
| `unmerged.json` | 未合并文献及原因。逐项列出文献 ID、路径、进度页和书签数 |

可以自动合并的文献必须同时匹配原始备份来源、文献 ID、库根 ID 与路径、文件路径键、大小、修改时间，且两边都有效、源版本仍为 1。旧库没有原生文件标识，工具不会打开当前磁盘上的 PDF 来猜测身份。升级后新加入、已经移除、软删除、重命名、根目录或文件发生变化的文献需通过清单单独核对。原软件从未记录到的外部文件替换无法仅靠数据库还原。

合并时用较新时间戳的进度和阅读历史。只有旧系统时钟超前且得到新进度确认时，才允许使用校准后的较早历史时间。原备份中该书的进度和历史时间必须都在未来，升级后可合并的进度时间必须严格晚于两者，新的实际打开时间也必须已经回到当前 UTC 或更早。这样迟到的旧书保存不会在回退后占据“上次阅读”。

匹配文献的书签按升级后快照同步，包括删除。若书签 ID 已被未匹配文献占用，会分配新 ID 并报告数量。设置沿用升级后的值，只有匹配的上次阅读文献才恢复自动续读。提交之前逐项核对进度、设置、阅读历史和书签内容与重复数量，同时检查外键、索引行号和库结构。

备份本身可能含有早期版本中断写入留下的错位索引。工具只在尚未发布的输出副本中处理这些异常。在没有所属文献时移除派生的正文行，移除没有对应正文的 FTS 行。若仍有文献和正文，但缺少 FTS 行，就按原行号对这一页重新分词。输出摘要中的 `orphanedTextRows`、`removedFtsRows`、`repairedFtsRows` 分别给出上述数量。原始备份保留所有异常行。修复后检查 FTS5 内部一致性和双向行号，失败时不会发布 `legere.db`。两者都缺失的页面无法凭空补全，需在回退后从可用的 PDF 重新建立索引。

校验成功后，先逐项核对清单，在隔离环境启动 v1.2 并确认其实际数据库路径指向结果副本。原版的 `LEGERE_DATA_DIR` 遇到不可写目录时可能回退到默认目录，因此测试应使用带路径校验的旧版测试构建。确认文献列表、搜索、历史、进度和书签符合预期后，再选择该副本为正式数据目录。保留 v1.3 完整备份和导出，直到清单内的阅读数据也已核对。回到 v1.3 时仍以升级后的完整数据库为基础，回退期间新增记录需要另行合并。

## 从源码构建工具与隔离演练

仅在需要自行编译时，按照 [v1.3 构建说明](https://github.com/PinelliaCSU/legere/blob/v1.3/README.md) 安装依赖、构建前端并配置发行环境。在仓库根目录的 PowerShell 7.2 以上版本中运行以下命令。使用 Cargo 报告的实际路径，兼容自定义 `CARGO_TARGET_DIR`。确认构建成功后，可从上文设置 `$backup` 的步骤开始操作。

```powershell
$ErrorActionPreference = 'Stop'
$tool = $null
& ./scripts/rebuild/release-env.ps1
$build = cargo build --locked --release --features custom-protocol --manifest-path src-tauri/Cargo.toml --example restore_v12 --message-format=json-render-diagnostics
if ($LASTEXITCODE -ne 0) { throw '构建回退工具失败' }
$built = @($build | ForEach-Object { $_ | ConvertFrom-Json } |
    Where-Object { $_.target.name -eq 'restore_v12' -and $_.executable } |
    Select-Object -ExpandProperty executable -Unique)
if ($built.Count -ne 1) { throw '无法确认本次构建的回退工具路径' }
$tool = (Resolve-Path -LiteralPath $built[0]).Path
```

演练所用工具的 SHA-256 见[演练记录](https://github.com/PinelliaCSU/legere/blob/v1.3/docs/rebuild/results/index-restore.json)中的 `executableSha256`。不同构建的摘要可能不同，随包工具请按本地 `SHA256SUMS.txt` 核对。演练工具独立于[索引定时对照](https://github.com/PinelliaCSU/legere/blob/v1.3/docs/rebuild/index.md)使用的测试程序。下面的命令用于开发验证。

```powershell
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib db::upgrade_tests
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib jobs::tests::sqlite_full
pwsh -File scripts/rebuild/index-restore.ps1
```

[迁移测试](https://github.com/PinelliaCSU/legere/blob/v1.3/src-tauri/src/db/upgrade_tests.rs) 从原 [001](https://github.com/PinelliaCSU/legere/blob/v1.3/src-tauri/migrations/001_init.sql) 建库，覆盖仍有 WAL 数据、同名跨库文献、索引错位、任务中断、SQLite 空间耗尽、阅读字段意外变化、备份不匹配、旧进度迟到、非法时间值、已有目标和目标竞争。写满测试仅限制测试连接的 `max_page_count`，不会填满系统卷。另从 001 和 002 构建过渡结构，写入新进度、书签和任务，验证升级后原始备份仍适用。对两个起始版本都在执行 003 途中注入表结构冲突并检查事务回滚。

[CLI 演练脚本](https://github.com/PinelliaCSU/legere/blob/v1.3/scripts/rebuild/index-restore.ps1) 在仓库的 `.tmp/rebuild` 下新建目录，只使用本轮测试生成的数据库。先完成前端生产资源构建。依赖已缓存时可以为脚本添加 `-Offline`。[原始记录](https://github.com/PinelliaCSU/legere/blob/v1.3/docs/rebuild/results/index-restore.json) 包含 release 工具、输入文件和输出文件的 SHA-256、迁移回归结果和两个版本的回退清单摘要。三组输入的文件摘要都保持不变，重复指定同一输出目录时程序拒绝覆盖，首次生成的文件也保持原样。

| 当前结构 | 匹配文献 | 未合并文献 | 合并进度 | 合并书签 | 冲突重排 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 2 | 4 | 1 | 2 | 3 | 0 |
| 3 | 2 | 4 | 1 | 1 | 1 |
| 3，原始索引错位 | 4 | 1 | 2 | 2 | 0 |

三组故意使用不同数据。第一组只有软删除文献未合并。第二组加入源修改、移除和升级后新增三种情况。第三组在原始备份植入错位索引，验证仅在回退副本中移除一条无所属文献的正文和两条孤立的 FTS 记录，补齐一条原文对应的 FTS 记录。书签、进度、历史、文献、库根和设置的摘要均保持不变。
