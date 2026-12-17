# 大图连续区间的对照方法

S8、P2、P4 都是 v1.3 的候选实现。每份记录中的 A 对应命令行 `--baseline`，B 对应 `--subject`。用 `releases.A` 和 `releases.B` 确认可执行文件。旧版 v1.2 的端到端对照另见 [Windows 验证](windows.md)。

| 代号 | 前端快照 | 单个连续区间的首段 | 后续完整段并发 | 35 MP 样本预计请求数 |
| --- | --- | --- | --- | ---: |
| S8 | 14 | 8 MiB | 串行，每段 8 MiB | 7 |
| P2 | 15 | 8 MiB | 2 个，每段 4 MiB | 10 |
| P4 | 15b | 8 MiB | 4 个，每段 2 MiB | 16 |

三者均先探测文件开头 256 KiB，PDF.js 请求粒度为 16 KiB。上表的 8 MiB 指另一个**连续大区间**的第一段。P2、P4 仅对超过四个 8 MiB 窗口的请求切换策略。每当一个响应体处理完成，这一路就可以继续取下一段，结果按原始偏移写入同一份缓冲区。一个区间只共享一次重试。若版本变化或重试耗尽，取消其他段，等全部响应结束后再释放额度。引擎收到的仍是一个连续可转移的 `ArrayBuffer`。

`extra/raw-35mp.pdf` 为 5000 × 7000 的未压缩灰度扫描页。文件 35,000,682 字节，SHA-256 为 `62625f9292524ad7306085ee4e7a31d65cdd569b01cce9bd64c7c8bf51e3d1f4`。正常请求先后取文件头 262,144 字节和文件尾 4,458 字节。中间区间为 `[262144, 34996224)`，最后一段长 1,179,648 字节。无错误时，三种配置传输的总字节应相同。实际区间边界由 PDF.js 和文件布局决定。

8 MiB 限制的是在途分段响应总额。最终拼接结果、Rust 文件缓存、WebView 复制、PDF.js 内部对象和图像解码缓冲需要单独观测。同一文件句柄读取时仍要串行定位。并发可能让原生读取和 WebView 传输重叠，也会增加请求数。比较首块、精绘、请求数和内存峰值，同时保留负载异常的样本。

## 实测和选择

本次选择 **P4**。[两轮 ABBA 原始记录](results/raw-p2-p4.json) 包含 8 个独立进程，A 为 P2，B 为 P4。各有 4 次通过。下表取每次时间或采样峰值的中位数。两组每次传输均为 35,000,682 字节，原生响应保留量峰值均为 8 MiB。

| 指标 | P2 | P4 |
| --- | ---: | ---: |
| 首块 | 671.85 ms | 659.40 ms |
| 精绘 | 839.05 ms | 809.40 ms |
| 请求数 | 10 | 16 |
| 主程序工作集峰值 | 69.50 MiB | 67.34 MiB |
| WebView2 进程族工作集峰值 | 1553.16 MiB | 1550.92 MiB |
| 返家后主程序工作集末次采样 | 50.04 MiB | 51.39 MiB |
| 返家后 WebView2 工作集末次采样 | 963.54 MiB | 907.18 MiB |

P4 多出 6 个请求，首块和精绘的中位数分别提前 12.45 和 29.65 ms。第一轮的首个 P2 样本整机 CPU 忙碌比例为 67.7%，其他 7 次为 19.9% 至 32.5%。该样本已计入统计。四次中 WebView2 工作集最高值分别为 1584.64 与 1585.64 MiB。工作集采样有共享内存重复计数的可能，短时变化也可能漏采。样本量小、整机负载有差异，不据此推断其他设备或其他 PDF 都会提速或节省内存。

## 复现候选

在独立实验源码副本中核对 [range-source.ts](../../src/pdf-engine/range-source.ts) 的 SHA-256，编码为 UTF-8，换行为 LF。

| 代号 | 源文件 SHA-256 |
| --- | --- |
| S8 | `76f73fdf56df505d4c9451c1b39e5e6bbb68fda1667b141bd9b7ac477646e79d` |
| P2 | `bbd5a428697d6b270226ef726369edaabab8c62a92905e8815451c6ceda04cfa` |
| P4 | `9939c58d3f6f1eb3f37a13bc108e6bdbc709fd4d412fc1f000f0cc47b00e7e77` |

1. P2 与 P4 的差别只有 `CONTIGUOUS_LANES` 取 2 或 4。复现 S8 时从 P2 副本使用[对照补丁](results/range-p2-to-s8.patch)。已在隔离副本验证正向、反向应用后的文件哈希。设置并发数为 1 仍会留下新的调度路径，不能复现原版串行代码。
2. 在 P2 副本根目录执行 `git apply --check --unidiff-zero docs/rebuild/results/range-p2-to-s8.patch`，检查通过再执行相同命令去掉 `--check`。反向恢复 P2 使用 `--reverse`。这个补丁只改实验副本的传输文件，S8 没有导出新测试所用的并发常量。各版本的正式构建和验收始终保留本次交付的完整测试。
3. 分开构建三个带隔离标记的测试程序，保持其余代码、依赖、样本、显示缩放和 WebView 配置相同。下例假定已经按 [Windows 验证](windows.md) 准备好样本和测试程序，文件名为示例。每组重新启动进程，顺序为 ABBA 重复两轮。

```powershell
node scripts/rebuild/desktop-compare.mjs --tuning --memory --scenario raw --rounds 2 --samples .tmp/rebuild/desktop-pdfs --baseline .tmp/rebuild/S8.exe --subject .tmp/rebuild/P2.exe --out .tmp/rebuild/raw-s8-p2.json
node scripts/rebuild/desktop-compare.mjs --tuning --memory --scenario raw --rounds 2 --samples .tmp/rebuild/desktop-pdfs --baseline .tmp/rebuild/P2.exe --subject .tmp/rebuild/P4.exe --out .tmp/rebuild/raw-p2-p4.json
```
