import { memo, useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore, type ReactElement } from "react";
import { API_ERROR_TEXT, isApiErrorCode } from "../contracts/errors";
import type { TextContentHandle } from "../pdf-engine/types";
import type { RenderScheduler } from "../render";
import { releaseDetachedBitmap } from "../render/bitmap";
import type { Trace } from "../render/trace";
import type { SearchCursor } from "./search/doc-search";
import type { PackedRanges } from "./search/packed-hits";
import type { PageSlotLayout } from "./viewport";
import { mountHighlights } from "./highlight";
import { mountTextLayer } from "./text-layer";

interface PageSlotProps {
  layout: PageSlotLayout;
  scheduler: RenderScheduler;
  trace: Trace;
  highlights: PackedRanges | null;
  cursor: SearchCursor | null;
  revealHighlight: (cursor: SearchCursor, boxes: DOMRect[]) => void;
  onRetry: (page: number) => void;
}

export const PageSlot = memo(function PageSlot({
  layout, scheduler, trace, highlights, cursor, revealHighlight, onRetry,
}: PageSlotProps): ReactElement {
  const { pageNo, top, left, width, height, geometry, failed, pin } = layout;
  const hostRef = useRef<HTMLDivElement>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  const subscribe = useCallback((notify: () => void) => scheduler.subscribe(pageNo, notify), [scheduler, pageNo]);
  const snapshot = useCallback(() => scheduler.getPageState(pageNo), [scheduler, pageNo]);
  const state = useSyncExternalStore(subscribe, snapshot);
  const error = failed ? "E_PDF" : state?.error?.code;

  // Keep text nodes stable across zoom. Canvas, highlights and selection share
  // the same transform from the rotated PDF viewport to the rounded CSS box.
  const recoverText = useRef<((content?: TextContentHandle) => void) | null>(null);
  useEffect(() => {
    const host = layerRef.current;
    if (!host || !geometry) return;
    let destroy: (() => void) | undefined;
    const request = new AbortController();
    const install = (content: TextContentHandle) => {
      if (request.signal.aborted || destroy) return;
      recoverText.current = null;
      if (!content.items.some(item => item.str.trim())) return;
      try {
        destroy = mountTextLayer(host, content, 1, geometry.heightPt).destroy;
        trace("selectable", { pageNo });
      } catch { trace("text-error", { pageNo }); }
    };
    const load = (allowRetry: boolean) => {
      void scheduler.getTextContent(pageNo, { signal: request.signal, layer: true }).then(install, () => {
        if (request.signal.aborted || destroy) return;
        trace("text-error", { pageNo });
        // A zoom can retry a failed extraction once per mount. A later
        // search can always supply its own successful read at no extra cost.
        recoverText.current = content => {
          if (content) install(content);
          else if (allowRetry) {
            recoverText.current = null;
            load(false);
          }
        };
      });
    };
    load(true);
    return () => { recoverText.current = null; request.abort(); destroy?.(); };
  }, [pageNo, scheduler, geometry, trace]);
  useEffect(() => { recoverText.current?.(); }, [width, height]);

  const active = useRef<SearchCursor | null>(null);
  const mounted = useRef<{ ranges: typeof highlights; layer: ReturnType<typeof mountHighlights> } | null>(null);
  useLayoutEffect(() => {
    active.current = cursor;
    if (cursor && mounted.current?.ranges === highlights) {
      revealHighlight(cursor, mounted.current.layer.activate(cursor.rangeIndex));
    }
  }, [cursor, highlights, revealHighlight]);
  useEffect(() => {
    const host = layerRef.current;
    if (!host || !geometry || !highlights?.length) return;
    let live = true;
    const request = new AbortController();
    void scheduler.getTextContent(pageNo, { signal: request.signal, layer: true }).then(content => {
      if (!live) return;
      recoverText.current?.(content);
      const layer = mountHighlights(host, content, highlights, 1, geometry.heightPt);
      mounted.current = { ranges: highlights, layer };
      const selected = active.current;
      if (selected) revealHighlight(selected, layer.activate(selected.rangeIndex));
    }).catch(() => { if (live) trace("highlight-error", { pageNo }); });
    return () => {
      live = false;
      request.abort();
      mounted.current?.layer.destroy();
      mounted.current = null;
    };
  }, [highlights, pageNo, scheduler, geometry, revealHighlight, trace]);

  useLayoutEffect(() => {
    if (state?.tiles.length && hostRef.current?.isConnected) {
      trace("canvas", { pageNo, tiles: state.tiles.length, scale: state.scale ?? 0, ready: state.state === "ready" });
    }
  }, [pageNo, state, trace]);

  return (
    <div className="lg-page" data-page={pageNo} ref={hostRef} role="group" aria-label={`第 ${pageNo} 页`}
      data-pin={pin || undefined} style={{ width, height, top, left }}>
      {state?.tiles.map(tile => (
        <CanvasHost key={tile.key} canvas={tile.canvas} bounds={tile.bounds} width={width} height={height} />
      ))}
      {!state?.tiles.length || error ? (
        <div className="lg-page-placeholder" data-loading={!error && !pin || undefined} aria-hidden={!error}>
          {error ? (
            <>
              <span>{isApiErrorCode(error) ? API_ERROR_TEXT[error] : "无法加载此页"}</span>
              <button type="button" className="lg-btn" onClick={() => onRetry(pageNo)}>重试</button>
            </>
          ) : null}
        </div>
      ) : null}
      {geometry && <div ref={layerRef} style={{ position: "absolute", top: 0, left: 0,
        width: geometry.widthPt, height: geometry.heightPt, transformOrigin: "0 0",
        transform: `scale(${width / geometry.widthPt}, ${height / geometry.heightPt})` }} />}
    </div>
  );
}, (a,b) => a.layout.pageNo === b.layout.pageNo && a.layout.geometry === b.layout.geometry &&
  a.layout.top === b.layout.top && a.layout.left === b.layout.left && a.layout.width === b.layout.width &&
  a.layout.height === b.layout.height && a.layout.failed === b.layout.failed && a.layout.pin === b.layout.pin &&
  a.highlights === b.highlights && a.cursor === b.cursor && a.scheduler === b.scheduler && a.trace === b.trace &&
  a.onRetry === b.onRetry && a.revealHighlight === b.revealHighlight);

function CanvasHost({ canvas, bounds, width, height }: {
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
  bounds: { x: number; y: number; w: number; h: number };
}): ReactElement {
  const ref = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const host = ref.current;
    if (host === null) return;
    host.appendChild(canvas);
    return () => {
      if (canvas.parentElement === host) host.removeChild(canvas);
      releaseDetachedBitmap(canvas);
    };
  }, [canvas]);
  // Compute shared endpoints once on the WebView layout grid. Rounding a
  // 1/16 CSS px is representable on the 1/64 grid at 100/125/150/175/200% DPI.
  const edge = (value: number) => Math.round(value * 16) / 16;
  const left = edge(bounds.x * width), top = edge(bounds.y * height);
  return <div className="lg-page-canvas" aria-hidden="true" ref={ref} style={{
    left, top, width: edge((bounds.x + bounds.w) * width) - left,
    height: edge((bounds.y + bounds.h) * height) - top,
  }} />;
}
