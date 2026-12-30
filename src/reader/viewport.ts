import { flushSync } from "react-dom";
import type { PageGeometry } from "../pdf-engine/types";
import { BURST_PREVIEWS, expandForPrefetch, type ReadMode, type RenderScheduler,
  type TurnPreview, type WindowPage } from "../render";
import { anchorAt, checkGeometry, restoreAnchor, type PagePosition } from "../render/page-index";
import type { Trace } from "../render/trace";
import { clampPage, type ReadyBook } from "./session";
import { ScrollWindow } from "./scroll-window";
import { needsTurnPreviews, planTurn, planTurnWarmup, type TurnPlan } from "./turns";

export interface PageSlotLayout extends PagePosition {
  failed: boolean;
  pin: string;
}
export interface WindowLayout {
  slots: PageSlotLayout[];
  scale: number;
}

type Point = { x: number; y: number };
const MEASUREMENT_LIMIT = 5;

function pageOf(node: Node | null) {
  const element = node instanceof Element ? node : node?.parentElement;
  return Number(element?.closest("[data-page]")?.getAttribute("data-page")) || 0;
}

function sameSlots(a: PageSlotLayout[], b: PageSlotLayout[]) {
  return a.length === b.length && a.every((slot, i) => {
    const next = b[i]!;
    return slot.pageNo === next.pageNo && slot.top === next.top && slot.left === next.left &&
      slot.geometry === next.geometry && slot.pin === next.pin && slot.failed === next.failed;
  });
}

/** One scroll owner. Changes are read in content coordinates, batched, then
 * committed with the corresponding scroll correction before publishing tiles. */
export class ReaderViewport {
  private readonly window = new ScrollWindow();
  private frame = 0;
  private closed = false;
  private geometry = new Map<number, PageGeometry>();
  private pending = new Set<number>();
  private deferred?: { page: number; frame: number };
  private failures = new Set<number>();
  private observer = new ResizeObserver(() => this.schedule());
  private previous?: WindowLayout;
  private expected?: Point;
  private remainder = { x: 0, y: 0 };
  private pointer?: Point;
  private gesture = false;
  private commit?: () => void;
  private move = true;
  private awaitingLanding = false;
  private pinnedNavigation = true;
  private nextScale: number;
  private scale: number;
  private mode: ReadMode;
  private current: number;
  private turn?: TurnPlan;
  private originY = 0;
  positioned = false;
  reveal = 0;

  constructor(private book: ReadyBook, private scheduler: RenderScheduler, private host: HTMLElement,
    private pages: HTMLElement, private onLayout: (layout: WindowLayout) => void,
    private onCurrent: (pageNo: number) => void, private onInteraction: () => void,
    private trace: Trace) {
    this.nextScale = this.scale = book.scale;
    this.mode = book.mode;
    this.current = book.target;
    if (book.failed) this.failures.add(book.target);
    this.observer.observe(host);
    host.addEventListener("scroll", this.scrolled, { passive: true });
    host.addEventListener("focusin", this.schedule);
    host.addEventListener("focusout", this.schedule);
    window.addEventListener("resize", this.schedule);
    document.addEventListener("selectionchange", this.schedule);
    this.flush();
  }

  get page() { return this.current; }
  get scrollRatio() {
    const height = this.host.scrollHeight + this.window.overflow;
    return height ? (this.host.scrollTop + this.window.offset) / height : 0;
  }

  private releaseNavigation() {
    this.pinnedNavigation = false;
    this.awaitingLanding = false;
    this.reveal = 0;
    this.onInteraction();
  }

  private scrolled = () => {
    if (!this.expected || Math.abs(this.expected.x - this.host.scrollLeft) > .75 ||
      Math.abs(this.expected.y - this.host.scrollTop) > .75) {
      this.remainder = { x: 0, y: 0 };
      this.releaseNavigation();
    }
    this.schedule();
  };
  schedule = () => {
    // At page 900 even a 0.3% change can move the page origin by a full
    // screen. Commit slot positions before the browser paints the corrected
    // scroll offset. Initial layout already runs in React's layout phase.
    if (!this.closed && !this.frame) this.frame = requestAnimationFrame(() => flushSync(this.flush));
  };

