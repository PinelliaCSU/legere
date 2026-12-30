import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";

import { CMD } from "../contracts/cmd";
import { EVT } from "../contracts/evt";
import type { DocumentDto, DocumentFileType, DocumentQuery, LibraryRootDto, PageDto, TextState } from "../contracts/types";
import { call } from "../core/ipc";
import { DirectoryTree } from "./DirectoryTree";
import { IndexPauseButton } from "./IndexStatus";
import { documentLocation, rootLabel } from "./library-roots";
import type { TreeRow } from "./library-tree";
import { lastOffset, Pagination } from "./Pagination";
import { displayTitle } from "./title-clean";
import { useEvent } from "./use-event";

const BOOKS_PER_PAGE = 100;
const TEXT_STATE_TEXT: Record<TextState, string> = {
  pending: "待索引",
  indexing: "索引中",
  indexed: "已索引",
  no_text: "无文本（扫描版）",
  failed: "索引失败",
};

export interface RootDialog {
  kind: "rename" | "replace" | "remove";
  root: LibraryRootDto;
}

interface Props {
  active: boolean;
  revision: number;
  busy: boolean;
  onAdd: () => void;
  onRefresh: () => void;
  onReindex: () => void;
  onDialog: (dialog: RootDialog) => void;
  onOpen: (id: number) => void;
  onStatus: (message: string) => void;
}

