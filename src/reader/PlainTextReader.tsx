import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement } from "react";
import type { DocumentSourceDto } from "../contracts/types";
import { CMD } from "../contracts/cmd";
import { call } from "../core/ipc";
import { useTheme } from "../theme/ThemeProvider";
import { readerToneClass } from "../theme/theme-prefs";
import { displayTitle } from "../workspace/title-clean";
import { BookmarkDrawer } from "./BookmarkDrawer";
import { ReadingHistory } from "./ReadingHistory";
import { ProgressWriter, type ReadingPosition } from "./progress";
import type { ReaderViewProps } from "./ReaderView";
import { clampPage, type TextBook } from "./session";
import { searchTextPages, textHighlights } from "./plain-text-search";
import { ReaderBack, ReaderDock, ReaderJump, ReaderMenu, ReaderProgress, ReaderZoom, useReaderMenu } from "./ReaderControls";
import { useReaderFeedback } from "./reader-feedback";
import { SearchPanel } from "./search/SearchPanel";
import { stepOccurrence, type SearchCursor } from "./search/doc-search";
import { summarizeHits, type PackedHit } from "./search/packed-hits";
import { formatScale, scaleFromWheel, scaleStep } from "./zoom";

const textScale = (scale: number) => Math.max(0.75, Math.min(2, Number.isFinite(scale) ? scale : 1));
export function PlainTextReader({ book, ...props }: ReaderViewProps & { book: TextBook }): ReactElement {
  const [attempt, setAttempt] = useState(0);
  return <TextSession key={attempt} {...props} source={book.textSource}
    initialProgress={attempt === 0 ? book.progressRequest : undefined}
    onRetry={() => setAttempt(n => n + 1)} />;
}

