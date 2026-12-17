import { describe, expect, it, vi } from "vitest";

import type { DocumentHandle, PageGeometry, PageHandle, TextContentHandle } from "../pdf-engine/types";
import { createRenderScheduler } from "./scheduler";
import type { ViewportState } from "./types";

const A4: PageGeometry = { widthPt: 595, heightPt: 842, rotation: 0 };
const NO_TEXT: TextContentHandle = { items: [], text: "", itemStarts: [] };

function pages(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    pageNo: i + 1, top: i * 854, left: 102.5, width: 595, height: 842, geometry: A4,
  }));
}

/// 可控闸门：让 getPage 挂起，用于观察「在飞」阶段的并发。
class FakeDocument implements DocumentHandle {
  readonly docId = 1;
  readonly pageCount: number;
  readonly getPageCalls: number[] = [];
  readonly renderCalls: number[] = [];
  readonly textCalls: number[] = [];
  private gate: Promise<void> | null = null;
  private openGate: (() => void) | null = null;

  constructor(pageCount = 40) {
    this.pageCount = pageCount;
  }

  hold(): void {
    this.gate = new Promise<void>((resolve) => {
      this.openGate = resolve;
    });
  }

  release(): void {
    this.gate = null;
    const open = this.openGate;
    this.openGate = null;
    open?.();
  }

  async getPage(pageNo: number): Promise<PageHandle> {
    this.getPageCalls.push(pageNo);
    const gate = this.gate;
    if (gate !== null) await gate;
    const doc = this;
    return {
      pageNo,
      geometry: A4,
      async getTextContent(): Promise<TextContentHandle> {
        doc.textCalls.push(pageNo);
        return NO_TEXT;
      },
      render() {
        doc.renderCalls.push(pageNo);
        return { promise: Promise.resolve({} as unknown as HTMLCanvasElement), cancel: () => undefined };
      },
    };
  }

  async getOutline() {
    return [];
  }

  async getMetadata() {
    return {
      title: null,
      author: null,
      subject: null,
      keywords: null,
      producer: null,
      creator: null,
      creationDate: null,
    };
  }

  async dispose(): Promise<void> {
    return;
  }
}

function viewport(scrollTop: number, pageCount = 40): ViewportState {
  return {
    mode: "continuous",
    scale: 1,
    scrollTop,
    viewportHeight: 842 * 8,
    viewportWidth: 800,
    pages: pages(pageCount),
  };
}

/// 渲染链路有多次 await（getPage → 文本 → render），用宏任务保证它跑完。
const flush = async (): Promise<void> => {
  for (let i = 0; i < 3; i += 1) await new Promise<void>((resolve) => setTimeout(resolve, 0));
};

