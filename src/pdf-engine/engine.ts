// M05 · PDF.js Display API 适配层。
//
// 硬约束：
// 1. 全项目只有本目录可以 import "pdfjs-dist"。
// 2. 只用 Display API；不引入 Viewer 组件、不用 renderTextLayer（V-01 实测已移除）。
// 3. 对上层暴露的是 docs/05 §7 的 DocumentHandle/PageHandle，pdfjs 类型不外泄。

import {
  GlobalWorkerOptions,
  PDFDataRangeTransport,
  getDocument,
  type PDFDocumentLoadingTask,
  type PDFDocumentProxy,
  type PDFPageProxy,
} from "pdfjs-dist";
// pdfjs 6 必须显式给 worker：否则打包后会去找不存在的 pdf.worker.mjs，
// getDocument 直接 reject（真实原因会被误判成「PDF 损坏」——本 bug 就是这样暴露的）。
// Vite 的 ?url 会把 worker 作为资源产出并返回最终 URL。
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

GlobalWorkerOptions.workerSrc = workerUrl;

import type {
  DocumentHandle,
  OutlineNode,
  PageGeometry,
  PageHandle,
  PdfEngine,
  PdfMetadata,
  RenderRequest,
  RenderTaskHandle,
  TextContentHandle,
} from "./types";
import { PdfEngineError, toPdfEngineError, type PdfErrorStage } from "./error-map";
import { buildPdfResourceUrls, currentDocumentBaseUri, type PdfResourceUrls } from "./resources";
import { describeSourcePath, logPdfInfo, reportPdfFailure } from "./diagnostics";
import { RangeSource, MAX_FULL_FALLBACK_BYTES, RANGE_LIMIT, RANGE_CHUNK, SourceChanged } from "./range-source";
import { buildTextContent, displayedItem } from "./text-content";

export { PdfEngineError } from "./error-map";

// Large local documents supply verified 206 data all the way to the
// PDF.js worker. Small documents keep the URL / streaming path.
class LocalTransport extends PDFDataRangeTransport {
  private stopped = false;
  constructor(private source: RangeSource, first: Uint8Array, private failed: (err: unknown) => void) {
    super(source.length, first, true);
  }
  override requestDataRange(begin: number, end: number) {
    void this.source.readAfterOpen(begin, end).then(bytes => {
      if (!this.stopped) this.onDataRange(begin, bytes);
    }).catch(err => {
      if (this.stopped) return;
      this.abort();
      this.failed(err);
    });
  }
  override abort() {
    this.stopped = true;
    this.source.abort();
  }
}

/** Destroying the worker can leave PDF.js page/text streams pending forever.
 * Keep only the currently outstanding operations, unlike racing every call
 * with a single never-settled promise that retains all past continuations. */
class DocumentTasks {
  private error?: PdfEngineError;
  private pending = new Set<(reason: PdfEngineError) => void>();

  check() {
    if (this.error) throw this.error;
  }

  run<T>(start: () => Promise<T>, cancel?: () => void): Promise<T> {
    if (this.error) return Promise.reject(this.error);
    return new Promise<T>((resolve, reject) => {
      const stop = (reason: PdfEngineError) => {
        reject(reason);
        try { cancel?.(); } catch { /* destroyed by the worker */ }
      };
      this.pending.add(stop);
      try {
        Promise.resolve(start()).then(value => {
          if (this.pending.delete(stop)) resolve(value);
        }, error => {
          if (this.pending.delete(stop)) reject(error);
        });
      } catch (error) {
        this.pending.delete(stop);
        reject(error);
      }
    });
  }

  stop(reason = new PdfEngineError("E_CANCELED", "文档已关闭")) {
    if (this.error) return;
    this.error = reason;
    for (const cancel of this.pending) cancel(reason);
    this.pending.clear();
  }
}

const openSequenceByDocId = new Map<number, number>();
let openSequence = 0;

async function destroyQuietly(task: PDFDocumentLoadingTask | null): Promise<void> {
  if (task === null) return;
  try {
    await task.destroy();
  } catch (err) {
    logPdfInfo("destroy loadingTask 失败", { detail: err instanceof Error ? err.message : String(err) });
  }
}

/// 单页几何：失败要抛带 code 的错（局部损坏），不能静默给出 0x0。
function readGeometry(page: PDFPageProxy): PageGeometry {
  try {
    const viewport = page.getViewport({ scale: 1 });
    const rotation = ((page.rotate % 360) + 360) % 360;
    return {
      widthPt: viewport.width,
      heightPt: viewport.height,
      rotation: rotation === 90 || rotation === 180 || rotation === 270 ? rotation : 0,
    };
  } catch (err) {
    throw toPdfEngineError(err, { stage: "page" });
  }
}

