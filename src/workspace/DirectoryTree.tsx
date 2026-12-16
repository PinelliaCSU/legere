import { useEffect, useState, type ReactElement } from "react";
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
  selected: TreeRow | null;
  onSelect: (row: TreeRow | null) => void;
  onToggle: (row: TreeRow) => void;
}

// 每个已展开节点只请求自己的直接子目录。折叠即释放其子树、分页和请求回调。
export function DirectoryTree(props: DirectoryProps): ReactElement {
  const { parent, revision, rootVersions, selected, expanded, onSelect, onToggle } = props;
  const rootId = parent?.rootId ?? null;
  const path = parent?.path ?? "";
  const depth = parent ? parent.depth + 1 : 0;
  const version = rootVersions.get(rootId) ?? 0;
  const [page, setPage] = useState<DirectoryPageDto>();
  const [offset, setOffset] = useState(0);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    setBusy(true);
    setFailed(false);
    return requests.request({ rootId, path, offset, limit: DIRECTORY_PAGE }, result => {
      const last = lastOffset(result.total, result.limit);
      if (offset > last) { setOffset(last); return; }
      setPage(result);
      setBusy(false);
    }, () => {
      setFailed(true);
      setBusy(false);
    });
  }, [offset, path, rootId, retry, revision, version]);

  const rows = directoryRows(page?.items ?? [], depth, expanded);
  const level: LibraryRowsProps = {
    rows, selected,
    onSelectRow: onSelect,
    onToggleRow: onToggle,
    renderChildren: row => <DirectoryTree {...props} key={row.key} parent={row} />,
    footer: failed
      ? <button className="lg-doc-action" type="button" onClick={() => setRetry(n => n + 1)}>目录读取失败，重试</button>
      : page && page.total > page.limit
        ? <Pagination label={(parent?.name ?? "文献库") + "目录分页"} compact
          busy={busy} offset={page.offset} limit={page.limit} total={page.total} onPage={setOffset} />
        : busy && !page ? <span role="status" className="lg-muted">读取目录…</span> : null,
  };
  if (!parent) {
    return <LibraryTree {...level} totalCount={page?.documents ?? 0} onSelectAll={() => onSelect(null)} />;
  }
  return <ul className="lg-tree-list" aria-busy={busy}><LibraryRows {...level} /></ul>;
}