describe("调度器准入与去重（P0-1）", () => {
  it("uses a fast-turn preview only on that page, then replaces all of it with exact tiles", async () => {
    const doc = new FakeDocument();
    const scheduler = createRenderScheduler();
    const [front, next, later] = pages(3).map(p => ({ ...p, top: 0, width: 1190, height: 1684 }));
    const base = { ...viewport(0), mode: "single" as const, scale: 2, viewportHeight: 640 };
    try {
      scheduler.setDocument(doc);
      scheduler.setViewport({ ...base, currentPage: 1, pages: [front!], turnPreviews: [next!,later!] });
      await flush();
      expect(doc.renderCalls[0]).toBe(1);
      expect(doc.renderCalls.slice(1,3)).toEqual([2,3]);
      expect(scheduler.getPageState(2)).toBeUndefined();
      doc.hold();
      scheduler.setViewport({ ...base, currentPage: 2, pages: [next!] });
      const preview = scheduler.getPageState(2);
      expect(preview?.tiles).toHaveLength(1);
      expect(preview?.tiles[0]?.pageNo).toBe(2);
      expect(preview?.tiles[0]?.scale).toBeLessThan(2);
      expect(preview?.state).toBe("rendering");
      doc.release();
      await flush();
      const ready = scheduler.getPageState(2);
      expect(ready?.state).toBe("ready");
      expect(ready?.tiles.every(t => t.pageNo===2 && t.scale===2)).toBe(true);
    } finally { doc.release(); scheduler.dispose(); }
  });

  it("holds a reserved preview across nearer turns and releases it on seek without mounting it", async () => {
    const doc = new FakeDocument();
    const scheduler = createRenderScheduler();
    const boxes = pages(30).map(p => ({ ...p, top:0, width:1190, height:1684 }));
    const base = { ...viewport(0), mode:"single" as const, scale:2, viewportHeight:640 };
    const turnPreviews = [{ ...boxes[18]!, reserved:true as const }];
    try {
      scheduler.setDocument(doc);
      doc.hold();
      scheduler.setViewport({ ...base, currentPage:1, pages:[boxes[0]!], turnPreviews });
      expect(scheduler.previewReady(19)).toBe(false);
      expect(scheduler.metrics().inFlight).toBeLessThanOrEqual(3);
      doc.release();
      await flush();
      for (const currentPage of [2,11,16,17,18]) {
        scheduler.setViewport({ ...base, currentPage, pages:[boxes[currentPage-1]!], turnPreviews });
        await flush();
        expect(scheduler.previewReady(19)).toBe(true);
        expect(scheduler.getPageState(19)).toBeUndefined();
        expect(scheduler.getPageState(currentPage)?.tiles.every(t => t.pageNo === currentPage)).toBe(true);
      }
      expect(doc.renderCalls.filter(n => n === 19)).toHaveLength(1);
      scheduler.setViewport({ ...base, currentPage:30, pages:[boxes[29]!] });
      expect(scheduler.previewReady(19)).toBe(false);
      await flush();
      expect(scheduler.getPageState(30)?.state).toBe("ready");
    } finally { doc.release(); scheduler.dispose(); }
  });

  it("releases obsolete previews before they displace retained full quality pages", async () => {
    const doc = new FakeDocument();
    const scheduler = createRenderScheduler();
    const [front, next, later] = pages(3).map(p => ({ ...p, top: 0, width: 1190, height: 1684 }));
    const frame = { ...viewport(0), mode: "single" as const, scale: 2, viewportHeight: 640,
      currentPage: 1, pages: [front!] };
    try {
      scheduler.setDocument(doc);
      scheduler.setViewport(frame);
      await flush();
      const exactBytes = scheduler.metrics().bitmapBytes;
      expect(exactBytes).toBeGreaterThan(0);
      scheduler.setViewport({ ...frame, turnPreviews: [next!,later!] });
      await flush();
      expect(scheduler.metrics().bitmapBytes).toBeGreaterThan(exactBytes);
      const calls = doc.renderCalls.length;
      scheduler.setViewport(frame);
      await flush();
      expect(scheduler.metrics().bitmapBytes).toBe(exactBytes);
      expect(doc.renderCalls).toHaveLength(calls);
      expect(scheduler.getPageState(1)?.state).toBe("ready");
    } finally { scheduler.dispose(); }
  });

  it("warms a real page after the current pixels, without publishing it until the turn", async () => {
    const doc = new FakeDocument();
    const scheduler = createRenderScheduler();
    scheduler.setDocument(doc);
    try {
      const base = { ...viewport(0), mode: "single" as const };
      const [first, next] = pages(2).map(p => ({ ...p, top: 0 }));
      const frame = { ...base, currentPage: 1, pages: [first!], turnPage: next! };
      scheduler.setViewport(frame);
      await flush();
      expect(doc.renderCalls).toEqual([1, 2]);
      expect(scheduler.getPageState(2)).toBeUndefined();
      scheduler.setViewport({ ...base, currentPage: 2, pages: [next!] });
      expect(scheduler.getPageState(2)?.state).toBe("ready");
      await flush();
      expect(doc.renderCalls).toEqual([1, 2]);
    } finally { scheduler.dispose(); }
  });

  it("retries a failed speculative drawing when the user opens that page", async () => {
    const doc = new FakeDocument();
    const scheduler = createRenderScheduler();
    const getPage = doc.getPage.bind(doc);
    let failed = 0;
    doc.getPage = async n => {
      if (n === 2 && !failed++) throw new Error("transient");
      return getPage(n);
    };
    try {
      scheduler.setDocument(doc);
      const base = { ...viewport(0), mode: "single" as const };
      const [first, next] = pages(2).map(p => ({ ...p, top: 0 }));
      scheduler.setViewport({ ...base, currentPage: 1, pages: [first!], turnPage: next! });
      await flush();
      expect(failed).toBe(1);
      expect(scheduler.getPageState(1)?.state).toBe("ready");
      scheduler.setViewport({ ...base, currentPage: 2, pages: [next!] });
      await flush();
      expect(scheduler.getPageState(2)?.state).toBe("ready");
      expect(failed).toBe(2);
    } finally { scheduler.dispose(); }
  });

  it("refines once after a burst, ignoring pan and canceling on close", () => {
    vi.useFakeTimers();
    const scheduler = createRenderScheduler();
    try {
      const onSettled = vi.fn();
      const frame = (scale: number, left = 0) => scheduler.setViewport({
        ...viewport(0,1), gesture: true, scale, scrollLeft: left, onSettled,
      });
      frame(1.01);
      for (const scale of [1.02,1.03,1.04]) {
        vi.advanceTimersByTime(70);
        frame(scale);
        expect(onSettled).not.toHaveBeenCalled();
      }
      vi.advanceTimersByTime(70);
      frame(1.04,20);
      expect(onSettled).not.toHaveBeenCalled();
      vi.advanceTimersByTime(30);
      expect(onSettled.mock.calls).toEqual([[1.04]]);
      frame(1.05);
      vi.advanceTimersByTime(8);
      frame(1.06);
      vi.advanceTimersByTime(40);
      expect(onSettled.mock.calls).toEqual([[1.04],[1.06]]);
      frame(1.07);
      scheduler.setDocument(null);
      vi.advanceTimersByTime(200);
      expect(onSettled).toHaveBeenCalledTimes(2);
    } finally {
      scheduler.dispose();
      vi.useRealTimers();
    }
  });
  it("单页模式按当前页调度与保留位图，翻页后仍从页内顶部开始", async () => {
    const scheduler = createRenderScheduler();
    const doc = new FakeDocument();
    scheduler.setDocument(doc);
    scheduler.setBudget({ cacheBytes: 1, prefetchPages: 0 });
    const base = { ...viewport(0), mode: "single" as const };

    scheduler.setViewport({ ...base, currentPage: 20 });
    await flush();
    expect(doc.renderCalls).toEqual([20]);
    expect(scheduler.getPageState(20)?.state).toBe("ready");

    scheduler.setViewport({ ...base, currentPage: 21 });
    await flush();
    expect(doc.renderCalls).toEqual([20, 21]);
    expect(scheduler.getPageState(21)?.state).toBe("ready");
    expect(scheduler.getPageState(20)).toBeUndefined();
    scheduler.dispose();
  });

  it("并发上限覆盖 getPage 阶段，不会把整个窗口一次全启动", () => {
    const scheduler = createRenderScheduler();
    const doc = new FakeDocument(40);
    doc.hold();
    scheduler.setDocument(doc);
    scheduler.setBudget({ maxConcurrent: 3, prefetchPages: 2 });
    // 视口覆盖 8 页 + 预取 → 候选远多于 3
    scheduler.setViewport(viewport(0));
    expect(doc.getPageCalls.length).toBeLessThanOrEqual(3);
    scheduler.dispose();
  });

  it("在 getPage 挂起期间再次 setViewport 不会为同一页启动第二次渲染", async () => {
    const scheduler = createRenderScheduler();
    const doc = new FakeDocument(40);
    doc.hold();
    scheduler.setDocument(doc);
    scheduler.setBudget({ maxConcurrent: 3, prefetchPages: 1 });
    scheduler.setViewport(viewport(0));
    // 同一页仍在在飞集合里：这一轮必须被去重跳过
    scheduler.setViewport(viewport(0));
    doc.release();
    await flush();
    for (const pageNo of [1, 2, 3]) {
      expect(doc.renderCalls.filter((p) => p === pageNo).length).toBeLessThanOrEqual(1);
    }
    scheduler.dispose();
  });

  it("取消后任务自行放弃，不会再把状态写成 error", async () => {
    const scheduler = createRenderScheduler();
    const doc = new FakeDocument(40);
    doc.hold();
    scheduler.setDocument(doc);
    scheduler.setBudget({ maxConcurrent: 2, prefetchPages: 1 });
    scheduler.setViewport(viewport(0));
    const started = [...doc.getPageCalls];
    expect(started.length).toBeGreaterThan(0);
    // 跳到很远的页：窗口外那一批必须被取消
    scheduler.setViewport(viewport(842 * 30));
    doc.release();
    await flush();
    for (const pageNo of started) {
      expect(scheduler.getPageState(pageNo)?.state ?? "idle").not.toBe("error");
    }
    scheduler.dispose();
  });

  it("跳页保护：可见跨度超过上限时本轮不排预取页", () => {
    const scheduler = createRenderScheduler();
    const doc = new FakeDocument(200);
    scheduler.setDocument(doc);
    scheduler.setBudget({ maxConcurrent: 4, prefetchPages: 2 });
    // 每页 842pt，视口 40 页高 → visible 跨度 40 > JUMP_SPAN_LIMIT(30)
    scheduler.setViewport({
      mode: "continuous",
      scale: 1,
      scrollTop: 0,
      viewportHeight: 842 * 39,
      viewportWidth: 800,
      pages: pages(200),
    });
    const started = new Set(doc.getPageCalls);
    // 第 40 页之后不应有预取（visible 到 40 左右，预取会到 42）
    expect([...started].some((p) => p > 45)).toBe(false);
    scheduler.dispose();
  });
});