class PageHandleImpl implements PageHandle {
  readonly pageNo: number;
  readonly geometry: PageGeometry;

  constructor(
    private readonly page: PDFPageProxy,
    private readonly users: WeakMap<PDFPageProxy, number>,
    private readonly cached: () => boolean,
    private readonly tasks: DocumentTasks,
  ) {
    this.pageNo = page.pageNumber;
    this.geometry = readGeometry(page);
  }

  // PDF.js can return the same proxy after our bounded entry was evicted.
  // Count the users of that actual proxy, including readers of older handles.
  private acquire() {
    this.tasks.check();
    this.users.set(this.page, (this.users.get(this.page) ?? 0) + 1);
  }

  private release() {
    const left = this.users.get(this.page)! - 1;
    if (left > 0) this.users.set(this.page, left);
    else {
      this.users.delete(this.page);
      this.dispose();
    }
  }

  async getTextContent(): Promise<TextContentHandle> {
    this.acquire();
    try { return await this.extract(); } finally { this.release(); }
  }

  private async extract(): Promise<TextContentHandle> {
    let content: Awaited<ReturnType<PDFPageProxy["getTextContent"]>>;
    try {
      content = await this.tasks.run(() => this.page.getTextContent());
      this.tasks.check();
    } catch (err) {
      // 文本取不到必须报错：静默返回空数组会让上层以为「这页本来就没字」。
      throw toPdfEngineError(err, { stage: "text" });
    }
    // pdfjs 的 items 是 TextItem | TextMarkedContent 的联合；标记项没有 str，直接过滤掉。
    const raw = content.items as Array<{
      str?: unknown;
      transform?: number[];
      width?: number;
      height?: number;
      hasEOL?: boolean;
    }>;
    const textItems = raw.filter((item) => typeof item.str === "string");
    const hasEol = textItems.map((item) => item.hasEOL === true);
    const viewport = this.page.getViewport({ scale: 1 });
    const items = textItems.map((item) =>
      displayedItem({
        str: item.str as string,
        transform: item.transform ?? [],
        width: item.width ?? 0,
        height: item.height ?? 0,
        hasEOL: item.hasEOL,
      }, viewport.transform, viewport.height),
    );
    const handle = buildTextContent(items, hasEol);
    if (handle.items.length === 0) {
      logPdfInfo("页面没有可提取文本（可能是扫描页）", { pageNo: this.pageNo });
    }
    return handle;
  }

  render(req: RenderRequest): RenderTaskHandle {
    this.tasks.check();
    const canvas = document.createElement("canvas");
    const dpr = req.pixelRatio ?? (typeof window === "undefined" ? 1 : window.devicePixelRatio || 1);
    const scale = req.scale * dpr;
    const viewport = this.page.getViewport({ scale, rotation: this.geometry.rotation });
    const clip = req.clipBox;
    canvas.width = clip?.w ?? Math.ceil(viewport.width);
    canvas.height = clip?.h ?? Math.ceil(viewport.height);
    canvas.style.width = canvas.width / dpr + "px";
    canvas.style.height = canvas.height / dpr + "px";

    const context = canvas.getContext("2d");
    if (!context) {
      throw new PdfEngineError("E_INTERNAL", "无法创建 2D 画布上下文");
    }

    this.acquire();
    let task: ReturnType<PDFPageProxy["render"]>;
    try {
      task = this.page.render({
        canvasContext: context,
        ...(clip ? { transform: [1, 0, 0, 1, -clip.x, -clip.y] } : {}),
        viewport,
        canvas,
        ...(req.backgroundColor ? { background: req.backgroundColor } : {}),
      });
    } catch (err) {
      this.release();
      canvas.width = canvas.height = 0;
      throw toPdfEngineError(err, { stage: "render" });
    }
    const cancel = () => task.cancel();
    const promise = this.tasks.run(() => task.promise, cancel).then(
      () => canvas,
      // 取消是正常流程（契约 R5/05 §7），不应作为错误冒泡到 UI；
      // toPdfEngineError 已经把 AbortException / RenderingCancelledException 归为 E_CANCELED。
      (err: unknown) => {
        canvas.width = canvas.height = 0;
        throw toPdfEngineError(err, { stage: "render" });
      },
    ).finally(() => this.release());

    return { promise, cancel };
  }

  dispose(): void {
    if (this.cached() || this.users.has(this.page)) return;
    try {
      this.page.cleanup();
    } catch (err) {
      logPdfInfo("page.cleanup 失败", { pageNo: this.pageNo, detail: err instanceof Error ? err.message : String(err) });
    }
  }
}

const PAGE_HANDLE_LIMIT = 24;