  jump = (page: number, reveal = false) => {
    const to = clampPage(page, this.book.doc.pageCount);
    const far = this.turn?.reserve?.at(-1);
    this.turn = this.mode === "single" && !reveal && !this.gesture
      ? planTurn(this.turn, this.current, to, performance.now(), this.book.doc.pageCount,
        this.book.sourceBytes, !!this.scheduler.getPageState(this.current)?.tiles.length,
        far !== undefined && this.scheduler.previewReady(far))
      : undefined;
    this.current = to;
    this.move = this.pinnedNavigation = true;
    this.reveal = reveal ? this.current : 0;
    this.flush();
    const turn = this.turn;
    if (turn && turn.misses < 2) {
      turn.misses = this.scheduler.getPageState(to)?.tiles.length ? 0 : turn.misses + 1;
    }
    // Only warm resources if the last geometry probe was admitted. At most
    // one text job per step, after visible draws, using the bounded text queue.
    const warm = turn && planTurnWarmup(turn, this.book.doc.pageCount, this.book.sourceBytes);
    if (warm && !this.gesture && !this.closed) {
      const { probe, page } = warm;
      if (!this.failures.has(page) && !this.failures.has(probe) &&
          (this.pending.has(probe) || this.book.index.get(probe) || this.geometry.has(probe))) {
        void this.scheduler.prefetchText([page]);
      }
    }
  };

  // A match near the foot of a page can leave the viewport centre on
  // the following page. This scroll belongs to the search command. Keep
  // the matched page active until the next real navigation or user scroll.
  revealAt(dx: number, dy: number) {
    this.awaitingLanding = false;
    this.host.scrollLeft += dx;
    this.host.scrollTop += dy;
    this.expected = { x: this.host.scrollLeft, y: this.host.scrollTop };
    this.window.positioned(this.host.scrollTop);
    this.remainder = { x: 0, y: 0 };
    this.pinnedNavigation = true;
    this.schedule();
  }

  changeMode(mode: ReadMode) {
    if (this.mode === mode) return;
    this.mode = mode;
    this.jump(this.current);
  }

  zoom(scale: number, point?: Point) {
    this.awaitingLanding = false;
    this.turn = undefined;
    this.pointer = point;
    this.gesture = !!point;
    this.nextScale = scale;
    this.commit = undefined;
    this.book.index.cancelRebuild();
    if (point) this.schedule();
    else {
      // Discrete keyboard, menu and fit commands are already coalesced by
      // React. Start their exact rasters in the input turn, before the RAF.
      this.settle(scale);
      this.flush();
    }
  }

  private settle = (scale: number) => {
    if (this.closed || this.nextScale !== scale) return;
    this.gesture = false;
    void this.book.index.prepareScale(scale, () => new Promise(resolve => requestAnimationFrame(() => resolve())))
      .then(commit => {
        if (this.closed || !commit || this.nextScale !== scale || this.gesture) return;
        this.commit = commit;
        this.schedule();
      });
  };

  retry = (page: number) => {
    if (this.failures.delete(page)) this.schedule();
    else this.scheduler.retry(page);
  };

  private measure(page: number, speculative = false) {
    if (this.pending.has(page) || this.failures.has(page) || this.geometry.has(page) || this.book.index.get(page)) return;
    this.pending.add(page);
    this.trace("measure", { pageNo: page });
    void this.book.doc.getPage(page).then(p => {
      if (!this.closed) this.geometry.set(page, checkGeometry(p.geometry));
    }).catch(() => {
      if (!this.closed && !speculative) this.failures.add(page);
      if (speculative) this.turn = undefined;
    }).finally(() => {
      this.pending.delete(page);
      this.schedule();
    });
  }

  // PDF.js does not cancel getPage. Stop adding speculative work when old
  // requests stall, and reserve one slot for the latest stable destination.
  // A burst of jumps replaces a single deferred target instead of building
  // an unbounded queue of obsolete pages in the worker.
  private measureTarget() {
    const page = this.current;
    if (this.deferred && (this.deferred.page !== page || this.pending.size < MEASUREMENT_LIMIT)) {
      cancelAnimationFrame(this.deferred.frame);
      this.deferred = undefined;
    }
    if (this.pending.size < MEASUREMENT_LIMIT) {
      this.measure(page);
      return;
    }
    if (this.deferred || this.pending.size > MEASUREMENT_LIMIT || this.pending.has(page) ||
        this.failures.has(page) || this.book.index.get(page)) return;
    const next = { page, frame: 0 };
    this.deferred = next;
    next.frame = requestAnimationFrame(() => {
      next.frame = requestAnimationFrame(() => {
        if (this.closed || this.deferred !== next) return;
        this.deferred = undefined;
        if (this.current === page) this.measure(page);
      });
    });
  }

  private box(page: number, width: number) {
    return this.book.index.box(page, this.scale, width, this.mode === "single");
  }
  private pageAt(y: number) {
    return this.mode === "single" ? this.current : this.book.index.pageAt(y, this.scale);
  }
  private occlusion() {
    const bar = this.host.querySelector(".lg-docsearch.is-compact");
    return bar ? Math.max(0, bar.getBoundingClientRect().bottom - this.host.getBoundingClientRect().top) : 0;
  }
  searchOrigin() {
    const top = this.host.scrollTop + this.window.offset - this.pages.offsetTop + this.occlusion();
    const pageNo = this.mode === "single" ? this.current : this.book.index.visible(top, 1, this.scale).first;
    const box = this.box(pageNo, this.host.clientWidth);
    return { pageNo, topY: (box.top + box.height - top) / this.scale };
  }