export function LibraryBrowser({
  active, revision, busy, onAdd, onRefresh, onReindex, onDialog, onOpen, onStatus,
}: Props): ReactElement | null {
  const [roots, setRoots] = useState<LibraryRootDto[]>([]);
  const rootById = useMemo(() => new Map(roots.map(root => [root.id, root])), [roots]);
  const previousPaths = useRef(new Map<number, string>());
  const [expanded, setExpanded] = useState<ReadonlyMap<string, boolean>>(new Map());
  // Keep only nonzero cursors across routes. Each tree page and its requests
  // are still released when a branch closes or the library is hidden.
  const [directoryOffsets, setDirectoryOffsets] = useState<ReadonlyMap<string, number>>(new Map());
  const changeDirectoryPage = useCallback((key: string, next: number) => {
    setDirectoryOffsets(previous => {
      if ((previous.get(key) ?? 0) === next) return previous;
      const offsets = new Map(previous);
      if (next) offsets.set(key, next);
      else offsets.delete(key);
      return offsets;
    });
  }, []);
  const [selected, setSelected] = useState<TreeRow | null>(null);
  const [input, setInput] = useState("");
  const [filter, setFilter] = useState("");
  const [fileType, setFileType] = useState<DocumentFileType | "">("");
  const [offset, setOffset] = useState(0);
  const [rootVersions, setRootVersions] = useState<ReadonlyMap<number | null, number>>(new Map());
  const [allRoots, setAllRoots] = useState(0);
  const [bookVersion, setBookVersion] = useState(0);
  const scheduled = useRef<number | null>(null);
  const dirty = useRef(new Set<number | null>());
  const booksDirty = useRef(false);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const query = useMemo<DocumentQuery>(() => ({
    text: filter || undefined,
    rootIds: selected ? [selected.rootId] : undefined,
    folder: selected?.path || undefined,
    fileType: fileType || undefined,
    sort: "name", order: "asc", offset, limit: BOOKS_PER_PAGE,
  }), [filter, selected, fileType, offset]);
  const [result, setResult] = useState<{ query: DocumentQuery; page: PageDto<DocumentDto> }>();
  const page = result?.query === query ? result.page : null;
  const visibleIds = useMemo(() => new Set(page?.items.map(doc => doc.id)), [page]);
  const scopeVersion = rootVersions.get(selected?.rootId ?? null) ?? 0;
  const rootVersion = rootVersions.get(null) ?? 0;

  const schedule = useCallback(() => {
    if (scheduled.current !== null) return;
    scheduled.current = window.setTimeout(() => {
      scheduled.current = null;
      const keys = [...dirty.current];
      dirty.current.clear();
      if (keys.includes(null)) setAllRoots(v => v + 1);
      if (keys.length > 0) {
        setRootVersions(previous => {
          const next = new Map(previous);
          for (const key of new Set([null, ...keys])) next.set(key, (next.get(key) ?? 0) + 1);
          return next;
        });
      }
      if (booksDirty.current) setBookVersion(v => v + 1);
      booksDirty.current = false;
    }, 250);
  }, []);

  useEvent(EVT.LIBRARY_CHANGED, event => {
    dirty.current.add(event.rootId);
    schedule();
  }, active);
  useEvent(EVT.INDEX_JOB_FINISHED, event => {
    // 后台标题可能使此前未显示的文献进入过滤结果；无过滤词时只刷新受影响的一页。
    if (!visibleIds.has(event.documentId) && !filter) return;
    booksDirty.current = true;
    schedule();
  }, active);
  // The owning process consumes the individual job events. A peer reports
  // changed totals only, including the last snapshot before taking over.
  const wasExternal = useRef(false);
  useEvent(EVT.INDEX_PROGRESS, event => {
    const external = event.workerOwner === "external";
    if (!external && !wasExternal.current) return;
    wasExternal.current = external;
    booksDirty.current = true;
    schedule();
  }, active);
  useEffect(() => () => {
    if (scheduled.current !== null) window.clearTimeout(scheduled.current);
    scheduled.current = null;
    dirty.current.clear();
    booksDirty.current = false;
  }, [active]);

  useEffect(() => {
    if (!active || input.trim() === filter) return;
    const timer = window.setTimeout(() => {
      setFilter(input.trim());
      setOffset(0);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [active, filter, input]);

  useEffect(() => {
    if (!active) return;
    let live = true;
    void call(CMD.LIBRARY_ROOT_LIST, {}).then(items => {
      if (!live) return;
      const incoming = new Map(items.map(root => [root.id, root.path]));
      const stale = new Set<number>();
      for (const [id, path] of previousPaths.current) if (incoming.get(id) !== path) stale.add(id);
      previousPaths.current = incoming;
      if (stale.size > 0) {
        const keep = ([key]: [string, unknown]) => !key || !stale.has(Number(key.split(":", 1)[0]));
        setExpanded(previous => new Map([...previous].filter(keep)));
        setDirectoryOffsets(previous => new Map([...previous].filter(keep)));
      }
      setRoots(items);
      setSelected(current => {
        if (!current || stale.has(current.rootId)) return null;
        const root = items.find(item => item.id === current.rootId);
        if (!root) return null;
        if (!current.path && rootLabel(root) !== current.name) return { ...current, name: rootLabel(root) };
        return current;
      });
    }).catch(() => { if (live) onStatus("文献库列表读取失败，请刷新重试"); });
    return () => { live = false; };
  }, [active, revision, rootVersion, onStatus]);

  useEffect(() => { if (selected === null) setOffset(0); }, [selected]);

  useEffect(() => {
    if (!active) return;
    let live = true;
    setFailed(false);
    setLoading(true);
    void call(CMD.DOCUMENT_LIST, { query }).then(next => {
      if (!live) return;
      const last = lastOffset(next.total, next.limit);
      if (query.offset > last) { setOffset(last); return; }
      setResult({ query, page: next });
      setLoading(false);
    }).catch(() => {
      if (live) { setLoading(false); setFailed(true); }
    });
    return () => { live = false; };
  }, [active, query, revision, allRoots, scopeVersion, bookVersion]);

  const expand = (row: TreeRow, open: boolean) => {
    setExpanded(previous => new Map(previous).set(row.key, open));
  };
  const select = useCallback((row: TreeRow | null) => {
    setOffset(0);
    setSelected(row);
  }, []);

  if (!active) return null;
  const total = page?.total ?? 0;
  const waiting = loading || filter !== input.trim();
  const filtered = Boolean(filter || fileType);
  return (
    <section className="lg-library">
      <div className="lg-library-toolbar">
        <button type="button" data-add-root="" className="lg-btn" onClick={onAdd} disabled={busy}>添加文献库</button>
        <button type="button" className="lg-btn" onClick={onReindex} disabled={busy}>重建索引</button>
        <IndexPauseButton onStatus={onStatus} />
        <button type="button" className="lg-btn" onClick={onRefresh} disabled={busy}>刷新</button>
        <input className="lg-filter" type="search" value={input} placeholder="按文件名或标题过滤" aria-label="按文件名或标题过滤"
          onChange={event => setInput(event.target.value)}
          onKeyDown={event => { if (!event.nativeEvent.isComposing && event.key === "Escape") setInput(""); }} />
        <select className="lg-file-type-filter" aria-label="按文件类型筛选" value={fileType}
          onChange={event => {
            setFileType(event.target.value as DocumentFileType | "");
            setOffset(0);
          }}>
          <option value="">全部类型</option>
          <option value="pdf">PDF</option>
          <option value="markdown">Markdown</option>
          <option value="txt">TXT</option>
        </select>
        <span className="lg-muted">{waiting ? "读取中…" : (filtered ? "匹配 " : "") + total + " 本"}</span>
      </div>
      <section className="lg-roots" aria-label="文献库">
        <header className="lg-roots-head">
          <h2>文献库</h2>
          <span className="lg-muted">{roots.length} 个</span>
        </header>
        {roots.length === 0 ? (
          <p className="lg-muted lg-roots-empty">还没有文献库</p>
        ) : (
          <ul className="lg-root-list">
            {roots.map(root => (
              <li key={root.id}>
                <span className="lg-root-name" title={root.path}>{rootLabel(root)}</span>
                <span className="lg-root-path" title={root.path}>{root.path}</span>
                <span className="lg-root-actions">
                  <button type="button" className="lg-doc-action" disabled={busy} onClick={() => onDialog({ kind: "rename", root })}>更改</button>
                  <button type="button" className="lg-doc-action" disabled={busy} onClick={() => onDialog({ kind: "replace", root })}>替换</button>
                  <button type="button" className="lg-doc-action" disabled={busy} onClick={() => onDialog({ kind: "remove", root })}>移除</button>
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
      <div className="lg-library-body">
        <DirectoryTree revision={revision + allRoots} rootVersions={rootVersions} expanded={expanded}
          offsets={directoryOffsets} onPage={changeDirectoryPage}
          selected={selected} onSelect={select} onToggle={row => expand(row, !row.expanded)} />
        <section className="lg-library-list" aria-busy={waiting}>
          <div className="lg-library-list-head">
            <h2 title={selected?.path}>{selected?.name ?? "全部文献"}</h2>
            <span className="lg-muted">{total} 本</span>
            <Pagination label="文献分页" busy={waiting} offset={offset} limit={BOOKS_PER_PAGE}
              total={total} onPage={setOffset} />
          </div>
          {failed && (
            <button type="button" className="lg-doc-action" onClick={() => setBookVersion(v => v + 1)}>
              文献列表读取失败，点击重试
            </button>
          )}
          {!waiting && !failed && total === 0 ? (
            <p className="lg-library-empty">
              {filtered ? "没有匹配的文献" : selected ? "这个文件夹里没有文献" : "还没有文献，先添加文献库"}
            </p>
          ) : (
            <ul className="lg-doc-list" aria-label="文献列表"
              key={JSON.stringify([selected?.key, filter, fileType, offset])}>
              {page?.items.map(doc => (
                <li key={doc.id}>
                  <button type="button" data-document-id={doc.id} onClick={() => onOpen(doc.id)}
                    title={documentLocation(rootById, doc)}>
                    <span className="lg-doc-title">{displayTitle(doc.fileName)}</span>
                    <span className="lg-doc-meta">{doc.pageCount !== null ? doc.pageCount + " 页" : "页数未知"}</span>
                    <span className="lg-doc-meta">{TEXT_STATE_TEXT[doc.textState]}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </section>
  );
}