class DocumentHandleImpl implements DocumentHandle {
  readonly docId: number;
  readonly pageCount: number;
  private disposed = false;
  private readonly users = new WeakMap<PDFPageProxy, number>();
  private readonly pageCache = new Map<number, Promise<PageHandleImpl>>();

  constructor(
    private readonly doc: PDFDocumentProxy,
    private readonly closeWorker: () => Promise<void>,
    private readonly tasks: DocumentTasks,
    docId: number,
    readonly invalidated: AbortSignal,
  ) {
    this.docId = docId;
    this.pageCount = doc.numPages;
  }

  async getPage(pageNo: number): Promise<PageHandle> {
    this.tasks.check();
    if (!Number.isInteger(pageNo) || pageNo < 1 || pageNo > this.pageCount) {
      throw new PdfEngineError("E_INVALID_ARG", "页码越界: " + String(pageNo));
    }
    const cached = this.pageCache.get(pageNo);
    if (cached !== undefined) {
      this.pageCache.delete(pageNo);
      this.pageCache.set(pageNo, cached);
      return cached;
    }

    const promise = this.tasks.run(() => this.doc.getPage(pageNo)).then(
      (page) => {
        this.tasks.check();
        return new PageHandleImpl(page, this.users, () => this.pageCache.has(pageNo), this.tasks);
      },
      (err: unknown) => {
        throw toPdfEngineError(err, { stage: "page" });
      },
    );
    // 失败不得永久缓存：否则这一页此后再也重试不出来。
    void promise.catch(() => {
      if (this.pageCache.get(pageNo) === promise) this.pageCache.delete(pageNo);
    });
    this.pageCache.set(pageNo, promise);
    if (this.pageCache.size > PAGE_HANDLE_LIMIT) {
      const [oldPage, old] = this.pageCache.entries().next().value!;
      this.pageCache.delete(oldPage);
      void old.then(page => {
        if (!this.pageCache.has(oldPage)) page.dispose();
      }, () => {});
    }
    return promise;
  }

  async getOutline(): Promise<OutlineNode[]> {
    try {
      const outline = await this.tasks.run(() => this.doc.getOutline());
      if (!outline) return [];
      // Avoid flooding the worker with thousands of page-index requests
      // while the reader is still loading text and tiles. Iteration also
      // makes a deeply nested table of contents safe to traverse.
      const result: OutlineNode[] = [];
      const pending = outline.map(node => ({ node, into: result })).reverse();
      const work: { item: OutlineNode; dest: unknown }[] = [];
      while (pending.length) {
        const { node, into } = pending.pop()!;
        const item: OutlineNode = { title: node.title, pageNo: null, children: [] };
        into.push(item);
        work.push({ item, dest: node.dest });
        for (let i = (node.items?.length ?? 0) - 1; i >= 0; --i) {
          pending.push({ node: node.items[i]!, into: item.children });
        }
      }
      let next = 0;
      const consume = async () => {
        while (!this.disposed && next < work.length) {
          const { item, dest } = work[next++]!;
          item.pageNo = await this.resolveDestPage(dest);
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, work.length) }, consume));
      return this.disposed ? [] : result;
    } catch (err) {
      // Outline 是可选信息：失败返回空数组，不打断阅读（M05 Prompt 第 26 条）。
      if (!this.disposed) logPdfInfo("读取 PDF 目录失败", { detail: err instanceof Error ? err.name : "unknown" });
      return [];
    }
  }

  private async resolveDestPage(dest: unknown): Promise<number | null> {
    try {
      const explicit = typeof dest === "string" ? await this.tasks.run(() => this.doc.getDestination(dest)) : dest;
      if (!Array.isArray(explicit) || explicit.length === 0) return null;
      if (this.disposed) return null;
      const index: number = Number.isInteger(explicit[0]) ? explicit[0]
        : await this.tasks.run(() => this.doc.getPageIndex(explicit[0]));
      return index >= 0 && index < this.pageCount ? index + 1 : null;
    } catch {
      return null;
    }
  }

  async getMetadata(): Promise<PdfMetadata> {
    try {
      const { info } = await this.tasks.run(() => this.doc.getMetadata());
      const pick = (key: string): string | null => {
        const value = (info as Record<string, unknown>)[key];
        return typeof value === "string" && value.length > 0 ? value : null;
      };
      return {
        title: pick("Title"),
        author: pick("Author"),
        subject: pick("Subject"),
        keywords: pick("Keywords"),
        producer: pick("Producer"),
        creator: pick("Creator"),
        creationDate: pick("CreationDate"),
      };
    } catch {
      return { title: null, author: null, subject: null, keywords: null, producer: null, creator: null, creationDate: null };
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.tasks.stop();
    for (const entry of this.pageCache.values()) void entry.then(page => page.dispose(), () => {});
    this.pageCache.clear();
    // Do not await a stalled getPage before destroying its worker.
    await this.closeWorker();
  }
}