function TextSession({ source, documentId, initialPage, initialProgress, readProgress, onProgress, onExit, onOpenBook, onRetry }:
  ReaderViewProps & { source: DocumentSourceDto; initialProgress?: TextBook["progressRequest"]; onRetry: () => void }): ReactElement {
  const [pages, setPages] = useState<string[] | null>(null);
  const [error, setError] = useState("");
  const [progressError, setProgressError] = useState("");
  const [page, setPage] = useState(1);
  const [scale, setScale] = useState(1);
  const [bookmarks, setBookmarks] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [submitted, setSubmitted] = useState("");
  const [hits, setHits] = useState<PackedHit[]>([]);
  const [hit, setHit] = useState<SearchCursor | null>(null);
  const [compact, setCompact] = useState(false);
  const markdown = /\.md$/i.test(source.fileName);
  const [preview, setPreview] = useState<typeof import("./MarkdownPreview") | null>(null);
  const MarkdownPreview = preview?.MarkdownPreview;
  const [sourceMode, setSourceMode] = useState(false);
  // Locate occurrences against the exact indexed source. Searching Markdown
  // switches to the raw view so markup offsets can always be highlighted.
  const showSource = !markdown || sourceMode || hit !== null;
  const scroll = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const menu = useReaderMenu(host);
  const { open: menuOpen, close: closeMenu, dismiss: dismissMenu } = menu;
  const { notice, showNotice, fullscreen, toggleFullscreen } = useReaderFeedback();
  const restoreRatio = useRef(0);
  const position = useRef<ReadingPosition | null>(null);
  const protect = useRef(false);
  const writer = useMemo(() => new ProgressWriter(), []);
  const { theme, pageTone } = useTheme();

  useEffect(() => {
    let live = true;
    let failed = false;
    const progress = (initialProgress ?? readProgress?.(documentId) ?? call(CMD.PROGRESS_GET, { documentId }))
      .catch(() => { failed = true; return null; });
    void Promise.all([
      call(CMD.DOCUMENT_TEXT, { id: documentId }),
      initialPage === undefined ? progress : Promise.resolve(null),
      markdown ? import("./MarkdownPreview") : null,
    ]).then(([text, saved, previewModule]) => {
      if (!live) return;
      if (!text.length) throw new Error("无法确定文本分页");
      const target = clampPage(initialPage ?? saved?.pageNo ?? 1, text.length);
      const zoom = textScale(saved?.zoom ?? 1);
      restoreRatio.current = initialPage === undefined && saved?.pageNo === target
        ? Math.max(0, Math.min(1, saved?.scrollRatio || 0)) : 0;
      protect.current = failed && initialPage === undefined;
      setProgressError(protect.current ? "上次阅读进度读取失败，翻页前保留原记录。" : "");
      position.current = { pageNo: target, scrollRatio: restoreRatio.current, zoom, mode: "single" };
      setPage(target);
      setScale(zoom);
      setPreview(previewModule);
      setPages(text);
      void call(CMD.DOCUMENT_TOUCH_OPENED, { id: documentId }).catch(() => undefined);
    }).catch(err => { if (live) setError(err?.message ?? "读取文本失败"); });
    return () => { live = false; };
  }, [documentId, initialPage, initialProgress, markdown, readProgress]);

  const save = useCallback(() => {
    if (!position.current || protect.current) return;
    void writer.save({ ...position.current }, onProgress, failed => setProgressError(failed ? "保存阅读进度失败，将自动重试。" : ""));
  }, [onProgress, writer]);
  useEffect(() => {
    const timer = window.setInterval(save, 1000);
    window.addEventListener("pagehide", save);
    return () => { window.clearInterval(timer); window.removeEventListener("pagehide", save); save(); };
  }, [save]);

  // Store a position within a logical page, not within a particular font layout.
  useLayoutEffect(() => {
    if (!pages || !scroll.current) return;
    const el = scroll.current;
    el.scrollTop = restoreRatio.current * Math.max(0, el.scrollHeight - el.clientHeight);
    position.current = { pageNo: page, scrollRatio: restoreRatio.current, zoom: scale, mode: "single" };
  }, [pages, page, scale, showSource, searchOpen, compact]);

  const rememberScroll = () => {
    const el = scroll.current;
    if (!el || !position.current) return;
    const max = el.scrollHeight - el.clientHeight;
    position.current.scrollRatio = max > 0 ? el.scrollTop / max : 0;
    restoreRatio.current = position.current.scrollRatio;
  };

  const go = useCallback((target: number) => {
    if (!pages) return;
    target = clampPage(target, pages.length);
    if (target === page) return;
    protect.current = false;
    setProgressError("");
    restoreRatio.current = 0;
    position.current = { pageNo: target, scrollRatio: 0, zoom: scale, mode: "single" };
    setPage(target);
  }, [pages, page, scale]);

  const resetSearch = useCallback(() => {
    setHits([]);
    setHit(null);
    setSubmitted("");
  }, []);
  const openSearch = useCallback(() => {
    dismissMenu();
    setBookmarks(false);
    setSearchOpen(true);
    const input = host.current?.querySelector<HTMLInputElement>(".lg-docsearch input");
    input?.focus({ preventScroll: true });
    input?.select();
  }, [dismissMenu]);
  const closeSearch = useCallback(() => {
    resetSearch();
    setSearchOpen(false);
    setCompact(false);
    scroll.current?.focus({ preventScroll: true });
  }, [resetSearch]);
  const toggleBookmarks = useCallback(() => {
    dismissMenu();
    if (searchOpen) closeSearch();
    setBookmarks(value => !value);
  }, [closeSearch, dismissMenu, searchOpen]);

  const selectHit = (cursor: SearchCursor) => {
    setHit(cursor);
    go(cursor.pageNo);
  };
  const search = () => {
    const term = query.trim();
    if (!pages || !term) return;
    const found = searchTextPages(pages, term);
    const first = found.find(result => result.pageNo >= page) ?? found[0];
    setHits(found);
    setSubmitted(term);
    if (first) selectHit({ pageNo: first.pageNo, rangeIndex: 0 });
    else setHit(null);
  };
  const readPageText = useCallback(async (pageNo: number) => pages?.[pageNo - 1] ?? "", [pages]);

  useLayoutEffect(() => {
    if (hit?.pageNo === page) scroll.current?.querySelector("[data-text-current]")?.scrollIntoView({ block: "center" });
  }, [hit, page, showSource, compact, submitted]);

  const applyScale = useCallback((value: number) => {
    const next = textScale(value);
    setScale(next);
    showNotice(formatScale(next));
  }, [showNotice]);

  useEffect(() => {
    const reader = host.current;
    if (!reader) return;
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      if (pages && !(event.target instanceof Element && event.target.closest(".lg-docsearch"))) {
        applyScale(scaleFromWheel(scale, event.deltaY, event.deltaMode));
      }
    };
    reader.addEventListener("wheel", wheel, { passive: false });
    return () => reader.removeEventListener("wheel", wheel);
  }, [applyScale, pages, scale]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      const target = e.target;
      const typing = target instanceof HTMLElement && (target.matches("input, textarea, select") || target.isContentEditable);
      if (e.ctrlKey || e.metaKey) {
        if (e.key.toLowerCase() === "f") {
          e.preventDefault();
          openSearch();
          return;
        }
        if (typing || !pages) return;
        if (["+", "=", "-", "0"].includes(e.key)) e.preventDefault();
      } else {
        if (e.key === "Escape") {
          e.preventDefault();
          if (searchOpen) closeSearch();
          else if (bookmarks) setBookmarks(false);
          else if (menuOpen) closeMenu();
          else { save(); onExit(); }
          return;
        }
        if (typing || !pages || (target instanceof Element && target.closest(".lg-docsearch"))) return;
        if (["ArrowRight", "ArrowLeft", "PageDown", "PageUp"].includes(e.key)) {
          e.preventDefault();
          go(page + (e.key === "ArrowRight" || e.key === "PageDown" ? 1 : -1));
        }
        if ((e.key === " " || e.code === "Space") && !(target instanceof Element && target.closest("button, summary"))) {
          e.preventDefault();
          go(page + (e.shiftKey ? -1 : 1));
        }
        if (e.key.toLowerCase() === "b") toggleBookmarks();
        if (e.key === "F11") {
          e.preventDefault();
          void toggleFullscreen();
        }
      }
      if (e.key === "+" || e.key === "=") applyScale(scaleStep(scale, 1));
      if (e.key === "-") applyScale(scaleStep(scale, -1));
      if (e.key === "0") applyScale(1);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [applyScale, bookmarks, closeMenu, closeSearch, go, menuOpen, onExit, openSearch, page, pages,
    save, scale, searchOpen, toggleBookmarks, toggleFullscreen]);

  const text = pages?.[page - 1] ?? "";
  const { hitCount, ordinal } = useMemo(() => summarizeHits(hits, hit), [hits, hit]);
  const currentResult = useMemo(() => hits.find(result => result.pageNo === page), [hits, page]);
  const activeIndex = hit?.pageNo === page ? hit.rangeIndex : undefined;
  const rendered = useMemo(() => {
    if (!currentResult) return text;
    const items: (string | ReactElement)[] = [];
    let previous = 0;
    for (const { start, end, index } of textHighlights(currentResult.ranges, activeIndex)) {
      items.push(text.slice(previous, start), <mark key={start} data-text-current={activeIndex === index ? "" : undefined}>{text.slice(start, end)}</mark>);
      previous = end;
    }
    items.push(text.slice(previous));
    return items;
  }, [text, currentResult, activeIndex]);
  const exit = () => { save(); onExit(); };

  return <div ref={host}
    className={"lg-reader lg-plain-reader" + (searchOpen && !compact ? " has-find-panel " : " ") + readerToneClass(theme, pageTone)}
    aria-label={displayTitle(source.fileName)}>
    <ReaderBack onExit={exit} />
    <ReadingHistory currentId={documentId} onOpen={id => { save(); onOpenBook(id); }} />
    {searchOpen && <SearchPanel query={query} submitted={submitted} compact={compact} searching={false} failed={false}
      placeholder={markdown ? "搜索 Markdown 原文" : undefined}
      hits={hits} active={hit} count={hitCount} ordinal={ordinal} readPageText={readPageText}
      onQuery={value => { resetSearch(); setQuery(value); }} onSubmit={search}
      onStep={direction => { if (hit) selectHit(stepOccurrence(hits, hit, direction)); }} onSelect={selectHit}
      onToggle={() => setCompact(value => !value)} onClose={closeSearch} />}
    {progressError && <p className="lg-plain-warning" role="status">{progressError}</p>}
    {!pages && !error && <p className="lg-reader-status" role="status">正在读取文本…</p>}
    {error && <div className="lg-reader-status lg-reader-failed" role="alert">
      <p>{error}</p><button type="button" className="lg-btn" onClick={onRetry}>重试</button>
      <button type="button" className="lg-btn" onClick={exit}>返回主页</button>
    </div>}
    {pages && <>
      <div ref={scroll} className="lg-plain-scroll" onScroll={rememberScroll} tabIndex={0}>
        <article className="lg-plain-paper" aria-label={`文本第 ${page} 页`}>
          {showSource
            ? <pre className="lg-plain-body" style={{ fontSize: `${scale * 18}px` }}>{text.length ? rendered : "（空文本）"}</pre>
            : MarkdownPreview && <MarkdownPreview text={text} scale={scale} />}
        </article>
      </div>
      <ReaderDock page={page} pageCount={pages.length} menuOpen={menuOpen} onPage={go}
        onOpenJump={menu.openJump} onToggleMenu={menu.toggle} />
      <ReaderProgress page={page} pageCount={pages.length} />
      {menuOpen && <ReaderMenu panelRef={menu.panelRef} atPointer={menu.atPointer}>
        <ReaderZoom scale={scale} onStep={direction => applyScale(scaleStep(scale, direction))} onReset={() => applyScale(1)} />
        <ReaderJump inputRef={menu.inputRef} draft={menu.draft} pageCount={pages.length} onPage={go} onClose={closeMenu} />
        <button type="button" role="menuitem" className="lg-reader-menu-item" title="在本文中搜索（Ctrl+F）"
          onClick={openSearch}>搜索<kbd>Ctrl F</kbd></button>
        <button type="button" role="menuitem" className="lg-reader-menu-item"
          onClick={toggleBookmarks}>书签<kbd>B</kbd></button>
        {markdown && <button type="button" role="menuitem" className="lg-reader-menu-item"
          onClick={() => {
            if (showSource) resetSearch();
            setSourceMode(!showSource);
            closeMenu();
          }}>{showSource ? "显示预览" : "查看原文"}</button>}
        <button type="button" role="menuitem" className="lg-reader-menu-item" onClick={() => void toggleFullscreen()}>
          {fullscreen ? "退出全屏" : "全屏阅读"}<kbd>F11</kbd>
        </button>
        <p className="lg-reader-menu-hint">Ctrl+滚轮可缩放</p>
      </ReaderMenu>}
      {notice && <div className="lg-reader-notice">{notice}</div>}
      {bookmarks && <BookmarkDrawer documentId={documentId} currentPage={page} onJump={go} onClose={() => setBookmarks(false)} />}
    </>}
  </div>;
}
