import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactElement } from "react";

import { API_ERROR_TEXT, isApiErrorCode } from "../contracts/errors";
import { CMD } from "../contracts/cmd";
import { call } from "../core/ipc";
import { createIdleTextPrefetcher, createRenderScheduler, type ReadMode } from "../render";
import { createTrace } from "../render/trace";
import { PageSlot } from "./PageSlot";
import { ReaderSession, type ReadyBook } from "./session";
import { ProgressWriter, type ReadProgress, type SavePosition } from "./progress";
import { ReaderViewport, type WindowLayout } from "./viewport";
import {
  PERF_IDLE_TEXT_PREFETCH_KEY,
  PERF_PRELOAD_DOC_MAX_KEY,
  formatIdleTextPrefetch,
  nextIdleTextPrefetch,
  parseIdleTextPrefetch,
  parsePreloadDocMax,
} from "../settings/perf-prefs";
import { useTheme } from "../theme/ThemeProvider";
import { readerToneClass } from "../theme/theme-prefs";
import { BookmarkDrawer } from "./BookmarkDrawer";
import { OutlineDrawer } from "./OutlineDrawer";
import { ReadingHistory } from "./ReadingHistory";
import { createIndexYield } from "./index-yield";
import { useReaderFullscreen, type ReaderFullscreen } from "./reader-fullscreen";
import { createSearchTextCache, scanFromOrigin, stepOccurrence, type SearchCursor } from "./search/doc-search";
import { SearchPanel } from "./search/SearchPanel";
import { packHit, type PackedHit } from "./search/packed-hits";
import {
  clampScale,
  fitPageScale,
  fitWidthScale,
  formatScale,
  scaleFromWheel,
  scaleStep,
} from "./zoom";

export interface ReaderApi {
  mode: ReadMode;
  scale: number;
  currentPage: number;
  pageCount: number;
  setMode: (m: ReadMode) => void;
  setScale: (s: number) => void;
  goToPage: (pageNo: number) => void;
  getSelectionText: () => string;
}

interface ReaderViewProps {
  documentId: number;
  initialPage?: number;
  onExit: () => void;
  exitLabel?: string;
  shortcutsActive?: boolean;
  onOpenLibrary?: () => void;
  onPickComparison?: () => void;
  hasComparison?: boolean;
  onInteraction?: () => void;
  windowFullscreen?: ReaderFullscreen;
  onOpenBook: (id: number) => void;
  readProgress?: ReadProgress;
  onProgress: SavePosition;
  onApiReady?: (api: ReaderApi) => void;
}

/// 一次双指捏合/滚轮手势结束后，缩放提示气泡保留多久（毫秒）。
const ZOOM_HINT_MS = 900;
let sessionId = 0;

function visibleSearchTop(reader: HTMLElement): number {
  const bar = reader.querySelector(".lg-docsearch.is-compact");
  return Math.max(reader.getBoundingClientRect().top, bar?.getBoundingClientRect().bottom ?? 0);
}

function errorText(code: string | null): string {
  if (code === null) return "";
  return isApiErrorCode(code) ? API_ERROR_TEXT[code] : "出现内部错误";
}

export function ReaderView(props: ReaderViewProps): ReactElement {
  return <ReaderAttempts key={`${props.documentId}/${props.initialPage}`} {...props} />;
}

// A dead transport cannot retry a single page. Unmount the entire session
// (including pending search, text and tiles), but keep the reader's destination
// for an explicit re-open. Never request a different revision automatically.
function ReaderAttempts(props: ReaderViewProps): ReactElement {
  const [attempt, setAttempt] = useState(0);
  const [blocked, setBlocked] = useState<number>();
  const [resume, setResume] = useState(props.initialPage);
  const retry = () => {
    if (blocked !== undefined) {
      setResume(blocked);
      setBlocked(undefined);
    }
    setAttempt(n => n + 1);
  };
  useEffect(() => {
    if (blocked === undefined || props.shortcutsActive === false) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing && !event.defaultPrevented) props.onExit();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [blocked, props.onExit, props.shortcutsActive]);
  if (blocked !== undefined) return (
    <div className="lg-reader" tabIndex={0}>
      <div className="lg-reader-status lg-reader-failed" role="alert">
        <p>PDF 文件已更改或读取失败，请重新打开。</p>
        <button type="button" className="lg-btn" onClick={retry} autoFocus={props.shortcutsActive !== false}>重新打开</button>
        <button type="button" className="lg-btn" onClick={props.onExit}>{props.exitLabel ?? "返回主页"}</button>
      </div>
    </div>
  );
  return <OpenReader key={attempt} {...props} initialPage={resume}
    onRetry={retry} onInvalidated={setBlocked} />;
}