function manualFrames() {
  const frames = new Map<number, FrameRequestCallback>();
  let id = 0;
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => {
    frames.set(++id, fn);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (n: number) => frames.delete(n));
  return () => {
    const batch = Array.from(frames.values());
    frames.clear();
    for (const fn of batch) fn(performance.now());
  };
}

describe("late single-page previews", () => {
  async function arrive() {
    const scheduler = createRenderScheduler();
    const doc = new FakeDocument(3);
    const getPage = doc.getPage.bind(doc);
    let resolve!: (canvas: HTMLCanvasElement) => void, reject!: (e: Error) => void;
    const promise = new Promise<HTMLCanvasElement>((yes, no) => { resolve = yes; reject = no; });
    const cancel = vi.fn();
    doc.getPage = async (n): Promise<PageHandle> => {
      const page = await getPage(n);
      return { ...page, render: req => n === 2 && req.scale < 1 ? { promise, cancel } : page.render(req) };
    };
    const boxes = pages(3).map(p => ({ ...p, top: 0 }));
    const at = (n: number) => ({ ...viewport(0, 3), mode: "single" as const, currentPage: n,
      pixelRatio: 1.25, pages: [boxes[n - 1]!] });
    scheduler.setDocument(doc);
    scheduler.setViewport({ ...at(1), turnPreviews: [boxes[1]!] });
    await flush();
    // The preview is already drawing. Hold the exact page independently.
    doc.hold();
    scheduler.setViewport(at(2));
    const canvas = { width: 543, height: 768 } as HTMLCanvasElement;
    const close = () => { doc.release(); scheduler.dispose(); vi.unstubAllGlobals(); };
    return { scheduler, doc, at, canvas, resolve, reject, cancel, close };
  }

  it("delivers the first preview before the frame, once, then replaces it at the requested DPR", async () => {
    const { scheduler, doc, canvas, resolve, cancel, close } = await arrive();
    try {
      const frame = manualFrames();
      const deliveries: string[] = [];
      scheduler.subscribe(2, () => deliveries.push(scheduler.getPageState(2)!.state));
      expect(cancel).not.toHaveBeenCalled();
      resolve(canvas);
      await flush();
      expect(deliveries).toEqual(["rendering"]);
      expect(scheduler.getPageState(2)?.canvas).toBe(canvas);
      frame();
      expect(deliveries).toEqual(["rendering"]);
      doc.release();
      await flush();
      expect(deliveries).toEqual(["rendering"]);
      frame();
      expect(deliveries).toEqual(["rendering", "ready"]);
      expect(scheduler.getPageState(2)?.tiles).toMatchObject([{ pageNo: 2, scale: 1, pixelRatio: 1.25 }]);
      expect(canvas.width).toBe(0);
    } finally { close(); }
  });

  it("drops a preview that loses the race to the exact bitmap without notifying again", async () => {
    const { scheduler, doc, canvas, resolve, close } = await arrive();
    try {
      doc.release();
      await flush();
      const exact = scheduler.getPageState(2);
      expect(exact?.state).toBe("ready");
      const frame = manualFrames();
      const notify = vi.fn();
      scheduler.subscribe(2, notify);
      resolve(canvas);
      await flush();
      frame();
      expect(scheduler.getPageState(2)).toBe(exact);
      expect(notify).not.toHaveBeenCalled();
      expect(canvas.width).toBe(0);
    } finally { close(); }
  });

  it("cancels on the next turn and discards a bitmap returned despite cancellation", async () => {
    const { scheduler, doc, at, canvas, resolve, cancel, close } = await arrive();
    try {
      expect(cancel).not.toHaveBeenCalled();
      scheduler.setViewport(at(3));
      expect(cancel).toHaveBeenCalledTimes(1);
      resolve(canvas);
      doc.release();
      await flush();
      expect(canvas.width).toBe(0);
      expect(scheduler.getPageState(2)).toBeUndefined();
      expect(scheduler.getPageState(3)).toMatchObject({ state: "ready", error: null, tiles: [{ pageNo: 3 }] });
      expect(scheduler.metrics().inFlight).toBe(0);
    } finally { close(); }
  });

  it.each([{ scale: 2 }, { pixelRatio: 1.5 }])("retires a preview after a raster change %o", async change => {
    const { scheduler, doc, at, cancel, resolve, canvas, close } = await arrive();
    try {
      scheduler.setViewport({ ...at(2), ...change });
      expect(cancel).toHaveBeenCalledTimes(1);
      resolve(canvas);
      doc.release();
      await flush();
      const state = scheduler.getPageState(2);
      expect(state?.state).toBe("ready");
      expect(state?.tiles[0]).toMatchObject({ pageNo: 2, ...change });
      expect(canvas.width).toBe(0);
    } finally { close(); }
  });

  it("does not turn a late preview failure into a visible page error", async () => {
    const { scheduler, doc, reject, cancel, close } = await arrive();
    try {
      expect(cancel).not.toHaveBeenCalled();
      reject(new Error("preview failed"));
      await flush();
      expect(scheduler.getPageState(2)).toMatchObject({ state: "rendering", error: null, tiles: [] });
      doc.release();
      await flush();
      expect(scheduler.getPageState(2)).toMatchObject({ state: "ready", error: null });
    } finally { close(); }
  });
});

