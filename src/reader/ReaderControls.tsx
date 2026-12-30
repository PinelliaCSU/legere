import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type RefObject, type ReactNode } from "react";
import { formatScale } from "./zoom";

export function ReaderBack({ onExit }: { onExit: () => void }) {
  return <button type="button" className="lg-reader-back lg-reader-corner" title="返回主页" onClick={onExit}>
    <span className="lg-arrow lg-arrow-back" aria-hidden="true" />主页
  </button>;
}

export function ReaderDock({ page, pageCount, menuOpen, onPage, onOpenJump, onToggleMenu }: {
  page: number;
  pageCount: number;
  menuOpen: boolean;
  onPage: (page: number) => void;
  onOpenJump: (event: MouseEvent<HTMLButtonElement>) => void;
  onToggleMenu: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  return <div className="lg-reader-dock" role="group" aria-label="阅读导航">
    <button type="button" title="上一页" aria-label="上一页" disabled={page <= 1 || !pageCount}
      onClick={() => onPage(page - 1)}>
      <span className="lg-arrow" aria-hidden="true" />
    </button>
    {pageCount > 0 && <button type="button" className="lg-page-capsule" aria-live="polite" aria-atomic="true"
      title="跳页" aria-label={`第 ${page} 页，共 ${pageCount} 页，跳页`} onClick={onOpenJump}>
      <b>{page}</b><span aria-hidden="true">/</span>{pageCount}
    </button>}
    <button type="button" title="下一页" aria-label="下一页" disabled={page >= pageCount}
      onClick={() => onPage(page + 1)}>
      <span className="lg-arrow lg-arrow-next" aria-hidden="true" />
    </button>
    <button type="button" className="lg-reader-menu-btn" title="阅读选项" aria-label="阅读选项"
      aria-haspopup="menu" aria-expanded={menuOpen} aria-controls="lg-reader-menu" onClick={onToggleMenu}>
      <span className="lg-more-dots" aria-hidden="true" />
    </button>
  </div>;
}

export function ReaderProgress({ page, pageCount }: { page: number; pageCount: number }) {
  if (!pageCount) return null;
  return <div className="lg-reader-progress" aria-hidden="true">
    <span style={{ width: Math.round(page / pageCount * 100) + "%" }} />
  </div>;
}

export function ReaderMenu({ panelRef, atPointer, children }: {
  panelRef: RefObject<HTMLDivElement | null>;
  atPointer: boolean;
  children: ReactNode;
}) {
  return <div className={"lg-reader-menu" + (atPointer ? " at-pointer" : "")} id="lg-reader-menu"
    role="menu" aria-label="阅读选项" ref={panelRef}>{children}</div>;
}

export function ReaderZoom({ scale, onStep, onReset }: {
  scale: number;
  onStep: (direction: 1 | -1) => void;
  onReset: () => void;
}) {
  return <div className="lg-reader-menu-row">
    <span className="lg-reader-menu-label">缩放</span>
    <button type="button" className="lg-reader-menu-step" title="缩小（-）" onClick={() => onStep(-1)}>−</button>
    <span className="lg-reader-menu-value">{formatScale(scale)}</span>
    <button type="button" className="lg-reader-menu-step" title="放大（+）" onClick={() => onStep(1)}>+</button>
    <button type="button" className="lg-reader-menu-item" title="恢复默认（0）" onClick={onReset}>1:1</button>
  </div>;
}

export function ReaderJump({ inputRef, draft, pageCount, onPage, onClose }: {
  inputRef: RefObject<HTMLInputElement | null>;
  draft: RefObject<string>;
  pageCount: number;
  onPage: (page: number) => void;
  onClose: () => void;
}) {
  const jump = () => {
    const input = inputRef.current;
    if (!input) return;
    const page = Number.parseInt(input.value.trim(), 10);
    if (!Number.isFinite(page)) return;
    onPage(page);
    draft.current = "";
    input.value = "";
    onClose();
  };
  return <div className="lg-reader-menu-pair" onKeyDown={event => {
    if (event.key !== "Escape" && !(event.key === "Enter" && event.target === inputRef.current)) return;
    event.stopPropagation();
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    event.preventDefault();
    if (event.key === "Enter") jump();
    else onClose();
  }}>
    <input ref={inputRef} className="lg-reader-menu-input" type="number" min={1} max={pageCount || undefined}
      placeholder="页码" aria-label="跳转页码" defaultValue={draft.current}
      onChange={event => { draft.current = event.target.value; }} />
    <button type="button" className="lg-reader-menu-fit" title="跳到输入的页码" onClick={jump}>跳页</button>
  </div>;
}

export function useReaderMenu(hostRef: RefObject<HTMLDivElement | null>) {
  const [open, setOpen] = useState(false);
  const [point, setPoint] = useState<{ x: number; y: number } | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const draft = useRef("");
  const opener = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    const host = hostRef.current;
    if (!open || !point || !panel || !host) return;
    const position = () => {
      const right = host.getBoundingClientRect().right;
      panel.style.left = Math.max(8, Math.min(point.x, right - panel.offsetWidth - 8)) + "px";
      panel.style.top = Math.max(8, Math.min(point.y, window.innerHeight - panel.offsetHeight - 8)) + "px";
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(panel);
    observer.observe(host);
    window.addEventListener("resize", position);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", position);
      panel.style.removeProperty("left");
      panel.style.removeProperty("top");
    };
  }, [hostRef, open, point]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const contextMenu = (event: globalThis.MouseEvent) => {
      if (event.target instanceof Element && event.target.closest("input, textarea, select, .lg-docsearch")) return;
      event.preventDefault();
      opener.current = null;
      setPoint({ x: event.clientX, y: event.clientY });
      setOpen(true);
    };
    host.addEventListener("contextmenu", contextMenu);
    return () => host.removeEventListener("contextmenu", contextMenu);
  }, [hostRef]);

  useEffect(() => {
    const host = hostRef.current;
    if (!open || !host) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Element &&
          !event.target.closest(".lg-reader-menu, .lg-reader-menu-btn, .lg-page-capsule")) setOpen(false);
    };
    host.addEventListener("pointerdown", outside);
    return () => host.removeEventListener("pointerdown", outside);
  }, [hostRef, open]);

  const dismiss = useCallback(() => setOpen(false), []);
  const close = useCallback(() => {
    setOpen(false);
    (opener.current ?? hostRef.current)?.focus({ preventScroll: true });
  }, [hostRef]);
  const focusJump = useRef(false);
  useLayoutEffect(() => {
    if (open && focusJump.current) inputRef.current?.focus({ preventScroll: true });
    focusJump.current = false;
  }, [open]);
  const openJump = (event: MouseEvent<HTMLButtonElement>) => {
    opener.current = event.currentTarget;
    focusJump.current = !open;
    inputRef.current?.focus({ preventScroll: true });
    setPoint(null);
    setOpen(true);
  };
  const toggle = (event: MouseEvent<HTMLButtonElement>) => {
    opener.current = event.currentTarget;
    setPoint(null);
    setOpen(value => !value);
  };
  return { open, atPointer: point !== null, panelRef, inputRef, draft, close, dismiss, openJump, toggle };
}
