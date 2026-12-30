// M14 · 工作区外壳：路由 + 主页转盘 + 文献库 + 阅读器 + 全局搜索 + 设置。
//
// 遗留项处理：「事件 + 拉取」双保险——app://ready 只在页面加载瞬间发一次，容易早于订阅，
// 因此这里先拉 ping/app_info，再订阅事件作为后续通知来源（不再依赖单一事件判断就绪）。

import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";

import brandIcon from "../../src-tauri/icons/128x128.png";
import { CMD } from "../contracts/cmd";
import { EVT } from "../contracts/evt";
import type { DocumentDto, ReadMode } from "../contracts/types";
import { call } from "../core/ipc";
import { ReaderView } from "../reader/ReaderView";
import { createIndexYield, type IndexYield } from "../reader/index-yield";
import { ProgressTransfers, type ReadingPosition } from "../reader/progress";
import { useTheme } from "../theme/ThemeProvider";
import type { ThemeName } from "../theme/tokens";
import { AboutPage } from "./AboutPage";
import { HomePattern, randomPrintSeed } from "./HomePattern";
import { HomeSpace, spineColorFor, type HomeBook } from "./HomeSpace";
import { UI_FONT_SIZES, PAGE_TONE_OPTIONS, THEME_SOURCE_OPTIONS } from "../theme/theme-prefs";
import { KEYMAP, keymapEntryCount } from "../settings/keymap";
import {
  DEFAULT_MODE_OPTIONS,
  DEFAULT_SCALE_OPTIONS,
  READER_DEFAULT_MODE_KEY,
  READER_DEFAULT_SCALE_KEY,
  formatScaleOption,
  parseDefaultMode,
  parseDefaultScale,
} from "../settings/reader-prefs";
import { RootRemoveDialog, RootRenameDialog, RootReplaceDialog } from "./LibraryDialogs";
import { LAST_READ_SETTING_KEY, type LastReadDoc } from "./last-read";
import { LastReadCard } from "./LastReadCard";
import { LibraryBrowser, type RootDialog } from "./LibraryBrowser";
import { PICK_FOLDER_TIMEOUT_MS, SCAN_TIMEOUT_MS, scanWarnings } from "./library-roots";
import { GlobalSearch } from "./GlobalSearch";
import { WorkspaceDialog } from "./WorkspaceDialog";
import { IndexStatus, type StatusMessage } from "./IndexStatus";
import { useEvent } from "./use-event";
import "./catalog.css";
import "./reader-workspace.css";
import { useAppStore } from "./router";
import { displayTitle } from "./title-clean";

function toHomeBook(doc: DocumentDto): HomeBook {
  return {
    documentId: doc.id,
    fileName: doc.fileName,
    title: displayTitle(doc.fileName),
    author: doc.pdfAuthor,
    spineColor: spineColorFor(doc.id),
    pageCount: doc.pageCount,
    progressPage: doc.progressPage,
  };
}

