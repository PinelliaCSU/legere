// 性能相关设置项（v0.13 新增）。值都是纯文本，与 reader-prefs 同一套约定（docs/15）。
//
// 两个键的区别：
//   · perf.idleTextPrefetchPages —— 空闲预取**文本**的页数，真实生效（P2-1，默认 0 关闭）。
//   · perf.preloadDocumentMax     —— 保留历史键。切书时释放旧文档和 worker，常驻数为 0。

export const PERF_IDLE_TEXT_PREFETCH_KEY = "perf.idleTextPrefetchPages";
export const PERF_PRELOAD_DOC_MAX_KEY = "perf.preloadDocumentMax";

/// 空闲预取的上限：再多也是在浪费文本缓存（64 MiB 预算，约 350 页）。
export const IDLE_TEXT_PREFETCH_MAX = 6;
/// 不保留已离开的文献。
export const PRELOAD_DOC_MAX_LIMIT = 0;

function parseCount(raw: string | null | undefined, max: number): number {
  if (raw === null || raw === undefined) return 0;
  const value = Number(raw.replace(/"/g, "").trim());
  if (!Number.isInteger(value) || value <= 0) return 0;
  return Math.min(value, max);
}

export function parseIdleTextPrefetch(raw: string | null | undefined): number {
  return parseCount(raw, IDLE_TEXT_PREFETCH_MAX);
}

/// 与 v1.2 相同，读取旧版配置时忽略非零值。
export function parsePreloadDocMax(raw: string | null | undefined): number {
  return parseCount(raw, PRELOAD_DOC_MAX_LIMIT);
}

/// 点击档位：0（关闭）→ 2 → 4 → 0。与菜单里的一行按钮对应。
export function nextIdleTextPrefetch(current: number): number {
  if (current <= 0) return 2;
  return current >= 4 ? 0 : current + 2;
}

export function formatIdleTextPrefetch(pages: number): string {
  return pages <= 0 ? "关闭" : "+" + pages + " 页";
}
