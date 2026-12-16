import { useLayoutEffect, useMemo, useState, type ReactElement } from "react";
import { CMD } from "../contracts/cmd";
import type { DirectoryPageDto } from "../contracts/types";
import { call } from "../core/ipc";
import { DirectoryRequests } from "./directory-requests";
import { directoryRows, type TreeRow } from "./library-tree";
import { LibraryRows, LibraryTree, type LibraryRowsProps } from "./LibraryTree";
import { lastOffset, Pagination } from "./Pagination";

const DIRECTORY_PAGE = 50;
const requests = new DirectoryRequests(query => call(CMD.LIBRARY_DIRECTORY, { query }));

interface DirectoryProps {
  parent?: TreeRow;
  revision: number;
  rootVersions: ReadonlyMap<number | null, number>;
  expanded: ReadonlyMap<string, boolean>;
  offsets: ReadonlyMap<string, number>;
  onPage: (key: string, offset: number) => void;
  selected: TreeRow | null;
  onSelect: (row: TreeRow | null) => void;
  onToggle: (row: TreeRow) => void;
}

function below(row: TreeRow, ancestor: TreeRow) {
  return row.rootId === ancestor.rootId && row.path !== ancestor.path &&
    (!ancestor.path || row.path.startsWith(ancestor.path + "/"));
}

// 每个已展开节点只请求自己的直接子目录。折叠后仅保留偏移和展开状态。
export function DirectoryTree(props: DirectoryProps): ReactElement {
  const { parent, revision, rootVersions, selected, expanded, offsets, onPage, onSelect, onToggle } = props;
  const rootId = parent?.rootId ?? null;
  const path = parent?.path ?? "";
  const depth = parent ? parent.depth + 1 : 0;
  const version = rootVersions.get(rootId) ?? 0;
  const [page, setPage] = useState<DirectoryPageDto>();
  const key = parent?.key ?? ""; // 库根列表本身也可翻页。
  const offset = offsets.get(key) ?? 0;
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);

  useLayoutEffect(() => {
    setBusy(true);
    setFailed(false);
    return requests.request({ rootId, path, offset, limit: DIRECTORY_PAGE }, result => {
      const last = lastOffset(result.total, result.limit);
      if (offset > last) { onPage(key, last); return; }
      setPage(result);
      setBusy(false);
    }, () => {
      setFailed(true);
      setBusy(false);
    });
  }, [offset, path, rootId, retry, revision, version, key, onPage]);

  const rows = useMemo(() => directoryRows(page?.items ?? [], depth, expanded), [page, depth, expanded]);
  useLayoutEffect(() => {
    // Only a successfully loaded ancestor page can invalidate this scope.
    // Paging past a selected branch, folding it or deleting its last child
    // falls back to the nearest visible ancestor without reopening it.
    if (!selected || busy || failed || page?.offset !== offset || (parent && !below(selected, parent))) return;
    const branch = rows.find(row => row.key === selected.key || below(selected, row));
    if (!branch) onSelect(parent ?? null);
    else if (branch.key !== selected.key && (!branch.hasChildren || !branch.expanded)) onSelect(branch);
  }, [selected, busy, failed, page, offset, parent, rows, onSelect]);
  const level: LibraryRowsProps = {
    rows, selected,
    onSelectRow: row => {
      onSelect(row);
      if (row.hasChildren && !row.expanded) onToggle(row);
    },
    onToggleRow: row => {
      // Explicit collapse takes effect even while a refresh is pending.
      if (row.expanded && selected && below(selected, row)) onSelect(row);
      onToggle(row);
    },
    renderChildren: row => <DirectoryTree {...props} key={row.key} parent={row} />,
    footer: failed
      ? <button className="lg-doc-action" type="button" onClick={() => setRetry(n => n + 1)}>目录读取失败，重试</button>
      : page && page.total > page.limit
        ? <Pagination label={(parent?.name ?? "文献库") + "目录分页"} compact
          busy={busy} offset={page.offset} limit={page.limit} total={page.total} onPage={next => onPage(key, next)} />
        : busy && !page ? <span role="status" className="lg-muted">读取目录…</span> : null,
  };
  if (!parent) {
    return <LibraryTree {...level} totalCount={page?.documents ?? 0} onSelectAll={() => onSelect(null)} />;
  }
  return <ul className="lg-tree-list" aria-busy={busy}><LibraryRows {...level} /></ul>;
}
