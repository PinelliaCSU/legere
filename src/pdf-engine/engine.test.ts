import { afterEach, expect, it, vi } from "vitest";
import { pdfEngine } from "./engine";

const api = vi.hoisted(() => ({ getDocument: vi.fn() }));
vi.mock("pdfjs-dist", () => ({
  ...api, GlobalWorkerOptions: {}, PDFDataRangeTransport: class {},
}));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

function deferred<T>() {
  let resolve!: (v: T) => void, reject!: (e: Error) => void;
  const promise = new Promise<T>((yes,no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function setup() {
  const text = deferred<{ items: [] }>();
  const render = deferred<void>();
  const proxy = {
    pageNumber: 1, rotate: 0, cleanup: vi.fn(),
    getViewport: () => ({ width: 595, height: 842, transform: [1,0,0,-1,0,842] }),
    render: vi.fn(() => ({ promise: render.promise, cancel: () => render.reject(Object.assign(new Error(), { name: "RenderingCancelledException" })) })),
    getTextContent: () => text.promise,
  };
  const gate = deferred<typeof proxy>();
  const document = {
    numPages: 100, getPage: vi.fn(async (n: number) => {
      if (n === 99) return gate.promise;
      return n === 1 ? proxy : { ...proxy, pageNumber: n, cleanup: vi.fn() };
    }),
    getOutline: vi.fn(),
    getMetadata: vi.fn(),
    getPageIndex: vi.fn(),
  };
  const task = { promise: Promise.resolve(document), destroy: vi.fn(async () => {}) };
  api.getDocument.mockReturnValue(task);
  vi.stubGlobal("document", { createElement: () => ({ style: {}, getContext: () => ({}) }) });
  return { proxy, document, task, gate, render, text };
}

const open = (signal?: AbortSignal) => pdfEngine.openDocument({ docId: 123, url: "pdf://localhost/doc/123", signal });

it("does not clean an evicted proxy reused by a new render while text extraction is pending", async () => {
  const { document, proxy, text } = setup();
  const doc = await open();
  const first = await doc.getPage(1);
  const extraction = first.getTextContent();
  for (let n = 2; n <= 25; ++n) await doc.getPage(n);
  const again = await doc.getPage(1);
  expect(document.getPage.mock.calls.filter(([n]) => n === 1)).toHaveLength(2);
  const task = again.render({ scale: 1 });
  for (let n = 26; n <= 49; ++n) await doc.getPage(n);
  text.resolve({ items: [] });
  await extraction;
  expect(proxy.cleanup).not.toHaveBeenCalled();
  task.cancel();
  await expect(task.promise).rejects.toMatchObject({ code: "E_CANCELED" });
  expect(proxy.cleanup).toHaveBeenCalledTimes(1);
  await doc.dispose();
});

it("destroys once without waiting for a stuck page and rejects subsequent operations", async () => {
  const { proxy, gate, task } = setup();
  const doc = await open();
  const first = await doc.getPage(1);
  const pending = doc.getPage(99);
  await Promise.all([doc.dispose(), doc.dispose()]);
  expect(task.destroy).toHaveBeenCalledTimes(1);
  gate.resolve(proxy);
  await expect(pending).rejects.toMatchObject({ code: "E_CANCELED" });
  await expect(first.getTextContent()).rejects.toMatchObject({ code: "E_CANCELED" });
  await expect(doc.getPage(1)).rejects.toMatchObject({ code: "E_CANCELED" });
  expect(proxy.cleanup).toHaveBeenCalledTimes(1);
});

it("settles every stalled document operation even when PDF.js never answers", async () => {
  const { document, task, proxy, gate, text } = setup();
  document.getOutline.mockReturnValue(new Promise(() => {}));
  document.getMetadata.mockReturnValue(new Promise(() => {}));
  const doc = await open();
  const first = await doc.getPage(1);
  const reads = Array.from({ length: 24 }, () => first.getTextContent());
  const raster = first.render({ scale: 1, pixelRatio: 1 });
  const pending = Promise.allSettled([...reads, raster.promise, doc.getPage(99)]);
  const outline = doc.getOutline();
  const metadata = doc.getMetadata();
  await doc.dispose();
  expect(task.destroy).toHaveBeenCalledTimes(1);
  const results = await pending;
  expect(results).toHaveLength(26);
  for (const result of results) {
    expect(result).toMatchObject({ status: "rejected", reason: { code: "E_CANCELED" } });
  }
  expect(await outline).toEqual([]);
  expect((await metadata).title).toBeNull();
  expect(proxy.cleanup).toHaveBeenCalledTimes(1);
  expect(() => first.render({ scale: 1 })).toThrowError(/关闭/);
  gate.resolve(proxy);
  text.reject(new Error("late stream failure"));
  await Promise.resolve();
  expect(proxy.cleanup).toHaveBeenCalledTimes(1);
});

it("bounds destination resolution and preserves the order of nested outline nodes", async () => {
  const { document } = setup();
  let active = 0, peak = 0;
  document.getPageIndex.mockImplementation(async (ref: { no: number }) => {
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return ref.no;
  });
  document.getOutline.mockResolvedValue(Array.from({length: 500}, (_,i) => ({
    title: String(i), dest: [{ no: i % 100 }], items: [{ title: "child", dest: i === 297 ? [3] : [{ no: 3 }], items: [] }],
  })));
  const doc = await open();
  const outline = await doc.getOutline();
  expect(peak).toBe(4);
  expect(outline).toHaveLength(500);
  expect(outline[297]).toEqual({ title: "297", pageNo: 98, children: [{ title: "child", pageNo: 4, children: [] }] });
  await doc.dispose();
});

it("cancels a pending open even if the worker never resolves", async () => {
  const { task } = setup();
  task.promise = new Promise(() => {});
  const control = new AbortController();
  const waiting = open(control.signal);
  control.abort();
  await expect(waiting).rejects.toMatchObject({ code: "E_CANCELED" });
  expect(task.destroy).toHaveBeenCalledTimes(1);
  await expect(open(control.signal)).rejects.toMatchObject({ code: "E_CANCELED" });
  expect(api.getDocument).toHaveBeenCalledTimes(1);
});