describe("tile delivery before same-page edge work", () => {
  function setup() {
    const frame = manualFrames();
    const doc = new FakeDocument();
    const scheduler = createRenderScheduler();
    const deliveries: number[] = [];
    scheduler.setDocument(doc);
    scheduler.setBudget({ maxConcurrent: 3, prefetchPages: 0 });
    scheduler.subscribe(1, () => deliveries.push(doc.renderCalls.length));
    const moveTo = (page: number) => {
      const box = { ...pages(page)[page - 1]!, left: 0, top: 0, width: 2380, height: 3368 };
      scheduler.setViewport({ ...viewport(0), mode: "single", scale: 4, currentPage: page,
        viewportWidth: 1400, viewportHeight: 1300, pages: [box] });
    };
    const close = () => {
      scheduler.dispose();
      vi.unstubAllGlobals();
    };
    return { scheduler, doc, deliveries, moveTo, frame, close };
  }

  it("delivers the four visible tiles in a single frame before drawing the five margins", async () => {
    const { scheduler, doc, deliveries, moveTo, frame, close } = setup();
    try {
      moveTo(1);
      await flush();
      expect(scheduler.getPageState(1)?.state).toBe("ready");
      expect(scheduler.getPageState(1)?.tiles).toHaveLength(4);
      expect(doc.renderCalls).toHaveLength(4);
      expect(deliveries).toEqual([]);
      frame();
      await flush();
      frame();
      expect(deliveries).toEqual([4]);
      expect(doc.renderCalls).toHaveLength(9);
      expect(scheduler.metrics().inFlight).toBe(0);
    } finally { close(); }
  });

  it("honors a new plan without waiting for an old delivery or restarting its margins", async () => {
    const { scheduler, doc, moveTo, frame, close } = setup();
    try {
      moveTo(1);
      await flush();
      moveTo(2);
      await flush();
      expect(scheduler.getPageState(2)?.state).toBe("ready");
      expect(doc.renderCalls.filter(n => n === 2)).toHaveLength(9);
      frame();
      await flush();
      expect(doc.renderCalls.filter(n => n === 1)).toHaveLength(4);
    } finally { close(); }
  });

  it("drops queued margin work when the document closes before the frame", async () => {
    const { scheduler, doc, moveTo, frame, close } = setup();
    try {
      moveTo(1);
      await flush();
      scheduler.setDocument(null);
      frame();
      await flush();
      expect(doc.renderCalls).toHaveLength(4);
      expect(scheduler.metrics().bitmapBytes).toBe(0);
    } finally { close(); }
  });
});

