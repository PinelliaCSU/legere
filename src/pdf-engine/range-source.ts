export const RANGE_LIMIT = 8 * 1024 * 1024;
// One large PDF.js request owns an entire byte reservation. Split that
// reservation between lanes only for streams longer than four windows.
export const CONTIGUOUS_LANES = 4;
const PARALLEL_AFTER = 4 * RANGE_LIMIT;
export const MAX_FULL_FALLBACK_BYTES = 32 * 1024 * 1024;
// Scattered page trees can touch one object every few hundred KiB. Fetching
// 256 KiB per node read an entire 1,200-page sample just to resolve the tree.
export const RANGE_CHUNK = 16 * 1024;
// Dense directories at the front otherwise pay for a series of tiny round
// trips. This prefix covers the local tree while later sparse reads stay small.
export const INITIAL_RANGE = 256 * 1024;
export const MAX_PARALLEL_RANGES = 8;

type Waiter = { bytes: number; grant: () => void; fail: (reason: unknown) => void };

export class SourceChanged extends Error {}

/** The protocol uses inclusive byte ranges. PDF.js asks for [begin,end) and
 * expects exactly one ArrayBuffer per request, even if the span exceeds 8 MiB.
 * No independent segment cache here: worker and Rust already own those bytes. */
export class RangeSource {
  private version?: string;
  private control = new AbortController();
  private fallback?: Promise<Uint8Array>;
  private active = 0;
  private bytesInFlight = 0;
  private waiting: Waiter[] = [];
  constructor(readonly url: string, readonly length: number, private request: typeof fetch = globalThis.fetch.bind(globalThis)) {
    if (!Number.isSafeInteger(length) || length < 1) throw new RangeError("无效的 PDF 长度");
  }

  read(begin: number, end: number) {
    return this.load(begin, end, "strict");
  }

  readInitial() {
    return this.load(0, Math.min(this.length, INITIAL_RANGE), "initial");
  }

  readAfterOpen(begin: number, end: number) {
    return this.load(begin, end, "opened");
  }

  private async load(begin: number, end: number, phase: "strict" | "initial" | "opened"): Promise<Uint8Array> {
    this.validate(begin, end);
    const large = this.length > MAX_FULL_FALLBACK_BYTES;
    if (!this.fallback) {
      const bytes = await this.admit(end - begin, async () => {
        // A request that was already queued may now share a pending recovery.
        if (this.fallback) return;
        try {
          const retry = large && (phase === "initial" || (phase === "opened" && !!this.version));
          return await this.fetchSpan(begin, end, retry);
        } catch (err) {
          if (large || phase !== "opened" || !this.version || !this.recoverable(err)) throw err;
          // Queue exactly one full response. Release the current reservation
          // before awaiting it, otherwise large spans could deadlock the FIFO.
          this.fallback ??= this.admit(this.length, () => this.recover());
        }
      });
      if (bytes) return bytes;
    }
    this.control.signal.throwIfAborted();
    const full = await this.fallback!;
    // Each PDF.js request needs a transferable copy. A burst of callers
    // sharing the same promise must still respect the byte/slot limits.
    return this.admit(end - begin, () => full.slice(begin, end));
  }

  private async admit<T>(length: number, work: () => T | Promise<T>): Promise<T> {
    this.control.signal.throwIfAborted();
    const bytes = Math.min(length, RANGE_LIMIT);
    if (this.waiting.length || !this.canStart(bytes)) {
      await new Promise<void>((grant, fail) => this.waiting.push({ bytes, grant, fail }));
    } else {
      this.reserve(bytes);
    }
    try {
      this.control.signal.throwIfAborted();
      return await work();
    } finally {
      this.active--;
      this.bytesInFlight -= bytes;
      while (this.waiting.length && this.canStart(this.waiting[0]!.bytes)) {
        const next = this.waiting.shift()!;
        this.reserve(next.bytes);
        next.grant();
      }
    }
  }

  private recoverable(error: unknown): boolean {
    return !this.control.signal.aborted && !(error instanceof SourceChanged || error instanceof RangeError)
      && !(error instanceof Error && error.name === "AbortError");
  }

