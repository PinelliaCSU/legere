# 查找、缩放和覆盖专项

以下实验调用应用实际模块，分别控制文本来源和渲染完成顺序。Windows 实机延迟、真实 PDF 像素、Chromium 堆和 SQLite 等待另见[桌面](windows.md)、[浏览器](browser.md)和[目录](catalog.md)实测。

## 早期重构的 8 MiB 文本缓存对照

Node 24.24.0，起点为第 1 页。每页 3,000 个汉字，连续两次搜索不同的不存在词，各 5 轮。读取一次代表扫描器向文本提供者取一次，底层解析器是否命中自己的缓存不在本实验范围。单位为次、字节和毫秒中位数，原始时间保留在各组数据。

| 页数 | 版本 | 首轮读取 | 二次读取 | 驻留页数 | 估算字节 | 首轮毫秒 | 二次毫秒 |
|---|---|---:|---:|---:|---:|---:|---:|
| [1,300](results/search-1300-prior.json) | 1.2 | 1,300 | 0 | 1,300 | 7,966,400 | 518.36 | 2.39 |
| 1,300 | 1.3 | 1,300 | 0 | 1,300 | 7,966,400 | 13.03 | 2.30 |
| [1,500](results/search-1500-prior.json) | 1.2 | 1,500 | 1,500 | 1,368 | 8,383,104 | 626.02 | 709.45 |
| 1,500 | 1.3 | 1,500 | 132 | 1,368 | 8,383,104 | 14.22 | 5.04 |

使用相同计费方式，每页固定 128 B，正文按每 UTF-16 单位 2 B，偏移变化每条 64 B。这一组每页均为 6,128 B。旧循环中每次未命中写入都会赶走稍后要读取的页。新版保留已经装入的页，把放不下的页仅用于本次匹配。超长页仍查全文，命中页可能为摘要及定位再次请求原文。对无需改变偏移的连续汉字快路径，直接在引擎中处理整段字符串。包含空白、连字符、大小写展开和代理对的文本仍要建立偏移。纯中文合成样本的加速比不外推至真实解析。

## 六组缩放

在 8,000 × 9,000 pt 单页上，视口 1,300 × 900 CSS px，DPR 2，横纵偏移 3,000 / 4,000，初始倍率 1。每组 60 步，逐步放行相同数量的渲染任务。表中分别是 [v1.2](results/zoom-v12.json) 与 [v1.3](results/zoom-v13-prior.json) 的过程峰值。位图列按调度器实际记账，手势结束后的最后一次精绘单独统计。

| 每步倍率变化 | 每步完成数 | 栅格层 | 挂接图块 | 位图 MiB | 可见区缺失设备像素 |
|---|---:|---:|---:|---:|---:|
| +0.002 | 1 | 61 → 1 | 75 → 12 | 300 → 140 | 0 → 0 |
| +0.001 | 1 | 61 → 1 | 80 → 12 | 320 → 120 | 0 → 0 |
| −0.002 | 1 | 61 → 1 | 80 → 16 | 320 → 160 | 0 → 0 |
| +0.010 | 1 | 33 → 2 | 36 → 24 | 256 → 256 | 2,681,719 → 0 |
| +0.002 | 0 | 1 → 1 | 20 → 12 | 120 → 120 | 0 → 0 |
| +0.002 | 3 | 61 → 1 | 191 → 12 | 764 → 140 | 0 → 0 |

两版在六组任务全部放行并静止后均达到最终比例的精确覆盖。新版六组都没有在途残留，静止后用量 240 或 256 MiB。该探针测的是引用、预算和矩形覆盖，不涉及浏览器实际分配的像素存储、显存或帧率。光栅重用也不改变页面布局比例。

## 碎片覆盖

用 256 条水平和 256 条垂直矩形以及最后两张全覆盖图构造交叉缺口。每次都断言所选集合和顺序与期望完全一致，末张冗余图不能保留。较少碎片时继续直接相减；缺口增长时切换到离散边界上的覆盖检查。详见[实现](../../src/render/coverage.ts)和[各规模的 ABBA 数据](results/coverage-prior.json)。

