// Bitmap jobs and text extraction have independent lifetimes. Requests for the
// same page text share both the in-flight promise and a bounded document cache.
import type { DocumentHandle, RenderTaskHandle, TextContentHandle } from "../pdf-engine/types";
import { previousCoverage } from "./coverage";
import { retireBitmap } from "./bitmap";
import { BoundedLru } from "./lru";
import { TextQueue } from "./text-queue";
import type { TextRequest } from "./types";
import type { Trace } from "./trace";
import { planTiles, type TileBitmap, type TileSpec } from "./tiles";
import { DEFAULT_BUDGET, type PageRenderState, type RenderBudget, type RenderScheduler, type ViewportState } from "./types";

const TEXT_PREFETCH_CONCURRENCY = 2;
// Reuse nearby raster resolutions during a zoom burst. Page layout and
// text selection always use the requested scale, even during this interval.
const RASTER_STEP = 2 ** 0.25; // Four raster steps per octave.
const INITIAL_QUIET_MS = 100;

type RenderJob = { cancel?: RenderTaskHandle["cancel"]; pixels: number; previewPage?: number };

function engineClosed(): Error {
  return Object.assign(new Error("文档未打开或已关闭"), { code: "E_CANCELED" });
}

export class RenderSchedulerImpl implements RenderScheduler {
  private doc: DocumentHandle | null = null;
  private viewport: ViewportState | null = null;
  private budget = { ...DEFAULT_BUDGET };
  private disposed = false;
  private readonly states = new Map<number, PageRenderState>();
  constructor(private readonly trace: Trace = () => {}) {}
  private readonly listeners = new Map<number, Set<() => void>>();
  private readonly dirty = new Set<number>();
  private notificationFrame = 0;
  private resumeEdges = false;
  private protectedBytes = 0;
  private readonly inFlight = new Map<string, RenderJob>();
  private readonly bitmaps = new BoundedLru<TileBitmap, string>(DEFAULT_BUDGET.cacheBytes);
  private wanted: TileSpec[] = [];
  private spares: TileSpec[] = [];
  private readonly finishedPrefetch = new Set<string>();
  private readonly previews = new Set<string>();
  private readonly errors = new Map<number, NonNullable<PageRenderState["error"]>>();
  private readonly texts = new TextQueue();
  private readonly textCache = new BoundedLru<TextContentHandle>(64 * 1024 * 1024);
  private direction: -1 | 0 | 1 = 0;
  private docGeneration = 0;
  private rasterScale = 0;
  private gestureAt = 0;
  private gestureInterval = 0;
  private settleTimer: ReturnType<typeof setTimeout> | undefined;

  setDocument(doc: DocumentHandle | null): void {
    this.docGeneration++;
    clearTimeout(this.settleTimer);
    this.settleTimer = undefined;
    this.rasterScale = 0;
    this.gestureAt = 0;
    this.gestureInterval = 0;
    for (const job of this.inFlight.values()) job.cancel?.();
    this.inFlight.clear();
    for (const key of this.bitmaps.keys()) this.releaseBitmap(this.bitmaps.peek(key)?.canvas);
    this.bitmaps.clear();
    this.textCache.clear();
    this.texts.clear();
    this.states.clear();
    this.errors.clear();
    this.finishedPrefetch.clear();
    this.previews.clear();
    this.protectedBytes = 0;
    this.viewport = null;
    this.wanted = [];
    this.spares = [];
    this.doc = doc;
    if (this.notificationFrame) cancelAnimationFrame(this.notificationFrame);
    this.notificationFrame = 0;
    this.resumeEdges = false;
    this.dirty.clear();
    for (const page of this.listeners.values()) for (const cb of page) cb();
  }