function OpenReader({ documentId, initialPage, onExit, exitLabel, shortcutsActive = true, onOpenLibrary, onPickComparison, hasComparison,
  onInteraction, windowFullscreen, onOpenBook, readProgress, onProgress, onApiReady, onRetry, onInvalidated }:
  ReaderViewProps & { onRetry: () => void; onInvalidated: (page: number) => void }): ReactElement {
  const trace = useMemo(() => createTrace(++sessionId), []);
  const scheduler = useMemo(() => createRenderScheduler(trace), [trace]);
  /// 连续交互暂缓后台索引，空闲后恢复。
  const indexYield = useRef<ReturnType<typeof createIndexYield> | null>(null);
  const notifyInteraction = useCallback(() => {
    if (onInteraction) onInteraction();
    else indexYield.current?.notifyInteraction();
  }, [onInteraction]);
  const menuId = useId();
  const navigation = useRef(0);
  /// 空闲文本预取的页数（0 = 关闭，默认）。
  const [idleTextPages, setIdleTextPages] = useState(0);
  const changedPrefetch = useRef(false);
  /// 兼容旧设置，当前版本切书时始终释放上一个文档。
  const [preloadDocMax, setPreloadDocMax] = useState(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [book, setBook] = useState<ReadyBook | null>(null);
  const doc = book?.doc;
  const searchTextCache = useMemo(createSearchTextCache, [doc]);
  const session = useRef<ReaderSession | null>(null);
  const viewport = useRef<ReaderViewport | null>(null);
  const pagesRef = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<WindowLayout>({ scale: 1, slots: [] });
  const [mode, setMode] = useState<ReadMode>("continuous");
  const [scale, setScale] = useState(1);
  // Wheel events can outrun React's passive effects. Keep the accumulator
  // synchronous with each input, never overwrite it from an older commit.
  const scaleRef = useRef(1);
  const [currentPage, setCurrentPage] = useState(1);
  const [error, setError] = useState<string | null>(null);
  const [progressError, setProgressError] = useState<"read" | "write" | null>(null);
  const protectProgress = useRef(false);
  const allowProgress = useCallback(() => {
    if (!protectProgress.current) return;
    protectProgress.current = false;
    setProgressError(null);
  }, []);
  const [loading, setLoading] = useState(true);
  const [searchOpen, setSearchOpen] = useState(false);
  const [compact, setCompact] = useState(false);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<PackedHit[]>([]);
  const [activeHit, setActiveHit] = useState<SearchCursor | null>(null);
  const narrowComparison = useRef(false);
  const pendingReveal = useRef<SearchCursor | null>(null);
  const searchRun = useRef(0);
  const searchRequest = useRef<AbortController | null>(null);
  const [submitted, setSubmitted] = useState("");
  const [searchFailed, setSearchFailed] = useState(false);
  const [searching, setSearching] = useState(false);
  const [bookmarksOpen, setBookmarksOpen] = useState(false);
  const [outline, setOutline] = useState<{ title: string; pageNo: number | null }[]>([]);
  const [outlineOpen, setOutlineOpen] = useState(false);
  /// 阅读选项面板（本轮需求 1）：默认收起，不占版面。
  const [menuOpen, setMenuOpen] = useState(false);
  const { theme, pageTone } = useTheme();

  /// 阅读区内的临时提示（缩放的百分比 / 已复制 / 已回到第 N 页）。
  const [notice, setNotice] = useState<string | null>(null);
  /// 右键呼出功能面板时的落点（null = 用默认的右下角锚点）。
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  /// 全屏阅读（F11 / 面板项）。
  const localFullscreen = useReaderFullscreen(windowFullscreen === undefined);
  const { active: fullscreen, toggle: toggleWindowFullscreen } = windowFullscreen ?? localFullscreen;
  const menuRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const panel = menuRef.current;
    if (!menuOpen || !menuPos || !panel) return;
    const position = () => {
      const bounds = panel.closest(".lg-reader-workspace.is-split .lg-reader-pane")?.getBoundingClientRect();
      const width = bounds?.width ?? window.innerWidth;
      const height = bounds?.height ?? window.innerHeight;
      panel.style.left = Math.max(8, Math.min(menuPos.x - (bounds?.left ?? 0), width - panel.offsetWidth - 8)) + "px";
      panel.style.top = Math.max(8, Math.min(menuPos.y - (bounds?.top ?? 0), height - panel.offsetHeight - 8)) + "px";
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(panel);
    if (panel.parentElement) observer.observe(panel.parentElement);
    window.addEventListener("resize", position);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", position);
      panel.style.removeProperty("left");
      panel.style.removeProperty("top");
    };
  }, [menuOpen, menuPos]);
  const jumpRef = useRef<HTMLInputElement | null>(null);
  const jumpOpener = useRef<HTMLButtonElement | null>(null);
  const focusJump = useRef(false);
  useLayoutEffect(() => {
    if (menuOpen && focusJump.current) jumpRef.current?.focus({ preventScroll: true });
    focusJump.current = false;
  }, [menuOpen]);
  const closeJump = useCallback(() => {
    setMenuOpen(false);
    // A context menu has no trigger button. Return to the reader in that case.
    const opener = menuPos ? null : jumpOpener.current;
    (opener ?? scrollRef.current)?.focus({ preventScroll: true });
  }, [menuPos]);
  const openLibrary = useCallback(() => {
    if (menuOpen) closeJump();
    onOpenLibrary?.();
  }, [closeJump, menuOpen, onOpenLibrary]);
  /// 面板里的「跳页」输入（长文档没有内置目录时，这是唯一能直达的办法）。
  const [jumpInput, setJumpInput] = useState("");
  useEffect(() => {
    const opening = new ReaderSession(documentId, scheduler, trace, readProgress);
    session.current = opening;
    void opening.open(initialPage, all => {
      if (!changedPrefetch.current) setIdleTextPages(parseIdleTextPrefetch(all[PERF_IDLE_TEXT_PREFETCH_KEY]));
      setPreloadDocMax(parsePreloadDocMax(all[PERF_PRELOAD_DOC_MAX_KEY]));
    }).then(ready => {
      if (!ready || session.current !== opening) return;
      protectProgress.current = ready.progressUnavailable;
      if (ready.progressUnavailable) setProgressError("read");
      setCurrentPage(ready.target);
      setMode(ready.mode);
      scaleRef.current = ready.scale;
      setScale(ready.scale);
      setBook(ready);
      setLoading(false);
    }).catch((err: { code?: string }) => {
      if (session.current !== opening) return;
      opening.close();
      setError(err.code ?? "E_INTERNAL");
      setLoading(false);
    });
    return () => {
      session.current = null;
      searchRun.current++;
      searchRequest.current?.abort();
      opening.close();
    };
  }, [documentId, initialPage, scheduler, trace, readProgress]);

  useEffect(() => {
    if (!doc) return;
    let live = true;
    void doc.getOutline().then(nodes => {
      if (!live) return;
      const flat: { title: string; pageNo: number | null }[] = [];
      const queue = nodes.slice().reverse();
      while (queue.length) {
        const node = queue.pop()!;
        flat.push({ title: node.title, pageNo: node.pageNo });
        for (let i = node.children.length - 1; i >= 0; i--) queue.push(node.children[i]!);
      }
      setOutline(flat);
    }).catch(() => { if (live) trace("outline-error"); });
    return () => { live = false; };
  }, [doc, trace]);

  const persistIdleTextPrefetch = useCallback((pages: number) => {
    changedPrefetch.current = true;
    setIdleTextPages(pages);
    void call(CMD.SETTINGS_SET, { key: PERF_IDLE_TEXT_PREFETCH_KEY, value: String(pages) })
      .catch(() => undefined);
  }, []);

  // 空闲文本预取（P2-1）：windowPages = 0 时预取器完全惰性，不排任何空闲回调。
  useEffect(() => {
    if (!doc || idleTextPages === 0) return;
    const prefetch = createIdleTextPrefetcher(scheduler, { windowPages: idleTextPages });
    prefetch.schedule(currentPage, doc.pageCount);
    return () => prefetch.dispose();
  }, [currentPage, doc, scheduler, idleTextPages]);

  // StrictMode exercises setup → cleanup → setup. A disposed controller
  // cannot be reused by the second subscription or after a fast reopen.
  useEffect(() => {
    if (onInteraction) return;
    const controller = createIndexYield();
    indexYield.current = controller;
    return () => {
      indexYield.current = null;
      controller.dispose();
    };
  }, [onInteraction]);

  useLayoutEffect(() => {
    const host = scrollRef.current, pages = pagesRef.current;
    if (!book || !host || !pages) return;
    const view = new ReaderViewport(book, scheduler, host, pages, setLayout, page => {
      // Keep the saved record protected through PageUp at page one, horizontal
      // pans and same-page jumps. Only an actual page change resumes saving.
      if (page !== book.target && protectProgress.current) allowProgress();
      setCurrentPage(page);
    }, () => {
      navigation.current++;
      pendingReveal.current = null;
      notifyInteraction();
    }, trace);
    viewport.current = view;
    return () => { view.dispose(); viewport.current = null; };
  }, [book, scheduler, trace, allowProgress, notifyInteraction]);

  useLayoutEffect(() => {
    const signal = book?.doc.invalidated;
    if (!book || !signal) return;
    const lost = () => {
      // A cleanup save must not associate the old page with a new file.
      protectProgress.current = true;
      onInvalidated(viewport.current?.page ?? book.target);
    };
    if (signal.aborted) lost();
    else signal.addEventListener("abort", lost, { once: true });
    return () => signal.removeEventListener("abort", lost);
  }, [book, onInvalidated]);

  useLayoutEffect(() => viewport.current?.changeMode(mode), [mode]);
  useLayoutEffect(() => viewport.current?.schedule(), [searchOpen, compact]);
  useLayoutEffect(() => {
    if (!hasComparison) {
      narrowComparison.current = false;
      return;
    }
    const narrowWindow = window.matchMedia("(max-width: 700px)");
    const sync = () => {
      narrowComparison.current = narrowWindow.matches;
      if (narrowWindow.matches && activeHit) setCompact(true);
    };
    sync();
    narrowWindow.addEventListener("change", sync);
    return () => narrowWindow.removeEventListener("change", sync);
  }, [hasComparison, activeHit]);

  const goToPage = useCallback((pageNo: number) => {
    if (pageNo < 1 || !Number.isFinite(pageNo)) return;
    // Button, outline and bookmark jumps use programmatic scrolling, which
    // the viewport intentionally excludes from its user scroll listener.
    notifyInteraction();
    navigation.current++;
    pendingReveal.current = null;
    if (viewport.current) viewport.current.jump(pageNo);
    else session.current?.jump(pageNo);
  }, [notifyInteraction]);
  const retryPage = useCallback((n: number) => viewport.current?.retry(n), []);

  // Persist the last positioned frame, including fast switches and Escape.
  const [writer] = useState(() => new ProgressWriter());
  const saveRef = useRef(() => {});
  const saveCurrentProgress = useCallback(() => saveRef.current(), []);
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    const view = viewport.current;
    saveRef.current = () => {
      if (protectProgress.current || !scroll || !view?.positioned) return;
      const pageNo = view.page;
      const scrollRatio = view.scrollRatio;
      void writer.save({ pageNo, scrollRatio, zoom: scale, mode }, onProgress,
        failed => setProgressError(failed ? "write" : null));
    };
  }, [onProgress, book, scale, mode, currentPage, writer]);
  useLayoutEffect(() => {
    const timer = window.setInterval(saveCurrentProgress, 1000);
    window.addEventListener("pagehide", saveCurrentProgress);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("pagehide", saveCurrentProgress);
      saveCurrentProgress();
    };
  }, [saveCurrentProgress]);

  const noticeTimer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    },
    [],
  );

  const showNotice = useCallback((text: string) => {
    setNotice(text);
    if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(null), ZOOM_HINT_MS);
  }, []);


  /// 手势/键盘缩放统一走这里：夹取 + 立刻显示百分比气泡（面板收起时这是唯一的反馈）。
  const applyScale = useCallback(
    (next: number, point?: { x: number; y: number }) => {
      if (!point) notifyInteraction();
      const clamped = clampScale(next);
      scaleRef.current = clamped;
      viewport.current?.zoom(clamped, point);
      setScale(clamped);
      showNotice(formatScale(clamped));
    },
    [notifyInteraction, showNotice],
  );
  useEffect(() => {
    if (book && book.target > 1) showNotice("已回到第 " + book.target + " 页");
  }, [book, showNotice]);

  /// 全屏阅读：用 Tauri 的窗口 API，不改任何后端契约。
  const toggleFullscreen = useCallback(async () => {
    try {
      const next = await toggleWindowFullscreen();
      if (next === undefined) return;
      showNotice(next ? "已进入全屏，Esc 退出阅读" : "已退出全屏");
    } catch (err) {
      // 全屏失败不该打断阅读：提示一句即可（受限环境/权限不足时会走到这里）。
      console.warn("切换全屏失败", err);
      showNotice("当前环境不支持全屏");
    }
  }, [toggleWindowFullscreen, showNotice]);

  // 复制选中文字后给一句「已复制」（docs/16 §6 的第 3 条文案，之前没接）。
  useEffect(() => {
    const onCopy = (): void => {
      const selection = window.getSelection();
      if (selection?.anchorNode && scrollRef.current?.contains(selection.anchorNode) &&
          selection.toString().length > 0) showNotice("已复制");
    };
    document.addEventListener("copy", onCopy);
    return () => document.removeEventListener("copy", onCopy);
  }, [showNotice]);

  /// 一键适应：按**当前页几何**与**阅读区实际尺寸**算一个合适比例。
  /// 之前只能按 10% 步进去凑，读者要试好几次才刚好放下。
  const applyFit = useCallback(
    (kind: "width" | "page") => {
      const host = scrollRef.current;
      const geo = book?.index.get(currentPage);
      if (host === null || geo === undefined) return;
      const next =
        kind === "width"
          ? fitWidthScale(geo.widthPt, host.clientWidth)
          : fitPageScale(geo.widthPt, geo.heightPt, host.clientWidth, host.clientHeight);
      applyScale(next);
    },
    [applyScale, currentPage, book],
  );

  const jumpToInput = useCallback(() => {
    const pageNo = Number.parseInt(jumpInput.trim(), 10);
    if (!Number.isFinite(pageNo)) return;
    goToPage(pageNo);
    setJumpInput("");
    closeJump();
  }, [goToPage, jumpInput, closeJump]);

  /// 文内搜索：逐页取文本并即时匹配。
  /// 文本统一走 scheduler.getTextContent（P0-3）：与渲染/文本层共用同一份字节预算 LRU，
  /// 第二次同样的搜索不再重新解析；也不再一次性把整本 300 页文本攒进数组。
  /// 可取消：切文档 / 关面板后，旧一轮的结果不再写回 state。
  const resetSearch = useCallback(() => {
    searchRun.current++;
    searchRequest.current?.abort();
    searchRequest.current = null;
    pendingReveal.current = null;
    if (viewport.current) { viewport.current.reveal = 0; viewport.current.schedule(); }
    setActiveHit(null);
    setHits([]);
    setSubmitted("");
    setSearching(false);
    setSearchFailed(false);
  }, []);

  const selectHit = useCallback((cursor: SearchCursor) => {
    // An in-flight search can select a hit after the workspace changes layout.
    if (narrowComparison.current) setCompact(true);
    pendingReveal.current = cursor;
    viewport.current?.jump(cursor.pageNo, true);
    setActiveHit(cursor);
  }, []);

  const runSearch = async () => {
    resetSearch();
    const reader = scrollRef.current;
    if (!doc || !reader || !query.trim()) return;
    const run = searchRun.current;
    const request = searchRequest.current = new AbortController();
    const requestText = (pageNo: number) => scheduler.getTextContent(pageNo, request);
    const position = navigation.current;
    const showFirst = (cursor: SearchCursor) => {
      // A late first hit remains navigable but cannot take over a new
      // reading position chosen by the user during a long scan.
      if (navigation.current === position) selectHit(cursor);
      else setActiveHit(cursor);
    };
    const cancelled = () => searchRun.current !== run;
    const origin = viewport.current?.searchOrigin() ?? { pageNo: currentPage, topY: Infinity };
    setSubmitted(query);
    setSearching(true);
    const found: PackedHit[] = [];
    let selected = false;
    let lastUpdate = performance.now();
    try {
      // The result list requests excerpts lazily as pages enter its viewport.
      const scan = scanFromOrigin(doc.pageCount, origin, query, requestText, cancelled, searchTextCache, 0);
      for await (const { page, firstAhead } of scan) {
        if (cancelled()) return;
        found.push(packHit(page));
        if (!selected && firstAhead >= 0) {
          selected = true;
          setHits([...found]);
          showFirst({ pageNo: page.pageNo, rangeIndex: firstAhead });
          await new Promise((resolve) => window.setTimeout(resolve, 0));
        } else if (selected && performance.now() - lastUpdate >= 32) {
          setHits([...found]);
          lastUpdate = performance.now();
        }
      }
      if (cancelled()) return;
      if (!selected && found[0]) showFirst({ pageNo: found[0].pageNo, rangeIndex: 0 });
      setHits(found.sort((a, b) => a.pageNo - b.pageNo));
    } catch {
      if (!cancelled()) {
        setHits(found);
        setSearchFailed(true);
      }
    } finally {
      if (!cancelled()) setSearching(false);
    }
  };

  const closeSearch = useCallback(() => {
    resetSearch();
    setSearchOpen(false);
    setCompact(false);
    scrollRef.current?.focus({ preventScroll: true });
  }, [resetSearch]);

  const stepHit = (delta: 1 | -1) => {
    const cursor = pendingReveal.current ?? activeHit;
    if (cursor) selectHit(stepOccurrence(hits, cursor, delta));
  };

  const revealHighlight = useCallback((cursor: SearchCursor, boxes: DOMRect[]) => {
    const reader = scrollRef.current;
    if (!reader || pendingReveal.current !== cursor) return;
    pendingReveal.current = null;
    if (viewport.current) { viewport.current.reveal = 0; viewport.current.schedule(); }
    const first = boxes[0];
    if (!first) return;
    const rect = reader.getBoundingClientRect();
    const top = visibleSearchTop(reader);
    // Include both lines of a wrapped phrase, keeping its first line in view for very long matches.
    const bounds = boxes.reduce((r, b) => ({
      top: Math.min(r.top, b.top), bottom: Math.max(r.bottom, b.bottom),
      left: Math.min(r.left, b.left), right: Math.max(r.right, b.right),
    }), { top: first.top, bottom: first.bottom, left: first.left, right: first.right });
    const height = rect.bottom - top;
    let dx = 0, dy = 0;
    if (bounds.top < top || bounds.bottom > rect.bottom) {
      const margin = Math.max(0, (height - (bounds.bottom - bounds.top)) / 3);
      dy = bounds.top - top - margin;
    }
    if (bounds.left < rect.left || bounds.right > rect.right) {
      const left = bounds.right - bounds.left > reader.clientWidth ? first.left : bounds.left;
      dx = left - rect.left;
    }
    viewport.current?.revealAt(dx, dy);
  }, []);

  // 键盘：文内搜索、文献库目录、缩放、翻页、模式和退出
  useEffect(() => {
    if (!shortcutsActive) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return;
      notifyInteraction();
      const target = e.target as HTMLElement | null;
      const typing = target !== null && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName);
      if (e.ctrlKey || e.metaKey) {
        if (onOpenLibrary && e.key.toLowerCase() === "o" && !e.shiftKey && !e.altKey && e.keyCode !== 229) {
          e.preventDefault();
          if (!e.repeat) openLibrary();
          return;
        }
        if (e.key.toLowerCase() === "f") {
          e.preventDefault();
          setSearchOpen(true);
          scrollRef.current?.querySelector<HTMLInputElement>(".lg-docsearch input")?.select();
          return;
        }
        if (typing) return;
        if (["+", "=", "-", "0"].includes(e.key)) e.preventDefault();
        if (e.key === "+" || e.key === "=") applyScale(scaleStep(scaleRef.current, 1));
        if (e.key === "-") applyScale(scaleStep(scaleRef.current, -1));
        if (e.key === "0") applyScale(1);
        return;
      }
      if (e.key === "Escape") {
        if (searchOpen) closeSearch();
        else if (bookmarksOpen) setBookmarksOpen(false);
        else if (outlineOpen) setOutlineOpen(false);
        else if (menuOpen) setMenuOpen(false);
        else onExit();
        return;
      }
      if (typing || target?.closest?.(".lg-docsearch")) return;
      if (["ArrowRight", "ArrowLeft", "PageDown", "PageUp"].includes(e.key)) e.preventDefault();
      if (e.key === "ArrowRight" || e.key === "PageDown") goToPage((viewport.current?.page ?? currentPage) + 1);
      if (e.key === "ArrowLeft" || e.key === "PageUp") goToPage((viewport.current?.page ?? currentPage) - 1);
      if (e.key.toLowerCase() === "m") setMode((m) => (m === "continuous" ? "single" : "continuous"));
      // 空格翻页：阅读器里最顺手的一个键（Shift+空格 回退）。
      if (e.key === " " || e.code === "Space") {
        if (target instanceof Element && target.closest("button, summary")) return;
        e.preventDefault();
        goToPage((viewport.current?.page ?? currentPage) + (e.shiftKey ? -1 : 1));
        return;
      }
      // B 打开书签（docs/14 T21 的键位表里已登记，之前没实现）。
      if (e.key.toLowerCase() === "b") setBookmarksOpen((open) => !open);
      // T 打开目录（只在这本文档真的有内置目录时才响应）。
      if (e.key.toLowerCase() === "t" && outline.length > 0) setOutlineOpen((open) => !open);
      if (e.key === "F11") {
        e.preventDefault();
        if (!e.repeat) void toggleFullscreen();
      }
      // 不带 Ctrl 的 +/-/0 也能缩放（阅读器里最常用的三个键，和多数阅读软件一致）。
      if (e.key === "+" || e.key === "=") applyScale(scaleStep(scaleRef.current, 1));
      if (e.key === "-") applyScale(scaleStep(scaleRef.current, -1));
      if (e.key === "0") applyScale(1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [applyScale, bookmarksOpen, closeSearch, currentPage, goToPage, menuOpen, notifyInteraction, onExit,
    onOpenLibrary, openLibrary, outline.length, outlineOpen, searchOpen, shortcutsActive, toggleFullscreen]);

  // 阅读页的右键 = 呼出本页的功能面板，而不是 WebView 自带的「重新加载/另存为/检查」。
  //
  // 为什么用 contextmenu 而不是"屏蔽右键"：屏蔽只会让用户什么都没有；
  // 这里把它换成阅读器自己的菜单，行为与左下角「⋯」完全一致。
  // 输入框（搜索、跳页）内不拦截，保留系统的粘贴/选择菜单。
  useEffect(() => {
    const host = scrollRef.current;
    if (host === null) return;
    const onContextMenu = (event: MouseEvent): void => {
      const target = event.target;
      if (target instanceof Element && target.closest("input, textarea, select, .lg-docsearch") !== null) return;
      event.preventDefault();
      setMenuPos({ x: event.clientX, y: event.clientY });
      setMenuOpen(true);
    };
    host.addEventListener("contextmenu", onContextMenu);
    return () => host.removeEventListener("contextmenu", onContextMenu);
  }, []);

  // Ctrl + 滚轮缩放（鼠标快捷键）。
  //
  // 触摸板双指捏合的多指手势识别已删除：平台的捏合在部分触摸板驱动下根本不会投递给页面，
  // 留着只是死代码，也让「为什么还是没反应」无从解释。这里只保留鼠标能确认可用的这一条。
  // 为什么不用 React 的 onWheel：React 在根节点上是**被动**监听，preventDefault 无效，
  // 会连带把整个 WebView 页面缩放掉，所以挂在滚动容器上并显式 passive: false。
  useEffect(() => {
    const host = scrollRef.current;
    if (host === null) return;
    const onWheel = (event: WheelEvent): void => {
      notifyInteraction();
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      if (event.target instanceof Element && event.target.closest(".lg-docsearch")) return;
      const r = host.getBoundingClientRect();
      applyScale(scaleFromWheel(scaleRef.current, event.deltaY, event.deltaMode),
        { x: event.clientX - r.left, y: event.clientY - r.top });
    };
    host.addEventListener("wheel", onWheel, { passive: false });
    return () => host.removeEventListener("wheel", onWheel);
  }, [applyScale, notifyInteraction]);

  // 放大后没有抓手只能拖滚动条：中键（滚轮键）按住拖动即可平移页面。
  // 为什么不用左键拖动：会抢走文本选择；为什么不用空格+左键：空格已经承担翻页。
  useEffect(() => {
    const host = scrollRef.current;
    if (host === null) return;
    let pan: { x: number; y: number; id: number } | null = null;

    const suppressMiddleAutoscroll = (event: MouseEvent | PointerEvent): void => {
      if (event.button === 1) event.preventDefault();
    };
    const onDown = (event: PointerEvent): void => {
      if (event.button !== 1 || (event.target instanceof Element && event.target.closest(".lg-docsearch"))) return;
      event.preventDefault();
      pan = { x: event.clientX, y: event.clientY, id: event.pointerId };
      host.classList.add("is-panning");
      host.setPointerCapture(event.pointerId);
    };
    const onMove = (event: PointerEvent): void => {
      if (!pan || pan.id !== event.pointerId) return;
      // ScrollWindow may have reprojected physical offsets since the last
      // frame. Apply only the new input delta, retaining fractional motion.
      const left = host.scrollLeft, top = host.scrollTop;
      host.scrollLeft += pan.x - event.clientX;
      host.scrollTop += pan.y - event.clientY;
      const keep = (delta: number) => Math.abs(delta) < 1 ? delta : 0;
      pan.x = event.clientX + keep(pan.x - event.clientX - (host.scrollLeft - left));
      pan.y = event.clientY + keep(pan.y - event.clientY - (host.scrollTop - top));
    };
    const onUp = (event: PointerEvent): void => {
      if (!pan || pan.id !== event.pointerId) return;
      pan = null;
      host.classList.remove("is-panning");
      if (host.hasPointerCapture(event.pointerId)) host.releasePointerCapture(event.pointerId);
    };

    host.addEventListener("mousedown", suppressMiddleAutoscroll);
    host.addEventListener("pointerdown", onDown);
    host.addEventListener("pointermove", onMove);
    host.addEventListener("pointerup", onUp);
    host.addEventListener("pointercancel", onUp);
    host.addEventListener("lostpointercapture", onUp);
    return () => {
      host.removeEventListener("mousedown", suppressMiddleAutoscroll);
      host.removeEventListener("pointerdown", onDown);
      host.removeEventListener("pointermove", onMove);
      host.removeEventListener("pointerup", onUp);
      host.removeEventListener("pointercancel", onUp);
      host.removeEventListener("lostpointercapture", onUp);
    };
  }, []);

  // 点空白处收起阅读选项面板（面板是浮层，不该拦着阅读）。
  useEffect(() => {
    if (!menuOpen) return;
    const host = scrollRef.current;
    if (host === null) return;
    const onDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest(".lg-reader-menu") !== null) return;
      if (target.closest(".lg-reader-menu-btn") !== null) return;
      // 点页码胶囊是「打开面板跳页」，不能被当成点空白。
      if (target.closest(".lg-page-capsule") !== null) return;
      setMenuOpen(false);
    };
    host.addEventListener("pointerdown", onDown);
    return () => host.removeEventListener("pointerdown", onDown);
  }, [menuOpen]);

  const getSelectionText = useCallback(() => window.getSelection()?.toString() ?? "", []);

  useEffect(() => {
    onApiReady?.({ mode, scale, currentPage, pageCount: doc?.pageCount ?? 0, setMode, setScale: applyScale, goToPage, getSelectionText });
  }, [mode, scale, currentPage, doc?.pageCount, goToPage, getSelectionText, onApiReady, applyScale]);

  const { activePage, hitCount, ordinal } = useMemo(() => {
    let ordinal = activeHit ? activeHit.rangeIndex + 1 : 0, hitCount = 0;
    let activePage: PackedHit | undefined;
    for (const page of hits) {
      hitCount += page.ranges.length;
      if (page.pageNo === activeHit?.pageNo) activePage = page;
      if (activeHit && page.pageNo < activeHit.pageNo) ordinal += page.ranges.length;
    }
    return { activePage, hitCount, ordinal };
  }, [activeHit, hits]);

  return (
    <div
      className={
        "lg-reader" +
        (searchOpen && !compact ? " has-find-panel" : "") +
        // 深色主题下的页面色调（不处理 / 调暗 / 反色）：只改 canvas 的呈现，不动像素数据。
        (readerToneClass(theme, pageTone) === "" ? "" : " " + readerToneClass(theme, pageTone))
      }
      ref={scrollRef}
      tabIndex={0}
    >
      {loading ? <p className="lg-reader-status">正在打开…</p> : null}
      {progressError && <div className="lg-progress-warning" data-progress-error={progressError} role="status">
        <span>{progressError === "read" ? "上次进度读取失败，翻页前保留原记录。" : "进度保存失败，将自动重试。"}</span>
        <button type="button" className="lg-btn" onClick={progressError === "read" ? onRetry : saveCurrentProgress}>重试</button>
      </div>}
      {error !== null ? (
        <div className="lg-reader-status lg-reader-failed">
          <p>{errorText(error)}</p>
          <button
            type="button"
            className="lg-btn"
            onClick={onRetry}
          >
            重试
          </button>
          <button type="button" className="lg-btn" onClick={onExit}>
            {exitLabel ?? "返回主页"}
          </button>
        </div>
      ) : null}

      {searchOpen && (
        <SearchPanel
          query={query} compact={compact} submitted={submitted} searching={searching} failed={searchFailed}
          hits={hits} active={activeHit} count={hitCount} ordinal={ordinal} scheduler={scheduler}
          onQuery={value => { resetSearch(); setQuery(value); }}
          onSubmit={() => void runSearch()} onStep={stepHit} onSelect={selectHit}
          onToggle={() => setCompact(value => !value)} onClose={closeSearch}
        />
      )}
      <div className="lg-pages" ref={pagesRef}>
        {layout.slots.map(slot => (
          <PageSlot key={slot.pageNo} layout={slot} scheduler={scheduler} trace={trace}
            highlights={slot.pageNo === activePage?.pageNo ? activePage.ranges : null}
            cursor={activeHit?.pageNo === slot.pageNo ? activeHit : null}
            revealHighlight={revealHighlight} onRetry={retryPage} />
        ))}
      </div>

      <button type="button" className="lg-reader-back lg-reader-corner" title={exitLabel ?? "返回主页"} onClick={onExit}>
        <span className="lg-arrow lg-arrow-back" aria-hidden="true" />{exitLabel ?? "主页"}
      </button>
      <ReadingHistory currentId={documentId} onOpen={id => {
        saveCurrentProgress();
        onOpenBook(id);
      }} />
      <div className="lg-reader-dock" role="group" aria-label="阅读导航">
        <button type="button" title="上一页" aria-label="上一页" disabled={!doc || currentPage <= 1}
          onClick={() => goToPage(currentPage - 1)}>
          <span className="lg-arrow" aria-hidden="true" />
        </button>
        {doc ? (
          <button type="button" className="lg-page-capsule" aria-live="polite" aria-atomic="true" title="跳页" aria-label={`第 ${currentPage} 页，共 ${doc.pageCount} 页，跳页`}
            onClick={event => {
              jumpOpener.current = event.currentTarget;
              focusJump.current = !menuOpen;
              jumpRef.current?.focus({ preventScroll: true });
              setMenuPos(null);
              setMenuOpen(true);
            }}>
            <b>{currentPage}</b><span aria-hidden="true">/</span>{doc.pageCount}
          </button>
        ) : null}
        <button type="button" title="下一页" aria-label="下一页" disabled={!doc || currentPage >= doc.pageCount}
          onClick={() => goToPage(currentPage + 1)}>
          <span className="lg-arrow lg-arrow-next" aria-hidden="true" />
        </button>
        <button type="button" className="lg-reader-menu-btn" title="阅读选项" aria-label="阅读选项"
          aria-haspopup="menu" aria-expanded={menuOpen} aria-controls={menuId}
          onClick={event => {
            jumpOpener.current = event.currentTarget;
            setMenuPos(null);
            setMenuOpen((open) => !open);
          }}>
          <span className="lg-more-dots" aria-hidden="true" />
        </button>
      </div>

      {menuOpen ? (
        <div
          className={"lg-reader-menu" + (menuPos ? " at-pointer" : "")}
          id={menuId}
          role="menu"
          aria-label="阅读选项"
          ref={menuRef}
        >
          <div className="lg-reader-menu-row">
            <span className="lg-reader-menu-label">缩放</span>
            <button type="button" className="lg-reader-menu-step" title="缩小（-）" onClick={() => applyScale(scaleStep(scaleRef.current, -1))}>
              −
            </button>
            <span className="lg-reader-menu-value">{formatScale(scale)}</span>
            <button type="button" className="lg-reader-menu-step" title="放大（+）" onClick={() => applyScale(scaleStep(scaleRef.current, 1))}>
              +
            </button>
            <button type="button" className="lg-reader-menu-item" title="恢复默认（0）" onClick={() => applyScale(1)}>
              1:1
            </button>
          </div>
          <div className="lg-reader-menu-pair">
            <button type="button" className="lg-reader-menu-fit" title="让页面宽度刚好填满阅读区" onClick={() => applyFit("width")}>
              适应宽度
            </button>
            <button type="button" className="lg-reader-menu-fit" title="整页放进阅读区（适合单页翻阅）" onClick={() => applyFit("page")}>
              适应页面
            </button>
          </div>
          <button
            type="button"
            role="menuitem"
            className="lg-reader-menu-item"
            title="切换阅读模式（M）"
            onClick={() => setMode((m) => (m === "continuous" ? "single" : "continuous"))}
          >
            {mode === "continuous" ? "切到单页翻页" : "切到连续滚动"}
            <kbd>M</kbd>
          </button>
          <div className="lg-reader-menu-pair" onKeyDown={event => {
            if (event.key !== "Escape" && !(event.key === "Enter" && event.target === jumpRef.current)) return;
            event.stopPropagation();
            // Leave candidate acceptance and dismissal to the IME, including
            // WebView key events carrying only the legacy composition code.
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            event.preventDefault();
            if (event.key === "Enter") jumpToInput();
            else closeJump();
          }}>
            <input
              ref={jumpRef}
              className="lg-reader-menu-input"
              type="number"
              min={1}
              max={doc?.pageCount ?? undefined}
              placeholder="页码"
              aria-label="跳转页码"
              value={jumpInput}
              onChange={(e) => setJumpInput(e.target.value)}
            />
            <button type="button" className="lg-reader-menu-fit" title="跳到输入的页码" onClick={jumpToInput}>
              跳页
            </button>
          </div>
          <button
            type="button"
            role="menuitem"
            className="lg-reader-menu-item"
            title="在本文中搜索（Ctrl+F）"
            onClick={() => {
              setSearchOpen(true);
              scrollRef.current?.querySelector<HTMLInputElement>(".lg-docsearch input")?.select();
              setMenuOpen(false);
            }}
          >
            搜索
            <kbd>Ctrl F</kbd>
          </button>
          {outline.length > 0 ? (
            <button
              type="button"
              role="menuitem"
              className="lg-reader-menu-item"
              onClick={() => {
                setOutlineOpen((open) => !open);
                setMenuOpen(false);
              }}
            >
              目录
              <kbd>T</kbd>
            </button>
          ) : null}
          <button
            type="button"
            role="menuitem"
            className="lg-reader-menu-item"
            onClick={() => {
              setBookmarksOpen((open) => !open);
              setMenuOpen(false);
            }}
          >
            书签
            <kbd>B</kbd>
          </button>
          <button type="button" role="menuitem" className="lg-reader-menu-item" onClick={() => void toggleFullscreen()}>
            {fullscreen ? "退出全屏" : "全屏阅读"}
            <kbd>F11</kbd>
          </button>
          {onOpenLibrary && <button type="button" role="menuitem" className="lg-reader-menu-item"
            aria-keyshortcuts="Control+O" onClick={openLibrary}>文献库目录<kbd>Ctrl O</kbd></button>}
          {onPickComparison && <button type="button" role="menuitem" className="lg-reader-menu-item"
            onClick={() => { closeJump(); onPickComparison(); }}>{hasComparison ? "更换右侧文档" : "左右并排阅读"}</button>}
          <details className="lg-reader-performance">
            <summary>性能选项</summary>
            <button
              type="button"
              role="menuitem"
              className="lg-reader-menu-item"
              title="空闲时向前预取文本，让搜索更快（默认关闭）"
              onClick={() => persistIdleTextPrefetch(nextIdleTextPrefetch(idleTextPages))}
            >
              空闲预取文本
              <kbd>{formatIdleTextPrefetch(idleTextPages)}</kbd>
            </button>
            <button
              type="button"
              role="menuitem"
              className="lg-reader-menu-item"
              disabled
              title="切换文献时释放上一本的页面和缓存，当前版本未启用整本预加载"
            >
              预加载下一篇
              <kbd>{preloadDocMax <= 0 ? "未启用" : preloadDocMax + " 篇"}</kbd>
            </button>
          </details>
          <p className="lg-reader-menu-hint">Ctrl+滚轮可缩放</p>
        </div>
      ) : null}

      {notice !== null ? <div className="lg-reader-notice">{notice}</div> : null}

      {(doc?.pageCount ?? 0) > 0 ? (
        <div className="lg-reader-progress" aria-hidden="true">
          <span style={{ width: Math.round((currentPage / Math.max(1, doc?.pageCount ?? 1)) * 100) + "%" }} />
        </div>
      ) : null}

      {outlineOpen && outline.length > 0 ? (
        <OutlineDrawer outline={outline} onJump={(pageNo) => goToPage(pageNo)} onClose={() => setOutlineOpen(false)} />
      ) : null}

      {bookmarksOpen ? (
        <BookmarkDrawer
          documentId={documentId}
          currentPage={currentPage}
          onJump={(pageNo) => goToPage(pageNo)}
          onClose={() => setBookmarksOpen(false)}
        />
      ) : null}
    </div>
  );
}
