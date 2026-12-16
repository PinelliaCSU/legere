// 文献库文件夹树（v0.11 需求 2 的呈现层）。
//
// 纯展示：目录行只表示当前已展开并取到的一层，这里只管渲染与回调，
// 因此可以在 node 环境直接 SSR 断言（见 LibraryTree.test.tsx）。

import type { ReactElement, ReactNode } from "react";

import type { TreeRow } from "./library-tree";

export interface LibraryTreeProps {
  rows: readonly TreeRow[];
  /// 「全部文献」行的计数。
  totalCount: number;
  selected: { rootId: number; path: string } | null;
  onSelectAll: () => void;
  onSelectRow: (row: TreeRow) => void;
  onToggleRow: (row: TreeRow) => void;
  renderChildren?: (row: TreeRow) => ReactNode;
  footer?: ReactNode;
}

export function LibraryTree({
  rows,
  totalCount,
  selected,
  onSelectAll,
  onSelectRow,
  onToggleRow,
  renderChildren,
  footer,
}: LibraryTreeProps): ReactElement {
  return (
    <aside className="lg-tree" aria-label="文件夹">
      <h2 className="lg-tree-head">文件夹</h2>
      <ul className="lg-tree-list">
        <li>
          <button
            type="button"
            className={"lg-tree-row" + (selected === null ? " is-active" : "")}
            onClick={onSelectAll}
          >
            <span className="lg-tree-caret" aria-hidden="true" />
            <span className="lg-tree-name">全部文献</span>
            <span className="lg-tree-count">{totalCount}</span>
          </button>
        </li>
        <LibraryRows rows={rows} selected={selected} onSelectRow={onSelectRow}
          onToggleRow={onToggleRow} renderChildren={renderChildren} footer={footer} />
      </ul>
    </aside>
  );
}

export type LibraryRowsProps = Omit<LibraryTreeProps, "totalCount" | "onSelectAll">;

export function LibraryRows({ rows, selected, onSelectRow, onToggleRow, renderChildren, footer }: LibraryRowsProps): ReactElement {
  return (
    <>
      {rows.map(row => {
        const active = selected !== null && selected.rootId === row.rootId && selected.path === row.path;
        return (
          <li key={row.key}>
            <button type="button" data-folder-row="" data-depth={row.depth}
              className={"lg-tree-row" + (active ? " is-active" : "")}
              aria-expanded={row.hasChildren ? row.expanded : undefined}
              aria-current={active ? "true" : undefined}
              style={{ paddingLeft: 8 + Math.min(9, row.depth) * 12 }}
              title={row.path || row.name} onClick={() => onSelectRow(row)}
              onKeyDown={event => {
                if (row.hasChildren && event.key === (row.expanded ? "ArrowLeft" : "ArrowRight")) {
                  event.preventDefault();
                  onToggleRow(row);
                }
              }}>
              <span className="lg-tree-caret" aria-hidden="true" onClick={event => {
                if (!row.hasChildren) return;
                event.stopPropagation();
                onToggleRow(row);
              }}>
                {row.hasChildren ? (row.expanded ? "▾" : "▸") : ""}
              </span>
              <span className="lg-tree-name">{row.name}</span>
              <span className="lg-tree-count">{row.docCount}</span>
            </button>
            {row.expanded && row.hasChildren && renderChildren?.(row)}
          </li>
        );
      })}
      {footer && <li>{footer}</li>}
    </>
  );
}
