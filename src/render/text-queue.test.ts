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