  private async fetchSpan(begin: number, end: number, retry: boolean) {
    // At most one retry per PDF.js request. Retain completed segments and
    // verify the pinned strong ETag on every response, including retries.
    const parent = this.control.signal;
    const segment = async (start: number, stop: number, signal: AbortSignal) => {
      try {
        return await this.fetchSegment(start, stop, signal);
      } catch (err) {
        if (!retry || signal.aborted || !this.recoverable(err)) throw err;
        retry = false;
        return this.fetchSegment(start, stop, signal);
      }
    };
    if (end - begin <= RANGE_LIMIT) return segment(begin, end, parent);
    let cursor = begin + RANGE_LIMIT;
    // Only allocate the requested contiguous result after the first part
    // succeeds. A failed large read never allocates the entire document.
    const combined = await segment(begin, cursor, parent).then(first => {
      parent.throwIfAborted();
      const bytes = new Uint8Array(end - begin);
      bytes.set(first);
      return bytes;
    });
    const fill = async (step: number, signal: AbortSignal) => {
      while (cursor < end) {
        signal.throwIfAborted();
        const start = cursor;
        cursor += Math.min(step, end - start);
        const bytes = await segment(start, cursor, signal);
        signal.throwIfAborted();
        combined.set(bytes, start - begin);
      }
    };
    if (end - begin <= PARALLEL_AFTER) {
      await fill(RANGE_LIMIT, parent);
      return combined;
    }

    // The outer FIFO reservation already accounts for all 8 MiB. A lane
    // claims its next offset before awaiting its own body and never queues
    // recursively. On failure stop siblings, but keep the reservation until
    // even a pending arrayBuffer which ignores cancellation has settled.
    parent.throwIfAborted();
    const group = new AbortController();
    const stop = () => group.abort(parent.reason);
    parent.addEventListener("abort", stop, { once: true });
    try {
      await Promise.all(Array.from({ length: CONTIGUOUS_LANES }, () =>
        fill(RANGE_LIMIT / CONTIGUOUS_LANES, group.signal).catch(error => group.abort(error))));
      group.signal.throwIfAborted();
      return combined;
    } finally {
      parent.removeEventListener("abort", stop);
    }
  }

  private canStart(bytes: number) {
    return this.active < MAX_PARALLEL_RANGES && this.bytesInFlight + bytes <= RANGE_LIMIT;
  }

  private reserve(bytes: number) {
    this.active++;
    this.bytesInFlight += bytes;
  }

  private async fetchSegment(begin: number, end: number, signal: AbortSignal): Promise<Uint8Array> {
    const headers = { Range: "bytes=" + begin + "-" + (end - 1) };
    const response = await this.request(this.url, { headers, signal, cache: "no-store" });
    const tag = response.headers.get("etag");
    // A transient error (e.g. 503) may lack an ETag. Never accept its body,
    // and never retry an explicit source change as a transient transport error.
    if (response.status === 409 || (this.version && tag !== null && tag !== this.version)) {
      await response.body?.cancel().catch(() => {});
      throw new SourceChanged("文件在读取期间发生变化");
    }
    if (response.status !== 206 || !tag || tag.startsWith("W/") ||
      response.headers.get("content-range") !== "bytes " + begin + "-" + (end - 1) + "/" + this.length ||
      Number(response.headers.get("content-length")) !== end - begin) {
      await response.body?.cancel();
      throw new Error("PDF 区间响应不匹配");
    }
    this.version = tag;
    const bytes = new Uint8Array(await response.arrayBuffer());
    signal.throwIfAborted();
    if (bytes.length !== end - begin) throw new Error("PDF 区间读取不完整");
    return bytes;
  }

  private validate(begin: number, end: number) {
    if (![begin,end].every(Number.isSafeInteger) || begin < 0 || end > this.length || end <= begin) {
      throw new RangeError("无效的 PDF 请求范围");
    }
    this.control.signal.throwIfAborted();
  }

  private async recover() {
    const response = await this.request(this.url, { signal: this.control.signal, cache: "no-store" });
    if (response.status !== 200 || response.headers.get("etag") !== this.version ||
      Number(response.headers.get("content-length")) !== this.length) {
      await response.body?.cancel();
      throw new SourceChanged("无法确认文档版本");
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    this.control.signal.throwIfAborted();
    if (bytes.length !== this.length) throw new Error("PDF 读取不完整");
    return bytes;
  }

  abort() {
    this.control.abort();
    for (const item of this.waiting) item.fail(this.control.signal.reason);
    this.waiting = [];
    // An abort may beat the failed reader's continuation that would await it.
    void this.fallback?.catch(() => {});
    this.fallback = undefined;
  }
}