describe("bitmap fallback and cache lifetime", () => {
  it("keeps the old bitmap until the visible tiles arrive and reuses it on zoom-out", async () => {
    const scheduler = createRenderScheduler();
    const doc = new FakeDocument(1);
    scheduler.setDocument(doc);
    const base = { ...viewport(0, 1), viewportHeight: 500 };
    scheduler.setViewport(base);
    await flush();
    const old = scheduler.getPageState(1)!.tiles[0]!;
    doc.hold();
    scheduler.setViewport({ ...base, scale: 4, pages: [{ ...base.pages[0]!, left: 0, width: 2380, height: 3368 }] });
    expect(scheduler.getPageState(1)?.tiles).toContain(old);
    doc.release();
    await flush();
    expect(scheduler.getPageState(1)?.tiles.every(tile => tile.scale === 4 && tile.clip)).toBe(true);
    const before = doc.renderCalls.length;
    scheduler.setViewport(base);
    expect(scheduler.getPageState(1)?.tiles).toEqual([old]);
    expect(doc.renderCalls).toHaveLength(before);
    scheduler.dispose();
  });

  it("evicts old texts under budget and does not leave a second reference in page state", async () => {
    const scheduler = createRenderScheduler();
    const doc = new FakeDocument(100);
    const getPage = doc.getPage.bind(doc);
    const text = "x".repeat(512 * 1024);
    doc.getPage = async n => {
      const page = await getPage(n);
      return { ...page, getTextContent: async () => {
        doc.textCalls.push(n);
        return { items: [], itemStarts: [], text };
      } };
    };
    scheduler.setDocument(doc);
    scheduler.setViewport(viewport(0, 100));
    await flush();
    for (let p = 1; p <= 80; p++) await scheduler.getTextContent(p);
    await scheduler.getTextContent(80);
    await scheduler.getTextContent(1);
    expect(doc.textCalls.filter(n => n === 80)).toHaveLength(1);
    expect(doc.textCalls.filter(n => n === 1)).toHaveLength(2);
    expect(scheduler.getPageState(1)).not.toHaveProperty("textContent");
    scheduler.dispose();
  });
});