export const pdfEngine: PdfEngine = {
  async openDocument({ url, docId, sizeBytes, signal }) {
    const startedAt = Date.now();
    const sequence = ++openSequence;
    openSequenceByDocId.set(docId, sequence);

    // 资源 URL 一律绝对化：pdfjs 会把字符串原样交给 worker 拼接 fetch。
    const baseUri = currentDocumentBaseUri();
    const resources: PdfResourceUrls = buildPdfResourceUrls(baseUri);
    logPdfInfo("openDocument 开始", { documentId: docId, url, baseUri, resources });

    let loadingTask: PDFDocumentLoadingTask | null = null;
    const source = sizeBytes && sizeBytes > RANGE_LIMIT && Number.isSafeInteger(sizeBytes)
      ? new RangeSource(url, sizeBytes) : undefined;
    let transport: LocalTransport | undefined;
    let rejectOpen!: (err: unknown) => void;
    const failed = new Promise<never>((_, reject) => { rejectOpen = reject; });
    const tasks = new DocumentTasks();
    const invalidation = new AbortController();
    let destroyed = false;
    const destroyOnce = async () => {
      if (destroyed) return;
      destroyed = true;
      tasks.stop();
      source?.abort();
      await destroyQuietly(loadingTask);
    };
    const cancel = () => {
      rejectOpen(new PdfEngineError("E_CANCELED", "文档已关闭"));
      void destroyOnce();
    };
    // Suppress a rejection if abort arrives during the first fetch before
    // the loading task exists. Promise.race below still observes the error.
    void failed.catch(() => {});
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      if (source && !signal?.aborted) {
        try {
          const initial = await source.readInitial();
          transport = new LocalTransport(source, initial, err => {
              const failure = new PdfEngineError("E_IO", "PDF 文件已更改或读取失败，请重新打开");
              tasks.stop(failure);
              if (!destroyed) invalidation.abort(failure);
            rejectOpen(err);
            void destroyOnce();
          });
        } catch (err) {
          if (signal?.aborted) throw new PdfEngineError("E_CANCELED", "文档已关闭");
          if (err instanceof SourceChanged || source.length > MAX_FULL_FALLBACK_BYTES) {
            throw new PdfEngineError("E_IO", "无法确认 PDF 文件版本或读取文件区间，请重新打开");
          }
          if (!signal?.aborted) logPdfInfo("分段传输不可用，使用常规 PDF 加载", {
            documentId: docId, reason: err instanceof Error ? err.name : "unknown",
          });
        }
      }
      if (signal?.aborted || destroyed) throw new PdfEngineError("E_CANCELED", "文档已关闭");
      loadingTask = getDocument({
        ...(transport ? { range: transport, rangeChunkSize: RANGE_CHUNK, disableStream: true, disableAutoFetch: true }
          : { url, rangeChunkSize: 4 * 1024 * 1024 }),
        cMapUrl: resources.cMapUrl,
        cMapPacked: true,
        standardFontDataUrl: resources.standardFontDataUrl,
        wasmUrl: resources.wasmUrl,
        iccUrl: resources.iccUrl,
      });
      const doc = await Promise.race([loadingTask.promise, failed]);
      if (openSequenceByDocId.get(docId) !== sequence) {
        // 期间同 docId 又发起了一次打开：这份结果已作废，必须销毁而不是返回。
        await destroyOnce();
        throw new PdfEngineError("E_CANCELED", "文档已切换，本次打开被取消");
      }
      if (transport) source?.enableReadAhead();
      logPdfInfo("openDocument 成功", { documentId: docId, pageCount: doc.numPages, elapsedMs: Date.now() - startedAt });
      return new DocumentHandleImpl(doc, destroyOnce, tasks, docId, invalidation.signal);
    } catch (err) {
      const stage: PdfErrorStage = "open";
      const error = toPdfEngineError(err, { stage });
      await destroyOnce();
      if (error.code === "E_CANCELED") {
        logPdfInfo("openDocument 被取消", { documentId: docId, elapsedMs: Date.now() - startedAt });
      } else {
        void reportPdfFailure({
          stage,
          documentId: docId,
          sourcePath: describeSourcePath(url),
          url,
          resources,
          workerSrc: String(GlobalWorkerOptions.workerSrc),
          error,
          elapsedMs: Date.now() - startedAt,
        });
      }
      throw error;
    } finally {
      signal?.removeEventListener('abort', cancel);
      if (openSequenceByDocId.get(docId) === sequence) openSequenceByDocId.delete(docId);
    }
  },
};