  setViewport(v: ViewportState): void {
    const last = this.viewport;
    if (!last || last.scale !== v.scale) this.direction = 0;
    else if (v.scrollTop !== last.scrollTop) this.direction = v.scrollTop > last.scrollTop ? 1 : -1;
    this.viewport = v;
    this.texts.focus(v.currentPage ?? v.pages.find(p => p.top + p.height > v.scrollTop)?.pageNo ?? 0);
    if (last?.gesture !== v.gesture || last?.scale !== v.scale || last?.pixelRatio !== v.pixelRatio || last?.mode !== v.mode) {
      clearTimeout(this.settleTimer);
      this.settleTimer = undefined;
      const ratio = this.rasterScale > 0 ? v.scale / this.rasterScale : 1;
      if (!last || !v.gesture || last.pixelRatio !== v.pixelRatio || last.mode !== v.mode ||
          ratio < 1 / RASTER_STEP || ratio > RASTER_STEP) {
        this.rasterScale = v.scale;
      }
      if (v.gesture) {
        // Only scale changes postpone refinement. Panning and geometry
        // updates should be reflected in the final plan without delaying it.
        const now = performance.now();
        const interval = now - this.gestureAt;
        // A high-refresh trackpad can finish much sooner than a slow wheel.
        // Decay recent gaps gradually so one pair of closely spaced events
        // doesn't trigger a wasteful refinement in the middle of a slow burst.
        this.gestureInterval = last?.gesture
          ? Math.min(100, Math.max(interval, this.gestureInterval * 0.8)) : 0;
        const quiet = !last?.gesture ? INITIAL_QUIET_MS
          : Math.max(36, Math.min(110, Math.ceil(10 + 1.16 * this.gestureInterval)));
        this.gestureAt = now;
        this.settleTimer = setTimeout(() => {
          this.settleTimer = undefined;
          if (!this.viewport || this.disposed) return;
          this.rasterScale = this.viewport.scale;
          const settled = this.viewport;
          this.setViewport({ ...settled, gesture: false });
          settled.onSettled?.(settled.scale);
        }, quiet);
      }
    }
    this.spares = this.wanted.filter(t => !t.visible);
    this.wanted = planTiles(v, this.budget.prefetchPages, this.direction,
      pageNo => this.states.get(pageNo)?.tiles.at(-1)?.scale ?? null, this.rasterScale);
    const keys = new Set(this.wanted.map(t => t.key));
    const visible = new Set(this.wanted.filter(t => t.visible).map(t => t.key));
    const preparing = v.turnPreviews && new Set(this.wanted.filter(t => t.preview).map(t => t.key));
    const needsVisible = this.wanted.some(t => t.visible && !this.bitmaps.peek(t.key) && !this.inFlight.has(t.key) && !this.errors.has(t.pageNo));
    for (const [key, job] of this.inFlight) {
      // A slow preview of the newly visible page can finish before the exact
      // tiles. Keep this job only until the next page, seek or scale change.
      if (job.previewPage !== undefined && v.mode === "single" && v.currentPage === job.previewPage &&
          !v.gesture && last?.mode === "single" && last.scale === v.scale && last.pixelRatio === v.pixelRatio &&
          this.budget.maxConcurrent > 1 && this.wanted.some(t => t.visible && !this.bitmaps.peek(t.key))) continue;
      if (!keys.has(key) || (needsVisible && !visible.has(key) && !preparing?.has(key))) {
        this.inFlight.delete(key);
        job.cancel?.();
        this.trace("tile-cancel");
      }
    }
    for (const key of this.finishedPrefetch) if (!keys.has(key)) this.finishedPrefetch.delete(key);
    for (const key of keys) this.bitmaps.get(key);
    this.pump();
    this.trace("viewport", { ...this.metrics(), rasterScale: this.rasterScale, displayScale: v.scale, dpr: v.pixelRatio ?? 1 });
  }

  setBudget(b: Partial<RenderBudget>): void {
    this.budget = { ...this.budget, ...b };
    this.bitmaps.budgetBytes = this.budget.cacheBytes;
    if (this.viewport) this.setViewport(this.viewport);
  }

  getPageState(pageNo: number) { return this.states.get(pageNo); }
  previewReady(pageNo: number) {
    return this.wanted.some(tile => tile.pageNo === pageNo && tile.preview && this.bitmaps.peek(tile.key));
  }

  retry(pageNo: number): void {
    this.errors.delete(pageNo);
    this.pump();
  }