describe("文本缓存共用（P0-3）", () => {
  it("同一页文本只提取一次，后续命中缓存", async () => {
    const scheduler = createRenderScheduler();
    const doc = new FakeDocument(40);
    scheduler.setDocument(doc);
    const first = await scheduler.getTextContent(7);
    const second = await scheduler.getTextContent(7);
    expect(second).toBe(first);
    expect(doc.textCalls.filter((p) => p === 7)).toHaveLength(1);
    scheduler.dispose();
  });

  it("并发索要同一页文本时共享同一次提取", async () => {
    const scheduler = createRenderScheduler();
    const doc = new FakeDocument(40);
    scheduler.setDocument(doc);
    const [a, b] = await Promise.all([scheduler.getTextContent(3), scheduler.getTextContent(3)]);
    expect(a).toBe(b);
    expect(doc.textCalls.filter((p) => p === 3)).toHaveLength(1);
    scheduler.dispose();
  });

  it("绘制先于文本提取，选择和搜索共用按需文本缓存", async () => {
    const scheduler = createRenderScheduler();
    const doc = new FakeDocument(40);
    scheduler.setDocument(doc);
    scheduler.setBudget({ maxConcurrent: 1, prefetchPages: 0 });
    scheduler.setViewport(viewport(0));
    await flush();
    expect(doc.renderCalls).toContain(1);
    expect(doc.textCalls).toEqual([]);
    await scheduler.getTextContent(1);
    await scheduler.getTextContent(1);
    expect(doc.textCalls.filter((p) => p === 1).length).toBe(1);
    scheduler.dispose();
  });

  it("切文档时在途的文本不写进新书的缓存", async () => {
    const scheduler = createRenderScheduler();
    const oldDoc = new FakeDocument(40);
    oldDoc.hold();
    scheduler.setDocument(oldDoc);
    const pending = scheduler.getTextContent(5);
    // 换文档（旧书仍有一页文本在解析中）
    scheduler.setDocument(null);
    oldDoc.release();
    await pending;
    const newDoc = new FakeDocument(40);
    scheduler.setDocument(newDoc);
    await scheduler.getTextContent(5);
    // 新书必须自己解析一次：说明旧书的结果没有落在共享缓存里
    expect(newDoc.textCalls.filter((p) => p === 5)).toHaveLength(1);
    scheduler.dispose();
  });

  it("prefetchText 响应 shouldContinue，并在切文档后不再写缓存", async () => {
    const scheduler = createRenderScheduler();
    const doc = new FakeDocument(40);
    scheduler.setDocument(doc);
    let calls = 0;
    await scheduler.prefetchText([1, 2, 3, 4, 5], {
      concurrency: 1,
      shouldContinue: () => {
        calls += 1;
        return calls <= 2;
      },
    });
    expect(doc.textCalls.length).toBeLessThanOrEqual(2);
    scheduler.dispose();
  });
});