| 512 条矩形，单位 ms | 第一次 | 第二次 | 第三次 | 第四次 |
|---|---:|---:|---:|---:|
| 重构早期逐块切割 | 243.3278 | 249.3751 | 234.4352 | 257.7649 |
| 最终混合算法 | 2.1405 | 1.3214 | 2.2337 | 1.7601 |

上表的对照是重构中的两种算法，不能写成 v1.2 的实机时间。每种算法 4 次，每次 512 条，短样本的额外循环次数见[脚本](../../scripts/rebuild/coverage-probe.mjs)。

## 复跑

按[基线准备](windows.md)建立独立的 .tmp/rebuild/base。保留开发依赖及锁文件。Node 24 从仓库根目录运行以下命令，命令均已退出 0。旧版缩放不带新版约束参数以完整记录失败，原有超额和缺口均保留。

```powershell
node scripts/rebuild/search-probe.mjs .tmp/rebuild/base . --pages=1300 --rounds=5
node scripts/rebuild/search-probe.mjs .tmp/rebuild/base . --pages=1500 --rounds=5
node scripts/rebuild/zoom-probe.mjs .tmp/rebuild/base
node scripts/rebuild/zoom-probe.mjs . --check
node scripts/rebuild/coverage-probe.mjs
```

## 密集高亮与文字可读性

第 17 版在真实单页密集 PDF 上为四万处匹配保留四万个高亮节点。另用已知文字坐标构造同一行、上下行、部分重叠及旋转，分别核对浅色、深色和纸张主题。[原始四项失败](results/dense-red.json)均是节点或几何复用断言失败。每步跳转和文字坐标也已记下。

[正式实现](../../src/reader/highlight.ts)在 1,024 处及以上分块，原序绘制，只有互不重叠的普通字形共用被动路径。对这份等宽字体 PDF，4 万处命中保持可达，激活第一处时有 627 个节点，其中 313 条被动路径。跳至第二处、第一处、末处和第一处时，每次只移除 3 到 5 个节点。斜排或高度重叠的文字不能任意合并，这个节点数不能外推至其他排版。[普通海报](results/dense-ordinary.json)切换五次都复用 289 个原有节点。

四项在 [100%](results/dense-dpr1.json)、[125%](results/dense-dpr125.json)、[150%](results/dense-dpr15.json)、[200%](results/dense-dpr2.json) 各一次，共 16 项通过。核心测量使用生成的 40,000 字形单页及真实 PDF.js。混排检查采用合成文字几何。检查器在 Canvas 上按产品输出的路径和 CSS 颜色重放，逐点核对字体中心、行间、重叠着色以及当前框内印刷像素，同时检查变换、缩放与文本选取。系统截图比色另见[Windows 合成检查](windows.md)。

