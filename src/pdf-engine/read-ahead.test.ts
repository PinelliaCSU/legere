import { describe, expect, it } from "vitest";
import { RANGE_CHUNK as chunk, RangeSource, SourceChanged } from "./range-source";

const size = 4_000 * chunk + 37;
const pattern = (position: number) => position % 251;
const content = (start: number, end: number) =>
  Uint8Array.from({ length: end - start }, (_, index) => pattern(start + index));

function sequential(override?: (begin: number, end: number) => Response | Promise<void> | undefined) {
  const spans: [number, number][] = [];
  const source = new RangeSource("pdf", size, async (_, init) => {
    const range = new Headers(init?.headers).get("Range");
    const [, first, last] = /^bytes=(\d+)-(\d+)$/.exec(range ?? "") ?? [];
    if (!first || !last) throw new Error("Unbounded request");
    const begin = Number(first), end = Number(last) + 1;
    spans.push([begin, end]);
    const other = await override?.(begin, end);
    if (other) return other;
    return new Response(content(begin, end), { status: 206, headers: {
      "Content-Range": `bytes ${begin}-${end - 1}/${size}`,
      "Content-Length": String(end - begin),
      etag: '"fixed"',
    } });
  });
  const read = (n: number) => source.readAfterOpen(n * chunk, Math.min((n + 1) * chunk, size));
  const requests = () => spans.map(([a, b]) => [a / chunk, b / chunk]);
  return { source, read, requests };
}

describe("directional reads after document open", () => {
  it("keeps initial, scattered and changing directions exact", async () => {
    const { source, read, requests } = sequential();
    await read(20); await read(21); await read(22);
    source.enableReadAhead();
    for (const n of [23, 24, 31, 32, 31, 81, 103]) await read(n);
    expect(requests()).toEqual([20,21,22,23,24,31,32,31,81,103].map(n => [n, n + 1]));
    await expect(source.readAfterOpen(-1, chunk - 1)).rejects.toThrow(RangeError);
    await expect(source.readAfterOpen(size, size + 1)).rejects.toThrow(RangeError);
  });

  it("coalesces a proven stream in either direction and releases the previous window", async () => {
    const { source, read, requests } = sequential();
    source.enableReadAhead();
    for (const n of [20, 21, 22, 23, 24, 25, 40, 39, 38, 37, 36, 22]) {
      const bytes = await read(n);
      expect(bytes.length).toBe(chunk);
      expect(bytes.every((value, index) => value === pattern(n * chunk + index))).toBe(true);
      structuredClone(bytes.buffer, { transfer: [bytes.buffer] });
    }
    expect(requests()).toEqual([[20,21],[21,22],[22,30],[40,41],[39,40],[31,39],[22,23]]);
  });

  it("clips a run to file bounds and serves the short final request from it", async () => {
    const { source, read, requests } = sequential();
    source.enableReadAhead();
    for (const n of [5,4,3,2,1,0,3996,3997,3998,3999]) await read(n);
    expect(await read(4000)).toEqual(content(4000 * chunk, size));
    expect(requests()).toEqual([[5,6],[4,5],[0,4],[3996,3997],[3997,3998],[3998,size / chunk]]);
  });

  it("shares one in-flight window without transferring it or chaining more speculative windows", async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const { source, read, requests } = sequential(start => start === 12 * chunk ? held : undefined);
    source.enableReadAhead();
    await read(10); await read(11);
    const pending = Promise.all([12,13,13,14,15,16,17,18,19,20,21,22].map(read));
    release();
    const bytes = await pending;
    expect(requests()).toEqual([[10,11],[11,12],[12,20],[20,21],[21,22],[22,23]]);
    const transfer = bytes[1]!.buffer;
    structuredClone(transfer, { transfer: [transfer] });
    expect(bytes[2]!.byteLength).toBe(chunk);
    expect(bytes[2]![42]).toBe(pattern(13 * chunk + 42));
  });

  it("stops using a retained window when another request detects a changed source", async () => {
    const { source, read, requests } = sequential(start =>
      start === 44 * chunk ? new Response(null, { status: 409 }) : undefined);
    source.enableReadAhead();
    await read(10); await read(11); await read(12);
    await expect(read(44)).rejects.toThrow(SourceChanged);
    await expect(read(13)).rejects.toThrow(SourceChanged);
    expect(requests()).toEqual([[10,11],[11,12],[12,20],[44,45]]);
  });

  it("aborts every subscriber even when an active fetch ignores cancellation", async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const { source, read, requests } = sequential(start => start === 12 * chunk ? held : undefined);
    source.enableReadAhead();
    await read(10); await read(11);
    const subscribers = Promise.allSettled([read(12), read(13)]);
    source.abort();
    release();
    for (const response of await subscribers) expect(response).toMatchObject({ status: "rejected", reason: { name: "AbortError" } });
    await expect(read(14)).rejects.toMatchObject({ name: "AbortError" });
    expect(requests()).toEqual([[10,11],[11,12],[12,20]]);
  });
});