  subscribe(pageNo: number, cb: () => void): () => void {
    let subscribers = this.listeners.get(pageNo);
    if (!subscribers) this.listeners.set(pageNo, subscribers = new Set());
    subscribers.add(cb);
    return () => {
      subscribers.delete(cb);
      if (subscribers.size === 0) this.listeners.delete(pageNo);
    };
  }

  private notify(pageNo: number): void {
    if (!this.listeners.has(pageNo)) return;
    this.dirty.add(pageNo);
    if (this.notificationFrame) return;
    const publish = () => {
      this.notificationFrame = 0;
      const changed = Array.from(this.dirty);
      this.dirty.clear();
      for (const no of changed) for (const cb of this.listeners.get(no) ?? []) cb();
      if (this.resumeEdges) {
        this.resumeEdges = false;
        this.pump();
      }
    };
    if (typeof requestAnimationFrame === "undefined") publish();
    else this.notificationFrame = requestAnimationFrame(publish);
  }

  metrics() {
    let inFlightPixels = 0;
    for (const job of this.inFlight.values()) inFlightPixels += job.pixels;
    return { bitmapBytes: this.bitmaps.used, textBytes: this.textCache.used, inFlight: this.inFlight.size,
      textRunning: this.texts.running, textQueued: this.texts.queued,
      inFlightPixels, subscribers: this.listeners.size, protectedBytes: this.protectedBytes,
      overBudget: this.protectedBytes > this.budget.cacheBytes };
  }

  private releaseBitmap(canvas?: HTMLCanvasElement) {
    // The DOM can still display this bitmap for one frame. Never clear it while attached.
    if (canvas) retireBitmap(canvas);
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
    this.setDocument(null);
  }
  /// 取某页文本：缓存优先，在途优先，都没有才真的解析。渲染、文本层、搜索共用这一条路径。
  getTextContent(pageNo: number, request?: TextRequest): Promise<TextContentHandle> {
    if (request?.signal.aborted) return Promise.reject(request.signal.reason);
    const cached = this.textCache.get(pageNo);
    if (cached !== undefined) return Promise.resolve(cached);
    const doc = this.doc;
    if (doc === null || this.disposed) return Promise.reject(engineClosed());

    const generation = this.docGeneration;
    return this.texts.request(pageNo, async () => {
      const page = await doc.getPage(pageNo);
      const text = await page.getTextContent();
      // 切文档期间解析出来的旧书文本只返回给当时的调用方，不污染新书的缓存。
      if (this.docGeneration === generation && !this.disposed) {
        // Account for joined text, item strings, coordinates and the offset array.
        const bytes = 256 + text.text.length * 2 + text.items.reduce((sum, item) => sum + 72 + item.str.length * 2, 0);
        if (bytes <= this.textCache.budgetBytes) {
          this.textCache.set(pageNo, text, bytes);
          this.textCache.evict();
        }
      }
      return text;
    }, request);
  }

