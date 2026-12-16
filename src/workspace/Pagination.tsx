import type { ReactElement } from "react";

interface PaginationProps {
  label: string;
  offset: number;
  total: number;
  limit: number;
  busy?: boolean;
  compact?: boolean;
  onPage: (offset: number) => void;
}

export function lastOffset(total: number, limit: number): number {
  return Math.floor(Math.max(0, total - 1) / limit) * limit;
}

export function Pagination({ label, offset, total, limit, busy, compact, onPage }: PaginationProps): ReactElement | null {
  if (total <= limit) return null;
  const last = lastOffset(total, limit);
  const page = Math.floor(offset / limit) + 1;
  return (
    <nav className={"lg-pagination" + (compact ? " is-compact" : "")} aria-label={label}>
      {!compact && <button type="button" aria-label="首页" disabled={busy || offset === 0} onClick={() => onPage(0)}>首页</button>}
      <button type="button" aria-label="上一页" disabled={busy || offset === 0}
        onClick={() => onPage(Math.max(0, offset - limit))}>{compact ? "‹" : "上一页"}</button>
      <span aria-live="polite">{page} / {Math.ceil(total / limit)}</span>
      <button type="button" aria-label="下一页" disabled={busy || offset >= last}
        onClick={() => onPage(Math.min(last, offset + limit))}>{compact ? "›" : "下一页"}</button>
      {!compact && <button type="button" aria-label="末页" disabled={busy || offset >= last}
        onClick={() => onPage(last)}>末页</button>}
    </nav>
  );
}
