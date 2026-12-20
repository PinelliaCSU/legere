import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactElement } from "react";

import { CMD } from "../contracts/cmd";
import { EVT } from "../contracts/evt";
import type { GlobalSearchPageDto, LibraryRootDto } from "../contracts/types";
import { call } from "../core/ipc";
import { affectsSearch, GlobalQuery } from "./global-query";
import { documentLocation } from "./library-roots";
import { Pagination } from "./Pagination";
import { displayTitle } from "./title-clean";
import { useEvent } from "./use-event";
import { WorkspaceDialog } from "./WorkspaceDialog";

interface Props {
  open: boolean;
  onClose: () => void;
  onOpenBook: (id: number, pageNo: number) => void;
}

// Library search can also return tokenized matches. Mark the original text
// only when the literal query is present in the excerpt.
function highlightedSnippet(text: string, query: string) {
  const term = query.trim();
  const start = term ? text.indexOf(term) : -1;
  if (start < 0) return text;
  return <>{text.slice(0, start)}<mark>{term}</mark>{text.slice(start + term.length)}</>;
}

export function GlobalSearch({ open, onClose, onOpenBook }: Props): ReactElement | null {
  const [query, setQuery] = useState("");
  const [page, setPage] = useState<GlobalSearchPageDto | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [request] = useState(() => new GlobalQuery());
  const [roots, setRoots] = useState<ReadonlyMap<number, LibraryRootDto>>(() => new Map());
  const showResults = open && Boolean(page?.items.length);
  const panel = useRef<HTMLUListElement>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!showResults) return;
    let live = true;
    void call(CMD.LIBRARY_ROOT_LIST, {}).then(items => {
      if (live) setRoots(new Map(items.map(item => [item.id, item])));
    }).catch(() => {
      if (live) setRoots(new Map());
    });
    return () => { live = false; };
  }, [showResults]);

  useEvent(EVT.LIBRARY_CHANGED, change => {
    if (!affectsSearch(change, page?.items ?? [], open && busy)) return;
    request.cancel();
    setPage(null);
    setBusy(false);
    setNotice("文献库已变化，请按回车重新检索。");
  });

  useLayoutEffect(() => {
    if (!open) return;
    input.current?.select();
    setBusy(false);
    return () => request.cancel();
  }, [open, request]);

  const run = useCallback(async (offset = 0, snapshot?: string) => {
    setBusy(true);
    setNotice("");
    const result = await request.run(params => call(CMD.SEARCH_GLOBAL, { params }), query, offset, snapshot);
    if (result === null) return;
    setBusy(false);
    if ("error" in result) {
      setPage(null);
      setNotice(result.error);
      return;
    }
    setPage(result.page);
    if (result.refreshed) setNotice("检索结果已更新，已返回首页。");
    if (panel.current) panel.current.scrollTop = 0;
  }, [query, request]);

  if (!open) return null;
  return (
    <WorkspaceDialog label="检索全部文献" onClose={onClose} search>
      <div className="lg-overlay-panel lg-query">
        <input ref={input}
          aria-label="搜索全部文献" placeholder="搜索全部文献（至少 2 个字，回车执行）"
          value={query}
          onChange={event => {
            request.cancel();
            setQuery(event.target.value);
            setBusy(false);
            setPage(null);
            setNotice("");
          }}
          onKeyDown={event => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing && !event.repeat && !busy) {
              event.preventDefault();
              void run();
            }
          }}
        />
        <div className="lg-query-status">
          <span className="lg-muted" role="status">
            {busy ? "正在检索…" : notice + (page === null ? "" : page.totalDocuments === 0
              ? "没有匹配的文献" : "共 " + page.totalDocuments + " 本文献")}
          </span>
          {page && <Pagination label="检索分页" busy={busy} offset={page.offset} limit={page.limit}
            total={page.totalDocuments} onPage={offset => void run(offset, page.snapshot)} />}
        </div>
        <ul ref={panel} className="lg-search-results" aria-busy={busy}>
          {page?.items.map(({ document: book, hitCount, hits }) => (
            <li key={book.id} data-document-id={book.id}>
              <div className="lg-query-book">
                <strong title={documentLocation(roots, book)}>{displayTitle(book.fileName)}</strong>
                <span className="lg-muted">{hitCount} 个命中页</span>
              </div>
              <ul>
                {hits.map(hit => (
                  <li key={hit.pageNo}>
                    <button type="button" title={documentLocation(roots, book)}
                      onClick={() => onOpenBook(book.id, hit.pageNo)}>
                      <span className="lg-query-page">第 {hit.pageNo} 页</span>
                      <span>{highlightedSnippet(hit.snippet, query)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      </div>
    </WorkspaceDialog>
  );
}