describe("visible protection and per-page subscriptions", () => {
  it("suspends prefetch on a one-byte budget and releases the old page after the next jump", async () => {
    const scheduler = createRenderScheduler();
    const doc = new FakeDocument(100);
    scheduler.setDocument(doc);
    scheduler.setBudget({ cacheBytes:1, prefetchPages:2 });
    const at = (page: number) => ({...viewport((page-1)*854,100), viewportHeight:800});
    for (const page of [1,42,95,20,100]) {
      scheduler.setViewport(at(page));
      await flush();
      const m = scheduler.metrics();
      expect(m.overBudget).toBe(true);
      expect(m.bitmapBytes).toBe(595*842*4);
      expect(m.protectedBytes).toBe(m.bitmapBytes);
      expect(scheduler.getPageState(page)?.state).toBe("ready");
    }
    expect(doc.renderCalls).toEqual([1,42,95,20,100]);
    scheduler.setDocument(null);
    expect(scheduler.metrics()).toMatchObject({ bitmapBytes:0, protectedBytes:0, overBudget:false, inFlight:0 });
    scheduler.dispose();
  });

  it("does not publish offscreen prefetched canvases or commit unrelated subscribers", async () => {
    const scheduler = createRenderScheduler();
    const doc = new FakeDocument();
    scheduler.setDocument(doc);
    let foreground = 0, adjacent = 0, far = 0;
    const stops = [
      scheduler.subscribe(1, () => ++foreground),
      scheduler.subscribe(2, () => ++adjacent),
      scheduler.subscribe(27, () => ++far),
    ];
    const state = { ...viewport(0), viewportHeight:800 };
    scheduler.setViewport(state);
    await flush();
    expect(doc.renderCalls).toEqual([1,2]);
    expect(scheduler.getPageState(2)).toBeUndefined();
    expect(foreground).toBeGreaterThan(0);
    expect(adjacent+far).toBe(0);
    const one = scheduler.getPageState(1);
    const before = foreground;
    scheduler.setViewport({ ...state, scrollTop:10 });
    expect(scheduler.getPageState(1)).toBe(one);
    expect(foreground).toBe(before);
    scheduler.setViewport({ ...state, scrollTop:854 });
    expect(scheduler.getPageState(2)?.state).toBe("ready");
    expect(adjacent).toBeGreaterThan(0);
    expect(far).toBe(0);
    expect(doc.renderCalls.filter(n => n === 2)).toHaveLength(1);
    stops.forEach(stop => stop());
    expect(scheduler.metrics().subscribers).toBe(0);
    scheduler.dispose();
  });
});
