import type { TextContentHandle } from "../pdf-engine/types";
import type { TextRequest } from "./types";

type Work = () => Promise<TextContentHandle>;
type Result = { value: TextContentHandle } | { error: unknown };
type Active = { task: Promise<TextContentHandle>; subscribers: Set<Waiter> };
type Waiter = {
  page: number;
  layer: boolean;
  start: Work;
  begin: (job: Active) => void;
  finish: (result: Result) => void;
  cancel: () => void;
};

// PDF.js getTextContent has no independent cancel operation. Bound the work
// already handed to the worker. Keep one place for an explicit query and one
// for a destination that has stopped changing. The latter may be needed even
// if every previous page's extraction stalls after its raster is available.
const NORMAL = 6;
const STABLE_MS = 100;

export class TextQueue {
  private readonly active = new Map<number, Active>();
  private readonly waiting = new Set<Waiter>();
  private destination = 0;
  private reserve?: ReturnType<typeof setTimeout>;

  get running() { return this.active.size; }
  get queued() { return this.waiting.size; }
  get canPrefetch() { return this.running < NORMAL && !this.queued; }

  focus(page: number) {
    if (page === this.destination) return;
    this.destination = page;
    this.cancelReserve();
    this.drain();
  }

  clear() {
    this.cancelReserve();
    this.destination = 0;
    this.active.clear();
    for (const waiter of this.waiting) waiter.cancel();
  }

  request(page: number, start: Work, options?: TextRequest): Promise<TextContentHandle> {
    const { signal, layer = false } = options ?? {};
    if (signal?.aborted) return Promise.reject(signal.reason);
    const shared = this.active.get(page);
    if (!signal) {
      if (shared) return shared.task;
      if (this.running < NORMAL || (!layer && this.running < NORMAL + 1)) return this.run(page, start).task;
    }
    // A page can stall in PDF.js long after many previous layers or searches
    // were abandoned. Only one continuation owns the underlying task. Keep
    // each consumer removable even after promotion from the waiting queue.
    return new Promise((resolve, reject) => {
      let owner: Active | undefined;
      const waiter: Waiter = {
        page, layer, start,
        begin: job => {
          this.waiting.delete(waiter);
          owner = job;
          job.subscribers.add(waiter);
        },
        finish: result => {
          signal?.removeEventListener("abort", waiter.cancel);
          this.waiting.delete(waiter);
          owner?.subscribers.delete(waiter);
          if ("error" in result) reject(result.error);
          else resolve(result.value);
        },
        cancel: () => waiter.finish({ error: signal?.reason ?? new DOMException("文档已关闭", "AbortError") }),
      };
      signal?.addEventListener("abort", waiter.cancel, { once: true });
      if (shared) waiter.begin(shared);
      else {
        this.waiting.add(waiter);
        this.drain();
      }
    });
  }

  private run(page: number, start: Work) {
    let task: Promise<TextContentHandle>;
    try { task = start(); } catch (error) { task = Promise.reject(error); }
    const job: Active = { task, subscribers: new Set() };
    this.active.set(page, job);
    for (const waiter of this.waiting) if (waiter.page === page) waiter.begin(job);
    const settle = (result: Result) => {
      for (const waiter of job.subscribers) waiter.finish(result);
      if (this.active.get(page) !== job) return;
      this.active.delete(page);
      this.drain();
    };
    void task.then(value => settle({ value }), error => settle({ error }));
    return job;
  }

  private cancelReserve() {
    clearTimeout(this.reserve);
    this.reserve = undefined;
  }

  private drain() {
    let focused: Waiter | undefined;
    for (const item of this.waiting) {
      if (item.page === this.destination) { focused = item; break; }
    }
    if (focused && this.running < NORMAL) this.run(focused.page, focused.start);
    for (const item of this.waiting) {
      if (this.running >= NORMAL + 1) break;
      if (!item.layer || this.running < NORMAL) this.run(item.page, item.start);
    }
    if (!focused || !this.waiting.has(focused) || this.running >= NORMAL + 2) {
      this.cancelReserve();
    } else if (this.reserve === undefined) {
      this.reserve = setTimeout(() => {
        this.reserve = undefined;
        for (const item of this.waiting) {
          if (item.page === this.destination && this.running < NORMAL + 2) {
            this.run(item.page, item.start);
            break;
          }
        }
      }, STABLE_MS);
    }
  }
}