  private flush = () => {
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
    if (this.closed) return;
    const start = performance.now();
    const { host, pages, book } = this;
    const width = host.clientWidth;
    const hidden = this.occlusion();
    let height = host.clientHeight - hidden;
    if (width <= 0 || height <= 0) return;
    const originY = pages.offsetTop;
    const before = this.window.offset;
    const readTop = this.window.read(host.scrollTop, host.scrollHeight - host.clientHeight, host.clientHeight);
    const oldTop = readTop - this.originY + this.remainder.y;
    const oldLeft = host.scrollLeft + this.remainder.x;
    const x = this.pointer?.x ?? width / 2;
    const y = this.pointer?.y ?? hidden + height / 2;
    const zooming = this.scale !== this.nextScale;
    // A short destination can leave the centre on an estimated neighbour.
    // Correct that neighbour around the pinned page, even for a bottom-clamped
    // last page. A real scroll releases the pin; zoom keeps its own anchor.
    const anchorPage = this.pinnedNavigation && !zooming && this.geometry.size > 0
      ? this.current : this.pageAt(oldTop + y);
    const anchor = anchorAt(this.box(anchorPage, width), oldLeft, oldTop, x, y);
    const correction = zooming || !!this.commit || this.geometry.size > 0 || originY !== this.originY;
    this.pointer = undefined;
    this.originY = originY;
    this.scale = this.nextScale;
    this.commit?.();
    this.commit = undefined;
    for (const [n, geo] of this.geometry) book.index.measure(n, geo);
    this.geometry.clear();
    const single = this.mode === "single";
    const target = this.box(this.current, width);
    let top = oldTop, left = oldLeft;
    // The centre of an estimated sheet is not a user anchor. Keep an
    // explicit jump at the page origin until its actual size arrives,
    // unless a scroll, zoom or search reveal has taken ownership.
    const landing = this.move || this.awaitingLanding;
    if (landing) {
      this.awaitingLanding = !target.geometry;
      top = target.top - (single || this.current === 1 ? originY : hidden);
      left = 0;
    } else if (correction) {
      const restored = restoreAnchor(this.box(anchor.pageNo, width), anchor);
      top = restored.top;
      left = restored.left;
    }
    const total = single ? target.height : book.index.totalHeight(this.scale);
    const cssHeight = this.window.project(total, top, host.clientHeight) + "px";
    const offset = this.window.offset;
    // Pinned text may be far outside the physical slice. Prevent it from
    // enlarging the browser's scrollable overflow area.
    const overflow = this.window.overflow ? "clip" : "";
    if (pages.style.overflowY !== overflow) pages.style.overflowY = overflow;
    if (pages.style.height !== cssHeight) pages.style.height = cssHeight;
    // Ensure horizontal scrolling is possible before the React commit adds a wide slot.
    const first = this.pageAt(top + hidden), last = this.pageAt(top + hidden + height);
    let maxWidth = width;
    for (let p = first; p <= last; p++) maxWidth = Math.max(maxWidth, this.box(p, width).width);
    const cssWidth = maxWidth + "px";
    if (pages.style.width !== cssWidth) pages.style.width = cssWidth;
    if (this.move || correction || offset !== before || readTop !== host.scrollTop + before) {
      host.scrollLeft = left;
      host.scrollTop = originY + top - offset;
      this.expected = { x: host.scrollLeft, y: host.scrollTop };
      // Chromium may quantize scroll offsets at each wheel step. Carry only
      // rounding error, never the distance lost when clamped at an edge.
      const dx = left - this.expected.x, dy = originY + top - offset - this.expected.y;
      this.remainder = { x: Math.abs(dx) <= 1 ? dx : 0, y: Math.abs(dy) <= 1 ? dy : 0 };
    }
    this.window.positioned(host.scrollTop);
    this.move = false;
    this.positioned = true;
    height = host.clientHeight - hidden;
    top = host.scrollTop + offset - originY + hidden;
    left = host.scrollLeft;
    const range = single ? { first: this.current, last: this.current } : book.index.visible(top, height, this.scale);
    // An anchored zoom writes an expected scroll, even when it moves the
    // destination offscreen. Use the clamped viewport so a visible footer
    // match or last-page jump stays active even if another page is central.
    if (this.pinnedNavigation && !landing && (this.current < range.first || this.current > range.last)) {
      this.releaseNavigation();
    }
    if (!single && !this.pinnedNavigation) this.current = this.pageAt(top + height / 2);
    this.onCurrent(this.current);
    const pins = new Map<number, string>();
    const pin = (n: number, reason: string) => {
      if (n > 0 && n <= book.doc.pageCount && (!single || n === this.current)) pins.set(n, reason);
    };
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) {
      // A DOM selection can span two readers whose page numbers are unrelated.
      const a = pages.contains(selection.anchorNode) ? pageOf(selection.anchorNode) : 0;
      const b = pages.contains(selection.focusNode) ? pageOf(selection.focusNode) : 0;
      if (a && b) for (let i = Math.min(a, b); i <= Math.max(a, b); i++) pin(i, "selection");
      else pin(a || b, "selection");
    }
    if (pages.contains(document.activeElement)) pin(pageOf(document.activeElement), "focus");
    if (this.reveal) pin(this.reveal, "search");
    const { first: min, last: max } = expandForPrefetch(range, book.doc.pageCount, single ? 0 : 2);
    const ids = new Set(pins.keys());
    for (let n = min; n <= max; n++) ids.add(n);
    const slots: PageSlotLayout[] = [];
    const measured: WindowPage[] = [];
    this.measureTarget();
    // Visible pages take precedence over both buffers and distant pins.
    for (let n=range.first; n<=range.last && this.pending.size < MEASUREMENT_LIMIT; n++) this.measure(n);
    for (const n of Array.from(ids).sort((a,b) => a - b)) {
      const box = this.box(n, width);
      slots.push({ ...box, top: box.top - offset, failed: this.failures.has(n), pin: pins.get(n) ?? "" });
      if (box.geometry && n >= min && n <= max) measured.push({ ...box, geometry: box.geometry });
      else if (!box.geometry && this.pending.size < MEASUREMENT_LIMIT) this.measure(n);
    }
    // Only predict after a one-page user step. A stalled prediction cannot
    // occupy the last measurement slot or trigger a visible error.
    let turnPage: WindowPage | undefined;
    let turnPreviews: TurnPreview[] | undefined;
    if (single && this.turn && !this.gesture) {
      const step = this.turn.next - this.current;
      // A long-running preview keeps its position even as it approaches
      // the user. It shares the usual raster and geometry budgets.
      const { previews, exact, reserve } = this.turn;
      if (reserve) for (const n of reserve) {
        const box = this.box(n, width);
        if (box.geometry) (turnPreviews ??= []).push({ ...box, geometry: box.geometry, reserved: true });
        else if (this.pending.size < MEASUREMENT_LIMIT - 1) this.measure(n, true);
      }
      // Allow one extra frame for the worker to resolve near geometry.
      const drawPreviews = needsTurnPreviews(this.turn);
      const horizon = previews ? BURST_PREVIEWS + 1 : 1;
      for (let i = 1; i <= horizon; i++) {
        const n = this.current + step * i;
        if (n < 1 || n > book.doc.pageCount) break;
        const box = this.box(n, width);
        if (box.geometry) {
          if (i > BURST_PREVIEWS) continue;
          const measuredPage = { ...box, geometry: box.geometry };
          if (drawPreviews && !reserve?.includes(n) && (turnPreviews?.length ?? 0) < BURST_PREVIEWS) {
            (turnPreviews ??= []).push(measuredPage);
          }
          if (exact && i === 1) turnPage = measuredPage;
        } else if (this.pending.size < MEASUREMENT_LIMIT - 1) this.measure(n, true);
      }
    }
    this.scheduler.setViewport({
      mode: this.mode, currentPage: this.current, scale: this.scale, gesture: this.gesture, onSettled: this.settle,
      pixelRatio: window.devicePixelRatio || 1, scrollTop: top, scrollLeft: left,
      viewportHeight: height, viewportWidth: width, pages: measured, turnPage, turnPreviews,
    });
    if (this.previous?.scale !== this.scale || !sameSlots(this.previous.slots, slots)) {
      this.previous = { slots, scale: this.scale };
      this.onLayout(this.previous);
    }
    this.trace("layout", { slots: slots.length, visible: range.last - range.first + 1, pins: pins.size,
      known: book.index.knownCount, pageNo: this.current, pendingMeasurements: this.pending.size,
      ms: performance.now() - start });
  };

  dispose() {
    this.closed = true;
    this.book.index.cancelRebuild();
    if (this.frame) cancelAnimationFrame(this.frame);
    if (this.deferred) cancelAnimationFrame(this.deferred.frame);
    this.observer.disconnect();
    this.host.removeEventListener("scroll", this.scrolled);
    this.host.removeEventListener("focusin", this.schedule);
    this.host.removeEventListener("focusout", this.schedule);
    window.removeEventListener("resize", this.schedule);
    document.removeEventListener("selectionchange", this.schedule);
  }
}
