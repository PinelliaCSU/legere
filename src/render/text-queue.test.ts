import { afterEach, expect, it, vi } from "vitest";
import { TextQueue } from "./text-queue";

const text = { text: "ok", items: [], itemStarts: [] };

function fill(queue: TextQueue) {
  let finish!: () => void;
  const blocked = new Promise<typeof text>(resolve => { finish = () => resolve(text); });
  const layer = { signal: new AbortController().signal, layer: true };
  const started = Array.from({ length: 6 }, (_, i) => queue.request(i + 1, () => blocked, layer));
  expect(queue.running).toBe(6);
  return { finish, started, layer };
}

afterEach(() => vi.useRealTimers());

function pendingText() {
  let finish!: () => void, fail!: (error: unknown) => void;
  const task = new Promise<typeof text>((resolve, reject) => {
    finish = () => resolve(text);
    fail = reject;
  });
  return { task, finish, fail, start: vi.fn(() => task) };
}

it("detaches repeated searches and layers from one stalled extraction before it completes", async () => {
  const queue = new TextQueue();
  const { task, finish } = pendingText();
  // A mocked start records async settlement and attaches its own .then().
  // Count calls directly so the spy only sees the queue's continuation.
  let starts = 0;
  const start = () => { starts++; return task; };
  const continuations = vi.spyOn(task, "then");
  for (let i = 0; i < 100; ++i) {
    const controller = new AbortController();
    const pending = queue.request(25, start, { signal: controller.signal, layer: i % 2 === 0 });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect([queue.running, queue.queued]).toEqual([1, 0]);
  }
  const live = new AbortController();
  const unsubscribe = vi.spyOn(live.signal, "removeEventListener");
  const result = queue.request(25, start, live);
  expect(queue.request(25, start)).toBe(task);
  expect(starts).toBe(1);
  expect(continuations).toHaveBeenCalledOnce();
  finish();
  await expect(result).resolves.toBe(text);
  expect(unsubscribe).toHaveBeenCalledOnce();
  expect(queue.running).toBe(0);
});

it("keeps promoted layers abortable without dropping a shared foreground search", async () => {
  const queue = new TextQueue();
  const full = fill(queue);
  const blocked = pendingText();
  const controller = new AbortController();
  const layer = queue.request(77, blocked.start, { signal: controller.signal, layer: true });
  expect(queue.queued).toBe(1);
  const search = queue.request(77, blocked.start, new AbortController());
  expect([queue.running, queue.queued]).toEqual([7, 0]);
  const reason = new Error("unmounted");
  controller.abort(reason);
  await expect(layer).rejects.toBe(reason);
  expect(queue.running).toBe(7);
  blocked.finish();
  await expect(search).resolves.toBe(text);
  expect(blocked.start).toHaveBeenCalledOnce();
  full.finish();
  await Promise.all(full.started);
  expect(queue.running).toBe(0);
});

it("detaches an old subscriber after clear and ignores a late task failure for a reopened page", async () => {
  const queue = new TextQueue();
  const old = pendingText(), next = pendingText();
  const controller = new AbortController();
  const previous = queue.request(3, old.start, controller);
  queue.clear();
  const live = queue.request(3, next.start, new AbortController());
  controller.abort();
  await expect(previous).rejects.toMatchObject({ name: "AbortError" });
  old.fail(new Error("worker destroyed"));
  await Promise.resolve();
  expect(queue.running).toBe(1);
  expect(queue.request(3, next.start)).toBe(next.task);
  next.finish();
  await expect(live).resolves.toBe(text);
  expect(next.start).toHaveBeenCalledOnce();
});

it("forwards a shared rejection, releases abort listeners and allows another extraction", async () => {
  const queue = new TextQueue();
  const { fail, start } = pendingText();
  const controller = new AbortController();
  const unsubscribe = vi.spyOn(controller.signal, "removeEventListener");
  const first = queue.request(5, start, controller);
  const second = queue.request(5, start, { signal: controller.signal, layer: true });
  const failure = new Error("unreadable");
  fail(failure);
  await Promise.all([expect(first).rejects.toBe(failure), expect(second).rejects.toBe(failure)]);
  expect(unsubscribe).toHaveBeenCalledTimes(2);
  expect(start).toHaveBeenCalledOnce();
  expect(queue.running).toBe(0);
  await expect(queue.request(5, async () => text)).resolves.toBe(text);
});

it("rejects an already aborted consumer without starting and releases a synchronously failed job", async () => {
  const queue = new TextQueue();
  const controller = new AbortController();
  controller.abort();
  const failure = new Error("failed to start");
  const start = vi.fn(() => { throw failure; });
  await expect(queue.request(9, start, controller)).rejects.toMatchObject({ name: "AbortError" });
  expect(start).not.toHaveBeenCalled();
  await expect(queue.request(9, start, new AbortController())).rejects.toBe(failure);
  expect([queue.running, queue.queued]).toEqual([0, 0]);
  await expect(queue.request(9, async () => text)).resolves.toBe(text);
});

it("discards superseded layers and keeps the last destination selectable during a concurrent search", async () => {
  vi.useFakeTimers();
  const queue = new TextQueue();
  const { finish, started, layer } = fill(queue);
  const run = vi.fn(async () => text);
  for (let i = 100; i < 200; ++i) {
    queue.focus(i);
    const request = new AbortController();
    const result = queue.request(i, run, { layer: true, signal: request.signal });
    vi.advanceTimersByTime(50);
    request.abort();
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
  }
  expect(run).not.toHaveBeenCalled();
  expect(queue.queued).toBe(0);
  const searching = queue.request(800, () => started[0]!);
  expect(queue.running).toBe(7);
  queue.focus(900);
  const a = queue.request(900, run, layer);
  const b = queue.request(900, run, layer);
  const hidden = queue.request(901, run, layer);
  vi.advanceTimersByTime(100);
  expect(queue.running).toBe(8);
  expect(queue.queued).toBe(1);
  expect(await a).toBe(await b);
  expect(run).toHaveBeenCalledOnce();
  finish();
  await Promise.all([...started, searching, hidden]);
  expect(run).toHaveBeenCalledTimes(2);
  expect([queue.running, queue.queued]).toEqual([0, 0]);
});

it("promotes the same page to a shared search and drops queued work when the book changes", async () => {
  vi.useFakeTimers();
  const queue = new TextQueue();
  const { finish, started, layer } = fill(queue);
  const run = vi.fn(async () => text);
  const mounted = queue.request(100, run, layer);
  const search = queue.request(100, run);
  expect(await mounted).toBe(await search);
  expect(run).toHaveBeenCalledOnce();
  queue.focus(101);
  const detached = queue.request(101, run, layer);
  queue.clear();
  await expect(detached).rejects.toMatchObject({ name: "AbortError" });
  vi.advanceTimersByTime(500);
  expect(run).toHaveBeenCalledOnce();
  const later = fill(queue);
  finish();
  await Promise.all(started);
  expect(queue.running).toBe(6);
  later.finish();
  await Promise.all(later.started);
  expect(queue.running).toBe(0);
});
