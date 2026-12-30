import { CMD } from "../contracts/cmd";
import { call } from "../core/ipc";
import type { DocumentSourceDto } from "../contracts/types";
import { pdfEngine } from "../pdf-engine";
import type { DocumentHandle, PageGeometry } from "../pdf-engine/types";
import type { ReadMode, RenderScheduler } from "../render";
import { PageIndex, checkGeometry } from "../render/page-index";
import type { Trace } from "../render/trace";
import type { ReadProgress } from "./progress";
import { READER_DEFAULT_MODE_KEY, READER_DEFAULT_SCALE_KEY, parseDefaultMode, parseDefaultScale } from "../settings/reader-prefs";
import { clampScale, MAX_SCALE, MIN_SCALE } from "./zoom";

export type ReadyBook = { doc: DocumentHandle; index: PageIndex; target: number; mode: ReadMode; scale: number;
  failed: boolean; progressUnavailable: boolean; sourceBytes?: number };
export type TextBook = { textSource: DocumentSourceDto; progressRequest: ReturnType<ReadProgress> };

const FALLBACK_SIZE: PageGeometry = { widthPt: 595, heightPt: 842, rotation: 0 };
export const clampPage = (page: number, count: number) =>
  Number.isFinite(page) ? Math.max(1, Math.min(count, Math.trunc(page))) : 1;

/** Each open owns its own cancellation signal. User navigation can win both
 * the progress race and the first geometry request, including on the same id. */
export class ReaderSession {
  private abort = new AbortController();
  private handle?: DocumentHandle;
  private requested?: number;
  private wake?: () => void;
  private get closed() { return this.abort.signal.aborted; }

  constructor(private id: number, private scheduler: RenderScheduler, private trace: Trace,
    private readProgress: ReadProgress = documentId => call(CMD.PROGRESS_GET, { documentId })) {}
  jump(page: number) {
    this.requested = page;
    this.wake?.();
  }

  async open(initialPage?: number, onSettings?: (value: Record<string, string>) => void): Promise<ReadyBook | TextBook | undefined> {
    this.trace("open");
    let readFailed = false;
    const progressRequest = this.readProgress(this.id);
    const progress = progressRequest.catch(() => {
      readFailed = true;
      return null;
    });
    const settings = call(CMD.SETTINGS_GET_ALL, {}).catch((): Record<string, string> => ({}));
    void settings.then(value => { if (!this.closed) onSettings?.(value); });
    const source = await call(CMD.DOCUMENT_URL, { id: this.id });
    if (this.closed) return;
    this.trace("source", { size: source.sizeBytes ?? 0 });
    // Route text formats before allocating a PDF document, keeping PDF opening unchanged.
    if (/\.(?:txt|md)$/i.test(source.fileName)) return { textSource: source, progressRequest };
    const handle = await pdfEngine.openDocument({
      url: source.url, docId: this.id, sizeBytes: source.sizeBytes, signal: this.abort.signal,
    });
    if (this.closed) { await handle.dispose(); return; }
    this.handle = handle;
    this.trace("document", { pages: handle.pageCount });
    if (handle.pageCount < 1) throw new RangeError("空文档");
    const interrupted = () => new Promise<null>(resolve => { this.wake = () => resolve(null); });
    const measure = (page: number) => handle.getPage(page)
      .then(p => checkGeometry(p.geometry)).catch(() => undefined);
    // A search result supplies its target without a progress lookup. Start
    // measuring now. Use any saved preferences available by the first layout,
    // but never let a delayed reply block or reposition an explicit jump.
    const explicit = this.requested ?? initialPage;
    const first = explicit === undefined ? undefined : clampPage(explicit, handle.pageCount);
    const early = first === undefined ? undefined : measure(first);
    const preferred = <T>(value: Promise<T>) => Promise.race(
      early ? [value, interrupted(), early.then(() => null)] : [value, interrupted()],
    );
    const saved = this.requested === undefined ? await preferred(progress) : null;
    const prefs = saved || this.requested !== undefined || this.closed ? null : await preferred(settings);
    const mode = parseDefaultMode(saved?.mode ?? prefs?.[READER_DEFAULT_MODE_KEY]) ?? "continuous";
    const scale = clampScale(saved && saved.zoom >= MIN_SCALE && saved.zoom <= MAX_SCALE
      ? saved.zoom : parseDefaultScale(prefs?.[READER_DEFAULT_SCALE_KEY]) ?? 1);

    while (!this.closed) {
      const target = clampPage(this.requested ?? initialPage ?? saved?.pageNo ?? 1, handle.pageCount);
      this.trace("target", { pageNo: target, scale, mode });
      const geometry = await Promise.race([
        first === target && early ? early : measure(target), interrupted(),
      ]);
      if (this.closed) return;
      if (geometry === null || (this.requested !== undefined && clampPage(this.requested, handle.pageCount) !== target)) continue;
      this.wake = undefined;
      const index = new PageIndex(handle.pageCount, geometry ?? FALLBACK_SIZE, scale);
      if (geometry) index.measure(target, geometry);
      this.scheduler.setDocument(handle);
      this.trace("measured", { pageNo: target, failed: !geometry });
      void call(CMD.DOCUMENT_TOUCH_OPENED, { id: this.id }).catch(() => undefined);
      return { doc: handle, target, index, scale, mode, failed: !geometry, sourceBytes: source.sizeBytes,
        progressUnavailable: readFailed && this.requested === undefined && initialPage === undefined };
    }
  }

  close() {
    if (this.closed) return;
    this.abort.abort();
    this.wake?.();
    this.scheduler.setDocument(null);
    void this.handle?.dispose();
    this.trace("closed");
  }
}