  /// 批量预热文本（空闲预取、搜索扫描用）。并发受限，失败静默：
  /// 真正的错误留给该页渲染或搜索自己去报，预取不该打断阅读。
  async prefetchText(
    pageNos: number[],
    opts?: { concurrency?: number; shouldContinue?: () => boolean },
  ): Promise<void> {
    const generation = this.docGeneration;
    const queue = [...pageNos];
    const concurrency = Math.max(1, Math.min(opts?.concurrency ?? TEXT_PREFETCH_CONCURRENCY, 4));
    const shouldContinue = opts?.shouldContinue;
    const worker = async (): Promise<void> => {
      for (;;) {
        if (!this.texts.canPrefetch || generation !== this.docGeneration || (shouldContinue !== undefined && !shouldContinue())) return;
        const pageNo = queue.shift();
        if (pageNo === undefined) return;
        try {
          await this.getTextContent(pageNo);
        } catch {
          // 预取失败不影响阅读。
        }
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  }

  private pump(): void {
    if (!this.doc || this.disposed) return;
    this.publish();
    // During very fast consecutive turns start the current page first.
    // Use at most two remaining jobs for short previews, retaining the same
    // concurrency and byte caps. Full-resolution work always makes progress.
    if (this.viewport?.turnPreviews && this.budget.maxConcurrent > 1 &&
        this.protectedBytes < this.budget.cacheBytes && this.inFlight.size < this.budget.maxConcurrent) {
      const first = this.wanted.find(t => t.visible && !this.bitmaps.peek(t.key) && !this.errors.has(t.pageNo));
      if (first && !this.inFlight.has(first.key)) void this.render(this.doc, first);
      let slots = Math.min(2, this.budget.maxConcurrent - 1) -
        this.wanted.filter(t => t.preview && this.inFlight.has(t.key)).length;
      for (const tile of this.wanted) {
        if (slots <= 0 || this.inFlight.size >= this.budget.maxConcurrent) break;
        if (!tile.preview || this.bitmaps.peek(tile.key) || this.inFlight.has(tile.key) ||
            this.finishedPrefetch.has(tile.key) || this.errors.has(tile.pageNo)) continue;
        void this.render(this.doc, tile);
        slots--;
      }
    }
    // A prefetch must not get ahead of a visible tile, including when the
    // visible working set alone is larger than the configurable LRU budget.
    let awaitingVisible = false;
    for (const tile of this.wanted) {
      if (this.inFlight.size >= this.budget.maxConcurrent) break;
      if (tile.preview) continue;
      if (this.bitmaps.peek(tile.key) || this.errors.has(tile.pageNo)) continue;
      if (tile.visible) awaitingVisible = true;
      else if (awaitingVisible || this.protectedBytes >= this.budget.cacheBytes) break;
      if (this.inFlight.has(tile.key) || (!tile.visible && this.finishedPrefetch.has(tile.key))) continue;
      // A clipped scan can resample the whole image on each replay. Let the
      // page receive its finished tiles before starting work on its margins.
      if (!tile.visible && this.notificationFrame && this.dirty.has(tile.pageNo)) {
        this.resumeEdges = true;
        continue;
      }
      void this.render(this.doc, tile);
    }
  }

  private async render(doc: DocumentHandle, tile: TileSpec): Promise<void> {
    const job: RenderJob = { pixels: 0, previewPage: tile.preview ? tile.pageNo : undefined };
    this.trace("tile-start", { pageNo: tile.pageNo, scale: tile.scale });
    this.inFlight.set(tile.key, job);
    const current = () => this.inFlight.get(tile.key) === job;
    try {
      const page = await doc.getPage(tile.pageNo);
      if (!current()) return;
      job.pixels = (tile.clip?.w ?? Math.ceil(page.geometry.widthPt * tile.scale * tile.pixelRatio)) *
        (tile.clip?.h ?? Math.ceil(page.geometry.heightPt * tile.scale * tile.pixelRatio));
      const task = page.render({ scale: tile.scale, pixelRatio: tile.pixelRatio, clipBox: tile.clip });
      job.cancel = () => task.cancel();
      const canvas = await task.promise;
      if (!current()) { this.releaseBitmap(canvas); return; }
      this.trace("tile-ready", { pageNo: tile.pageNo, scale: tile.scale, pixels: job.pixels });
      const width = tile.clip?.w ?? Math.ceil(page.geometry.widthPt * tile.scale * tile.pixelRatio);
      const height = tile.clip?.h ?? Math.ceil(page.geometry.heightPt * tile.scale * tile.pixelRatio);
      this.bitmaps.set(tile.key, { ...tile, canvas }, width * height * 4);
      if (tile.preview && tile.scale !== this.rasterScale) {
        this.previews.add(tile.key);
        // publish() consumed the prior spares list when the user arrived.
        // Offer this late result only as fallback for its own page.
        if (this.viewport?.mode === "single" && this.viewport.currentPage === tile.pageNo) this.spares.push(tile);
      }
      this.finishedPrefetch.add(tile.key);
    } catch (err) {
      if (current() && !this.wanted.some(t => t.pageNo === tile.pageNo && t.visible && t.key === tile.key)) {
        // A prefetch fault is not a visible page failure. Suppress repeats
        // until it becomes visible or the user changes the plan.
        this.finishedPrefetch.add(tile.key);
      } else if (current()) {
        const code = (err as { code?: string }).code ?? "E_INTERNAL";
        this.errors.set(tile.pageNo, { code, message: String(err) });
      }
    } finally {
      if (current()) {
        // A late preview may have only the current animation frame to appear.
        // Deliver the first bitmap now, leaving other tile notifications batched.
        const first = tile.preview && this.viewport?.mode === "single" &&
          this.viewport.currentPage === tile.pageNo && !this.states.get(tile.pageNo)?.tiles.length;
        this.inFlight.delete(tile.key);
        this.pump();
        if (first && this.states.get(tile.pageNo)?.tiles.length && this.dirty.delete(tile.pageNo)) {
          for (const cb of this.listeners.get(tile.pageNo) ?? []) cb();
        }
      }
    }
  }

  private publish(): void {
    const plans = new Map<number, TileSpec[]>();
    for (const tile of this.wanted) {
      // Prefetch into the LRU without attaching off-screen canvases.
      if (!tile.visible) continue;
      const group = plans.get(tile.pageNo);
      if (group) group.push(tile);
      else plans.set(tile.pageNo, [tile]);
    }
    const protectedKeys = new Set<string>();
    const next = new Map<number, PageRenderState>();
    for (const [pageNo, group] of plans) {
      const old = this.states.get(pageNo);
      const fresh: TileBitmap[] = [];
      const missing: TileSpec[] = [];
      for (const spec of group) {
        const bitmap = this.bitmaps.peek(spec.key);
        if (bitmap) {
          fresh.push(bitmap);
          protectedKeys.add(spec.key);
        } else missing.push(spec);
      }
      let fallback: TileBitmap[] = [];
      if (missing.length) {
        const candidates = old?.tiles.slice() ?? [];
        for (const spare of this.spares) {
          if (spare.pageNo !== pageNo) continue;
          const bitmap = this.bitmaps.peek(spare.key);
          if (bitmap && !candidates.includes(bitmap)) candidates.push(bitmap);
        }
        fallback = previousCoverage(candidates, missing);
      }
      for (const t of fallback) protectedKeys.add(t.key);
      const tiles = [...fallback, ...fresh];
      const error = this.errors.get(pageNo) ?? null;
      const state = error ? "error" : missing.length || !tiles.length ? "rendering" : "ready";
      next.set(pageNo, { pageNo, error, state, tiles, scale: group[0]!.scale,
        canvas: tiles.length === 1 && !tiles[0]!.clip ? tiles[0]!.canvas : null });
    }

    this.protectedBytes = 0;
    for (const key of protectedKeys) this.protectedBytes += this.bitmaps.bytesOf(key);
    // A small proxy can fill missing pixels during fast turns, but retaining
    // every intermediate page would displace useful exact images from the LRU.
    for (const key of this.previews) {
      if (protectedKeys.has(key) || this.wanted.some(t => t.key === key)) continue;
      this.releaseBitmap(this.bitmaps.peek(key)?.canvas);
      this.bitmaps.delete(key);
      this.previews.delete(key);
    }
    // Every mounted canvas now supplies visible pixels, including old
    // coverage. Overcommit can only last while those pixels are on screen.
    this.bitmaps.evict(protectedKeys, tile => this.releaseBitmap(tile.canvas));
    this.spares = [];
    for (const [pageNo, state] of next) {
      const old = this.states.get(pageNo);
      if (old && state.state === old.state && state.scale === old.scale && state.error === old.error &&
          state.tiles.length === old.tiles.length && state.tiles.every((t, i) => t === old.tiles[i])) continue;
      this.states.set(pageNo, state);
      this.notify(pageNo);
    }
    for (const pageNo of this.states.keys()) {
      if (!next.has(pageNo)) {
        this.states.delete(pageNo);
        this.notify(pageNo);
      }
    }

  }
}

export function createRenderScheduler(trace?: Trace): RenderScheduler {
  return new RenderSchedulerImpl(trace);
}