复跑时 `$prior` 为 git archive 导出的 [f094f0e](https://github.com/PinelliaCSU/legere/tree/f094f0ef190482f77973cf6935f91f5d4b14e57b) 目录，`$books` 由 [Windows 步骤](windows.md)生成。驱动位于本次源码树，用 `--subject` 指向待测目录。所有浏览器使用新建的临时配置。

```powershell
node scripts/rebuild/browser/run.mjs --subject $prior --samples $books --suite dense --dpr 1.25
foreach ($scale in '1','1.25','1.5','2') {
    node scripts/rebuild/browser/run.mjs --samples $books --suite dense --dpr $scale
}
node scripts/rebuild/browser/compare.mjs --suite dense --baseline $prior --samples $books --rounds 2 --dpr 1.25
```

## 摘要的 UTF-16 边界

源文档、查找和高亮继续使用 UTF-16 半开区间。补充平面汉字或表情占两个码元。检查上下文半径 18 或预览长度 40 时，切点可能落在中间。以两个这种字符包围命中词，两侧各加 17 个普通汉字。旧版返回的摘要以孤立的低代理项开始，以孤立的高代理项结束。列表预览的第 40 个码元也可能只保留字符的前一半。在候选 20 的独立源码副本上两个结果的 `isWellFormed()` 均为 false。修正后均为 true。

[摘要](../../src/reader/search/doc-search.ts)的左右边界最多各多保留一个码元，列表预览则在达到长度上限时最多回退一个码元。命中位置仍是原文的 `[19,20)`。另测字符刚好完整落在预览边界和短文本。见[单元用例](../../src/reader/search/doc-search.test.ts)。

## 开发模式的文件监听

在同一 Windows 工作目录先后加载 [1.2 配置](results/watch-before.json)和 [1.3 配置](results/watch-after.json)。目录中已有大量临时发行构建、实验副本和 Cargo 中间文件。用 [Vite 中间件探针](../../scripts/rebuild/watch-probe.mjs)关闭 HMR，不开放端口。每次独立启动 Node 24.24.0。逐项核对 src 和 public 的递归清单，并等候文件、目录和系统监听计数稳定至少 2 秒。计时从创建开发服务器前开始，单位为 ms。RSS 在最后一次取样时读取。

| 配置 | 首个 ready | 首次观察到输入齐全 | 观察到稳定 | 系统监听数 | .tmp 条目 | Rust target 条目 | 进程 RSS MiB |
|---|---:|---:|---:|---:|---:|---:|---:|
| v1.2 | 298.92 | 6,898.74 | 91,923.30 | 89,246 | 60,627 | 27,588 | 1,369.94 |
| v1.3 | 87.38 | 1,115.55 | 3,149.43 | 1,023 | 0 | 0 | 87.43 |

两侧均覆盖 src 132 项、public 207 项，缺失 0。排除生成物的路径限定在当前项目根内。表中为各一次观测，取样时遍历监听表也有开销。临时目录、机器负载及取样间隔会改变数值。此项只衡量开发环境，不计入桌面应用的启动与内存结果。

首次试验在 ready 后立即取数，[旧配置](results/watch-early.json)当时仅覆盖 src 2 项、public 1 项，新配置也未完成扫描，断言失败。这轮未纳入上表。[回归测试](../../scripts/rebuild/watch-sample.test.mjs)覆盖路径错配、不完整首次事件和计数变化。

```powershell
node scripts/rebuild/watch-probe.mjs .tmp/rebuild/base/vite.config.ts .tmp/rebuild/watch-old.json
node scripts/rebuild/watch-probe.mjs vite.config.ts .tmp/rebuild/watch-new.json
node --test scripts/rebuild/watch-sample.test.mjs
```

## 交付版的 300 页查找

保留[早期原件](results/search-300-initial.json)。[定版重测](results/search-300.json)按 v1.2、v1.3、v1.3、v1.2 的顺序各启一个 Node 进程，使用同一生成器、PDF 摘要和[原始基准](../../scripts/bench/search.mjs)。每个进程交替执行 6 对关闭、开启查找缓存的测试。每次重新解析同一 PDF，三个词依次查找。每个进程先按原脚本取中位数并取整，再按版本取两次结果的中位数，单位 ms。查找缓存开启时首词仍需首次取字。四次计费均为 1,755,750 B，主机忙碌比例 14.1% 至 16.1%。

| 顺序与查询 | 命中 | 关闭缓存 v1.2 | 关闭缓存 v1.3 | 开启缓存 v1.2 | 开启缓存 v1.3 |
|---|---:|---:|---:|---:|---:|
| 1. viewport | 1,136 | 808 | 692.5 | 754 | 683 |
| 2. cache | 1,182 | 86.5 | 34.5 | 2 | 2 |
| 3. range request | 15 | 87 | 36.5 | 1 | 1 |

[等价校验](results/search-equivalence.json)再从第 1、157、300 页各查四次，第四次重复首词。共 10,407 处命中，逐条核对区间、摘要、页序和起点，向前、向后共 20,814 次跳转均与展开数组的相邻目标相符。另检查只为前 60 个结果页生成摘要时的命中区间。

### 内存文本、查找偏移与调度器

以下两组用上文的两次未命中查询、相同计费方式和 8 MiB 上限，每组五遍，保留每次计时。交付版没有扩大容量，1,500 页时保留 1,368 页，共 8,383,104 B。

| 页数 | 版本 | 首轮读取 | 二次读取 | 首轮中位 ms | 二次中位 ms |
|---|---|---:|---:|---:|---:|
| [1,300](results/search-1300.json) | v1.2 | 1,300 | 0 | 770.06 | 2.91 |
| 1,300 | v1.3 | 1,300 | 0 | 7.25 | 2.31 |
| [1,500](results/search-1500.json) | v1.2 | 1,500 | 1,500 | 814.70 | 779.92 |
| 1,500 | v1.3 | 1,500 | 132 | 8.12 | 3.14 |

[连字符与偏移](results/hyphen-v.json)比较第 17 轮和交付版，47,350 组逐页比对相同。三千页的混合语料故意放入孤立代理项，原样保留。最初直接比较两版摘要时发现旧版把末端的 𐐀 切开。随后对全部 2,812 个命中页分别校验旧版按码元切片的结果，以及新版按完整字符得到的期望结果。[探针](../../scripts/rebuild/hyphen-probe.mjs)通过逐码点遍历独立推导期望边界。恰有 183 项修复了旧摘要的截断，命中区间和导航起点全部一致。另用 12,000 页、36,000 处命中对照，完整结果哈希相同，二次只显示 60 条摘要时，取文字的请求从 12,000 次降至 60 次。

[六组缩放](results/zoom-v13.json)逐字段复现上表所有任务和覆盖结果，静止后缺少的最终分辨率像素数均为零。[碎片重测](results/coverage.json)在 512 条交错矩形下的四次逐块切割耗时为 201.1662、199.6501、185.6364、189.2526 ms，混合算法为 1.9118、1.6361、1.5803、1.6269 ms。

### 交付版的两组 Chrome 查找对照

[密集单页与混排](results/dense-abba.json)的 A 为第 17 轮，B 为交付版。DPR 1.25，ABBA 两轮，每个进程执行四项。A 保留了所有 40,000 个节点，16 项均未满足节点或混排复用要求。B 通过 16/16，单页仍命中 40,000 处，使用 627 个高亮节点和 313 条被动路径。首次高亮中位 624.10→323.05 ms，从第一处跳到末处 165.95→109.75 ms，返回 67.80→4.75 ms。四份旧版数据的后续断言失败保留在原件内。

[高频查找](results/frequent-v.json)在同一份交付代码上专门比较命中区间的表示方式。A 是[恢复普通数组的对照](../../scripts/rebuild/browser/unpacked.mjs)，B 使用压缩区间。DPR 1.5，ABBA 一轮，每次均获得 2,268,000 处命中并完成五种跳转。两侧均请求 1,288 个区间，累计响应 49,784,522 B。下表的内存反映探针采样的脚本堆，只用于比较这项改动。

| 12,000 页，各两次中位数 | 普通数组 | 压缩区间 |
|---|---:|---:|
| 首个可见高亮 ms | 44.00 | 40.75 |
| 全部检索 ms | 23,012.65 | 23,421.35 |
| 帧间隔 p95 ms | 8.50 | 8.50 |
| 最长帧间隔 ms | 29.20 | 29.35 |
| 搜索期间采样峰值 MiB | 218.121 | 149.199 |
| 保留结果，回收后 MiB | 138.434 | 64.235 |
| 再翻一页，回收后 MiB | 57.986 | 57.982 |
| 卸载一秒后，回收后 MiB | 4.545 | 4.544 |

压缩区间在这次对照的全量检索多用 408.70 ms，约 1.8%。同页下一处也从 6.85 增至 8.70 ms。保留结果时回收后的占用下降 74.199 MiB。关闭查找后立即回收时两侧仍占 138.319 和 64.135 MiB，再翻一页后才观察到两侧都回落至约 58 MiB。

```powershell
node scripts/rebuild/search-compare.mjs --baseline .tmp/rebuild/base --subject . --rounds 1 --out .tmp/rebuild/search-300-repeat.json
node scripts/rebuild/search-equivalence.mjs .tmp/rebuild/base .
node scripts/rebuild/hyphen-probe.mjs $prior .
node scripts/rebuild/browser/summary.mjs docs/rebuild/results/dense-abba.json
$control = node scripts/rebuild/browser/unpacked.mjs --subject .
node scripts/rebuild/browser/compare.mjs --suite frequent --baseline $control --subject . --samples $books --rounds 1 --dpr 1.5
node scripts/rebuild/browser/summary.mjs docs/rebuild/results/frequent-v.json
```