export function AppShell(): ReactElement {
  const { route, activeDocumentId, readerStartPage, readerOpenCount, globalSearchOpen, openRoute, openDocument, closeDocument } = useAppStore();
  const {
    theme,
    setTheme,
    paperVeil,
    setPaperVeil,
    themeSource,
    setThemeSource,
    pageTone,
    setPageTone,
    fontSize, setFontSize, homePattern, setHomePattern,
  } = useTheme();
  const [printSeed, setPrintSeed] = useState(randomPrintSeed);
  const redrawHomePattern = useCallback(() => setPrintSeed(randomPrintSeed()), []);
  const [documents, setDocuments] = useState<DocumentDto[]>([]);
  const [rootDialog, setRootDialog] = useState<RootDialog | null>(null);
  const [latest, setLatest] = useState<DocumentDto | null>(null);
  const [status, setStatus] = useState<StatusMessage>("");
  const reportError = useCallback((error: string) => setStatus({ error }), []);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState("");
  const [defaultMode, setDefaultMode] = useState<ReadMode>("continuous");
  const [defaultScale, setDefaultScale] = useState(1);
  const [revision, setRevision] = useState(0);
  const [homeVersion, setHomeVersion] = useState(0);
  const [comparison, setComparison] = useState<{ id: number; page?: number; request: number } | null>(null);
  const [catalogTarget, setCatalogTarget] = useState<"left" | "right" | null>(null);
  const [activePane, setActivePane] = useState<"left" | "right">("left");
  const leftPane = useRef<HTMLDivElement>(null);
  const rightPane = useRef<HTMLDivElement>(null);
  const readerActive = route === "reader";
  const [fullscreen, setFullscreen] = useState(false);
  const indexYield = useRef<IndexYield | null>(null);
  useEffect(() => {
    if (!readerActive) return;
    const controller = createIndexYield();
    indexYield.current = controller;
    return () => {
      indexYield.current = null;
      controller.dispose();
      void import("@tauri-apps/api/window")
        .then(({ getCurrentWindow }) => getCurrentWindow().setFullscreen(false))
        .catch(() => undefined);
    };
  }, [readerActive]);
  const notifyInteraction = useCallback(() => indexYield.current?.notifyInteraction(), []);
  const resumeTried = useRef(false);
  const refresh = useCallback(() => setRevision(v => v + 1), []);
  const homeActive = route === "home";

  // 设置命令通过异步连接执行，按键串行可避免快速换书、退出时旧 id 后到。
  const writes = useRef(new Map<string, Promise<void>>());
  const persistSetting = useCallback((key: string, value: string) => {
    const queue = writes.current;
    const write = () => call(CMD.SETTINGS_SET, { key, value });
    const prior = queue.get(key);
    const pending = (prior ? prior.then(write) : write()).catch(() => undefined);
    queue.set(key, pending);
    void pending.then(() => { if (queue.get(key) === pending) queue.delete(key); });
  }, []);

  const openBook = useCallback((documentId: number, pageNo?: number) => {
    openDocument(documentId, pageNo);
    persistSetting(LAST_READ_SETTING_KEY, String(documentId));
  }, [openDocument, persistSetting]);

  const leaveReader = useCallback(() => {
    setComparison(null);
    setCatalogTarget(null);
    setActivePane("left");
    setFullscreen(false);
    closeDocument();
    persistSetting(LAST_READ_SETTING_KEY, "");
  }, [closeDocument, persistSetting]);

  const focusPane = (pane: HTMLDivElement | null) =>
    pane?.querySelector<HTMLElement>(".lg-reader")?.focus({ preventScroll: true });

  const openComparison = (id: number, page?: number) => {
    setCatalogTarget(null);
    if (id === activeDocumentId) {
      focusPane(leftPane.current);
      return;
    }
    setComparison(previous => ({ id, page, request: (previous?.request ?? 0) + 1 }));
    setActivePane("right");
    window.requestAnimationFrame(() => focusPane(rightPane.current));
  };
  const closeComparison = () => {
    setComparison(null);
    setActivePane("left");
    focusPane(leftPane.current);
  };
  const openPrimary = (id: number) => {
    if (id === comparison?.id) focusPane(rightPane.current);
    else openBook(id);
  };
  const openCatalogDocument = (id: number) => {
    setCatalogTarget(null);
    if (catalogTarget === "right") openComparison(id);
    else if (id !== activeDocumentId) openPrimary(id);
  };
  const openSearchResult = (id: number, page: number) => {
    if (comparison && (activePane === "right" || id === comparison.id) && id !== activeDocumentId) {
      useAppStore.getState().setGlobalSearchOpen(false);
      openComparison(id, page);
    } else {
      setActivePane("left");
      openBook(id, page);
    }
  };

  useEvent(EVT.APP_READY, () => setReady(true));
  useEffect(() => {
    let live = true;
    void call(CMD.PING, {}).then(() => { if (live) setReady(true); }).catch(err => {
      if (live) reportError("后端不可用：" + (err?.code ?? "E_INTERNAL"));
    });
    return () => { live = false; };
  }, []);

  useEffect(() => {
    if (!ready) return;
    let live = true;
    void call(CMD.SETTINGS_GET_ALL, {}).then(settings => {
      if (!live) return;
      const mode = parseDefaultMode(settings[READER_DEFAULT_MODE_KEY]);
      if (mode !== null) setDefaultMode(mode);
      const scale = parseDefaultScale(settings[READER_DEFAULT_SCALE_KEY]);
      if (scale !== null) setDefaultScale(scale);
    }).catch(() => undefined);
    return () => { live = false; };
  }, [ready, reportError]);

  // 首页只取最近 100 本和数据库中的续读记录。后台事件合并到当前路由可见的范围。
  const scheduled = useRef<number | null>(null);
  const refreshHome = useCallback(() => {
    if (scheduled.current !== null || useAppStore.getState().route !== "home") return;
    scheduled.current = window.setTimeout(() => {
      scheduled.current = null;
      setHomeVersion(v => v + 1);
    }, 250);
  }, []);
  useEvent(EVT.LIBRARY_CHANGED, refreshHome, homeActive);
  useEvent(EVT.INDEX_JOB_FINISHED, ({ documentId }) => {
    if (documentId === latest?.id || documents.some(doc => doc.id === documentId)) refreshHome();
  }, homeActive);
  useEffect(() => () => {
    if (scheduled.current !== null) window.clearTimeout(scheduled.current);
    scheduled.current = null;
  }, [homeActive]);

  useEffect(() => {
    if (!ready || !homeActive) return;
    let live = true;
    void call(CMD.DOCUMENT_RECENT, { limit: 100 }).then(items => {
      if (live) setDocuments(items);
    }).catch(err => {
      if (live) reportError("读取文献库失败：" + (err?.code ?? "E_INTERNAL"));
    });
    void call(CMD.LIBRARY_RESUME, {}).then(({ activeDocumentId: id, latest }) => {
      if (!live) return;
      setLatest(latest);
      if (resumeTried.current) return;
      resumeTried.current = true;
      const state = useAppStore.getState();
      if (id !== null && state.route === "home" && state.readerOpenCount === 0 && !state.globalSearchOpen) openBook(id);
    }).catch(() => undefined);
    return () => { live = false; };
  }, [ready, homeActive, revision, homeVersion, openBook, reportError]);

  // 右键不再弹 WebView 自带的菜单（重新加载/另存为/检查——那是调试菜单，不是桌面应用的菜单）。
  // 阅读器会把它换成自己的功能面板（见 ReaderView 的 contextmenu 处理）；
  // 其余页面只是不再露出原生菜单。输入框/文本域保留系统菜单，否则粘贴没法用。
  useEffect(() => {
    const onContextMenu = (event: MouseEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest("input, textarea, select") !== null) return;
      event.preventDefault();
    };
    document.addEventListener("contextmenu", onContextMenu);
    return () => document.removeEventListener("contextmenu", onContextMenu);
  }, []);

  // Ctrl+K 全局搜索
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.isComposing && !e.repeat && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        useAppStore.getState().setGlobalSearchOpen(!useAppStore.getState().globalSearchOpen);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const books = useMemo(() => documents.map(toHomeBook), [documents]);
  const lastRead = useMemo<LastReadDoc | null>(() => latest ? {
    ...toHomeBook(latest), lastOpenedAt: latest.lastOpenedAt,
  } : null, [latest]);
  const nowForLastRead = useMemo(() => new Date(), [lastRead]);

  /// 刷新 = 真刷新：先同步扫描磁盘（library_scan_now 扫完才返回），再重读列表/库根。
  /// 顺序不能反：先读后扫读到的是扫描前的旧数据——「磁盘上新增/删掉 PDF，刷新却看不到」就是这么来的。
  const refreshFromDisk = useCallback(async () => {
    try {
      setBusy("扫描中…");
      const outcome = await call(CMD.LIBRARY_SCAN_NOW, {}, { timeoutMs: SCAN_TIMEOUT_MS });
      refresh();
      const added = outcome.added + outcome.revived;
      if (added + outcome.updated + outcome.removed === 0) {
        setStatus("已扫描 " + outcome.scanned + " 份文件，没有变化" + scanWarnings(outcome));
        return;
      }
      setStatus(
        "已扫描 " + outcome.scanned + " 份文件：新增 " + added + " 本，移除 " + outcome.removed + " 本" +
          (outcome.updated > 0 ? "，更新 " + outcome.updated + " 本" : "") + scanWarnings(outcome),
      );
    } catch (err) {
      const e = err as { code?: string; detail?: string };
      reportError("刷新失败：" + (e.code ?? "E_INTERNAL") + (e.detail ? " — " + e.detail : ""));
    } finally {
      setBusy("");
    }
  }, [refresh, reportError]);

  /// 添加文献库：路径只由系统文件管理器窗口给出（WebView2 没有可用的目录选择器，
  /// 手输绝对路径既容易打错，也会被反斜杠转义坑到）。
  const addLibrary = useCallback(async () => {
    let registered = false;
    try {
      setBusy("选择文件夹…");
      const picked = await call(CMD.LIBRARY_PICK_FOLDER, {}, { timeoutMs: PICK_FOLDER_TIMEOUT_MS });
      // 用户取消：什么都不做（不建库根、不动状态栏文案）。
      if (picked === null) return;
      setBusy("添加文献库…");
      const root = await call(CMD.LIBRARY_ROOT_ADD, { path: picked });
      registered = true;
      setStatus("已添加文献库：" + root.displayName);
      setBusy("扫描中…");
      // 同步扫描：拿到确定的完成时刻与计数，不再靠 sleep 猜（原来那个 2s 猜测等待已删）。
      const outcome = await call(CMD.LIBRARY_SCAN_NOW, { rootId: root.id }, { timeoutMs: SCAN_TIMEOUT_MS });
      const added = outcome.added + outcome.revived;
      setStatus("已加入 " + added + " 本文献（" + (added + outcome.updated)
        + " 本已提交后台索引）" + scanWarnings(outcome));
      refresh();
    } catch (err) {
      const e = err as { code?: string; detail?: string; message?: string };
      const action = registered ? "文献库已加入，扫描未完成，可刷新重试：" : "添加失败：";
      const reason = e.detail || e.message;
      reportError(action + (e.code ?? "E_INTERNAL") + (reason ? " — " + reason : ""));
    } finally {
      setBusy("");
    }
  }, [refresh, reportError]);

  const reindexAll = useCallback(async () => {
    try {
      setBusy("重建索引…");
      const started = await call(CMD.INDEX_REBUILD_ALL, {});
      setStatus("已提交 " + started.enqueued + " 本文献重建索引");
    } catch (err) {
      const e = err as { code?: string; detail?: string };
      reportError("重建失败：" + (e.code ?? "E_INTERNAL") + " — " + (e.detail ?? ""));
    } finally {
      setBusy("");
    }
  }, [reportError]);

  const [progress] = useState(() => new ProgressTransfers(
    documentId => call(CMD.PROGRESS_GET, { documentId }),
    value => call(CMD.PROGRESS_SAVE, { progress: value }),
  ));
  const saveProgress = useCallback((value: ReadingPosition) => {
    if (activeDocumentId === null) return;
    return progress.save(activeDocumentId, value).then(refreshHome);
  }, [activeDocumentId, progress, refreshHome]);
  const comparisonId = comparison?.id;
  const saveComparisonProgress = useCallback((value: ReadingPosition) => {
    if (comparisonId === undefined) return;
    return progress.save(comparisonId, value).then(refreshHome);
  }, [comparisonId, progress, refreshHome]);
  const libraryActions = {
    revision, busy: busy !== "", onAdd: () => void addLibrary(), onRefresh: () => void refreshFromDisk(),
    onReindex: () => void reindexAll(), onDialog: setRootDialog, onStatus: reportError,
  };

  return (
    <div className="lg-shell">
      {/* D15 / 14-A1：阅读模式不出现任何与阅读无关的区域，顶部导航整条不渲染，
          把阅读高度完整让给页面；返回主页由阅读器内的返回按钮与 Esc 承担。 */}
      {route !== "reader" ? (
        <header className="lg-header">
          <strong className="lg-brand"><img src={brandIcon} width="32" height="32" alt="" />Legere</strong>
          <nav className="lg-nav" aria-label="工作区">
            <button type="button" onClick={() => openRoute("home")} aria-current={route === "home" ? "page" : undefined} className={route === "home" ? "is-active" : ""}>主页</button>
            <button type="button" onClick={() => openRoute("library")} aria-current={route === "library" ? "page" : undefined} className={route === "library" ? "is-active" : ""}>文献库</button>
            <button type="button" onClick={() => openRoute("settings")} aria-current={route === "settings" ? "page" : undefined} className={route === "settings" ? "is-active" : ""}>设置</button>
            <button type="button" onClick={() => openRoute("about")} aria-current={route === "about" ? "page" : undefined} className={route === "about" ? "is-active" : ""}>关于</button>
          </nav>
          <IndexStatus busy={busy} message={status || (ready ? "就绪" : "连接中…")} />
        </header>
      ) : null}

      <main className={"lg-main" + (route === "home" ? " lg-home-stage" : "")}>
        {route === "home" && homePattern && <HomePattern seed={printSeed} />}
        {/* 主页常驻挂载：返回时不重置环位置与焦点书（13 §6），active 负责停掉按键/滚轮。 */}
        <HomeSpace
          books={books}
          onBookChange={homePattern ? redrawHomePattern : undefined}
          active={route === "home"}
          focusRequest={readerOpenCount}
          onOpenBook={openBook}
          onAddLibrary={() => void addLibrary()}
        />

        {/* 需求 5：上次阅读版块。只在主页显示，且不参与转盘几何。 */}
        {route === "home" && lastRead !== null ? (
          <LastReadCard doc={lastRead} now={nowForLastRead} onContinue={openBook} />
        ) : null}

        <LibraryBrowser active={route === "library"} {...libraryActions} onOpen={openBook} />

        {route === "reader" && activeDocumentId !== null ? (
          <div className={"lg-reader-workspace" + (comparison ? " is-split" : "")}>
            <div className="lg-reader-pane" ref={leftPane} role="region" aria-label="左侧文档"
              data-active={activePane === "left"} onPointerDownCapture={() => setActivePane("left")}
              onFocusCapture={() => setActivePane("left")}>
              <ReaderView key={readerOpenCount} documentId={activeDocumentId} initialPage={readerStartPage}
                onExit={leaveReader} onOpenBook={openPrimary} readProgress={progress.read} onProgress={saveProgress}
                shortcutsActive={!comparison || activePane === "left"} onInteraction={notifyInteraction}
                windowFullscreen={{ active: fullscreen, set: setFullscreen }}
                onOpenLibrary={() => setCatalogTarget("left")}
                hasComparison={comparison !== null} onPickComparison={() => setCatalogTarget("right")} />
            </div>
            {comparison && <div className="lg-reader-pane" ref={rightPane} role="region" aria-label="右侧文档"
              data-active={activePane === "right"} onPointerDownCapture={() => setActivePane("right")}
              onFocusCapture={() => setActivePane("right")}>
              <ReaderView key={comparison.request} documentId={comparison.id} initialPage={comparison.page} exitLabel="关闭右侧"
                onExit={closeComparison} onOpenBook={openComparison} readProgress={progress.read} onProgress={saveComparisonProgress}
                shortcutsActive={activePane === "right"} onInteraction={notifyInteraction}
                windowFullscreen={{ active: fullscreen, set: setFullscreen }}
                onOpenLibrary={() => setCatalogTarget("right")}
                hasComparison onPickComparison={() => setCatalogTarget("right")} />
            </div>}
          </div>
        ) : null}

        {route === "about" && <AboutPage />}

        {route === "settings" ? (
          <section className="lg-settings">
            <section className="lg-settings-section">
              <h2>外观</h2>
              <div className="lg-row">
                <span className="lg-row-label" id="ui-font-label">界面字号</span>
                <div className="lg-theme-choices" role="group" aria-labelledby="ui-font-label">
                  {UI_FONT_SIZES.map(size => (
                    <button key={size} type="button" aria-pressed={fontSize === size}
                      className={fontSize === size ? "is-active" : ""} onClick={() => setFontSize(size)}>
                      {size}%
                    </button>
                  ))}
                </div>
                <span className="lg-muted">调整菜单、书架和工具栏的文字。PDF 正文沿用阅读缩放。</span>
              </div>
              <div className="lg-row">
                <label className="lg-row-label" htmlFor="home-pattern">主页花纹</label>
                <input id="home-pattern" type="checkbox" checked={homePattern} onChange={e => setHomePattern(e.target.checked)} />
                <span className="lg-muted">在主页切换书籍时，自动生成新的草木花纹。</span>
              </div>
              <div className="lg-row">
                <span className="lg-row-label">主题来源</span>
                <div className="lg-theme-choices">
                  {THEME_SOURCE_OPTIONS.map((option) => (
                    <button
                      key={option.value}
                      type="button"
                      className={themeSource === option.value ? "is-active" : ""}
                      onClick={() => setThemeSource(option.value)}
                    >
                      {option.label}
                    </button>
                  ))}
                </div>
                <span className="lg-muted">跟随系统时只在 light / dark 之间切换</span>
              </div>
              <div className="lg-row">
                <span className="lg-row-label">主题</span>
                <div className="lg-theme-choices">
                  {(["light", "dark", "paper"] as ThemeName[]).map((name) => (
                    <button
                      key={name}
                      type="button"
                      className={theme === name ? "is-active" : ""}
                      disabled={themeSource === "system"}
                      onClick={() => setTheme(name)}
                    >
                      {name}
                    </button>
                  ))}
                </div>
              </div>
              <div className="lg-row">
                <span className="lg-row-label">暖色纸光罩</span>
                <input
                  type="checkbox"
                  checked={paperVeil}
                  disabled={theme !== "paper"}
                  onChange={(e) => setPaperVeil(e.target.checked)}
                />
                <span className="lg-muted">仅在 paper 主题生效</span>
              </div>
              <div className="lg-row">
                <span className="lg-row-label">页面色调</span>
                <div className="lg-theme-choices">
                  {PAGE_TONE_OPTIONS.map((option) => (
                    <button
                      key={option.value}
                      type="button"
                      className={pageTone === option.value ? "is-active" : ""}
                      onClick={() => setPageTone(option.value)}
                    >
                      {option.label}
                    </button>
                  ))}
                </div>
                <span className="lg-muted">
                  {theme === "dark"
                    ? (PAGE_TONE_OPTIONS.find((o) => o.value === pageTone)?.hint ?? "")
                    : "当前主题不生效；切到 dark 后按上面的选法应用（PDF 页面本身是纸白的，夜里刺眼）"}
                </span>
              </div>
            </section>
            <section className="lg-settings-section">
              <h2>阅读</h2>
              <div className="lg-row">
                <span className="lg-row-label">默认阅读模式</span>
                <div className="lg-theme-choices">
                  {DEFAULT_MODE_OPTIONS.map((option) => (
                    <button
                      key={option.value}
                      type="button"
                      className={defaultMode === option.value ? "is-active" : ""}
                      onClick={() => {
                        setDefaultMode(option.value);
                        persistSetting(READER_DEFAULT_MODE_KEY, option.value);
                      }}
                    >
                      {option.label}
                    </button>
                  ))}
                </div>
                <span className="lg-muted">仅对还没有阅读进度的文献生效</span>
              </div>
              <div className="lg-row">
                <span className="lg-row-label">默认缩放</span>
                <div className="lg-theme-choices">
                  {DEFAULT_SCALE_OPTIONS.map((scale) => (
                    <button
                      key={scale}
                      type="button"
                      className={defaultScale === scale ? "is-active" : ""}
                      onClick={() => {
                        setDefaultScale(scale);
                        persistSetting(READER_DEFAULT_SCALE_KEY, String(scale));
                      }}
                    >
                      {formatScaleOption(scale)}
                    </button>
                  ))}
                </div>
              </div>
            </section>
            <section className="lg-settings-section">
              <h2>快捷键（{keymapEntryCount()} 条）</h2>
              {KEYMAP.map((group) => (
                <div className="lg-keymap-group" key={group.title}>
                  <h3>{group.title}</h3>
                  <ul className="lg-keymap">
                    {group.entries.map((entry) => (
                      <li key={group.title + ":" + entry.keys.join("+") + ":" + entry.label}>
                        {entry.keys.map((key, index) => (
                          <kbd key={key + index}>{key}</kbd>
                        ))}
                        <span>{entry.label}</span>
                        {entry.note !== undefined ? <span className="lg-keymap-note">{entry.note}</span> : null}
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </section>
          </section>
        ) : null}
      </main>

      {rootDialog !== null && rootDialog.kind === "rename" ? (
        <RootRenameDialog
          root={rootDialog.root}
          onClose={() => setRootDialog(null)}
          onDone={(message) => {
            setRootDialog(null);
            setStatus(message);
            refresh();
          }}
        />
      ) : null}

      {rootDialog !== null && rootDialog.kind === "replace" ? (
        <RootReplaceDialog
          root={rootDialog.root}
          onClose={() => setRootDialog(null)}
          onDone={(message) => {
            setRootDialog(null);
            setStatus(message);
            refresh();
          }}
        />
      ) : null}

      {rootDialog !== null && rootDialog.kind === "remove" ? (
        <RootRemoveDialog
          root={rootDialog.root}
          onClose={() => setRootDialog(null)}
          onDone={(message) => {
            setRootDialog(null);
            setStatus(message);
            refresh();
          }}
        />
      ) : null}

      {readerActive && catalogTarget && <WorkspaceDialog label={catalogTarget === "right" ? "选择右侧文档" : "文献库目录"}
        onClose={() => setCatalogTarget(null)}>
        <section className="lg-overlay-panel lg-comparison-picker">
          <header><h2>{catalogTarget === "right" ? "选择右侧文档" : "文献库目录"}</h2>
            <button type="button" className="lg-btn" onClick={() => setCatalogTarget(null)}>取消</button>
          </header>
          <div className="lg-comparison-catalog">
            <LibraryBrowser active {...libraryActions} selectOnly
              disabledDocumentId={catalogTarget === "right" ? activeDocumentId ?? undefined : comparison?.id}
              onOpen={openCatalogDocument} />
          </div>
        </section>
      </WorkspaceDialog>}
      <GlobalSearch open={globalSearchOpen} onOpenBook={openSearchResult}
        onClose={() => useAppStore.getState().setGlobalSearchOpen(false)} />
    </div>
  );
}
