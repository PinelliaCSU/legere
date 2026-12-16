import { describe, expect, it, vi } from "vitest";
import { CONTIGUOUS_LANES, MAX_FULL_FALLBACK_BYTES, MAX_PARALLEL_RANGES, RangeSource, INITIAL_RANGE, RANGE_CHUNK, RANGE_LIMIT, SourceChanged } from "./range-source";

function part(start: number, end: number, size: number, etag = '"one"', bytes = end - start) {
  return new Response(new Uint8Array(bytes).fill(start % 255), { status: 206,
    headers: { "Content-Range": `bytes ${start}-${end - 1}/${size}`, "Content-Length": String(end - start), etag } });
}

function fullResponse(size: number) {
  const full = new Response(null, { status: 200, headers: { ETag: '"one"', "content-length": String(size) } });
  full.arrayBuffer = async () => new ArrayBuffer(size);
  return full;
}

function rangeOf(init?: RequestInit) {
  return new Headers(init?.headers).get("range");
}

// The 5000×7000 uncompressed scan. PDF.js first probes the prefix and
// trailer, then requests the continuous stream between them in one call.
const rawSize = 35_000_682;
const rawEnd = Math.floor(rawSize / RANGE_CHUNK) * RANGE_CHUNK;
const nextStart = INITIAL_RANGE + RANGE_LIMIT;
type Segment = { start: number; end: number; attempt: number; signal: AbortSignal };

function gate() {
  let release!: () => void;
  const untilReleased = new Promise<void>(resolve => { release = resolve; });
  return { untilReleased, release };
}

function scan(
  consume?: (span: Segment) => Promise<number | void>,
  version: (span: Segment) => string = () => '"one"',
) {
  const calls: Segment[] = [];
  const meter = { bytes: 0, peak: 0, active: 0, concurrent: 0, full: 0 };
  const request: typeof fetch = async (_, init) => {
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(rangeOf(init) ?? "") ?? [];
    if (!a || !b) { meter.full++; throw new Error("Unexpected full request"); }
    const start = Number(a), end = Number(b) + 1;
    const segment = { start, end, attempt: 1 + calls.filter(c => c.start === start).length, signal: init!.signal! };
    calls.push(segment);
    const response = new Response(null, { status: 206, headers: {
      etag: version(segment), "Content-Range": `bytes ${a}-${b}/${rawSize}`, "Content-Length": String(end - start),
    } });
    response.arrayBuffer = async () => {
      meter.bytes += end - start;
      meter.active++;
      meter.peak = Math.max(meter.peak, meter.bytes);
      meter.concurrent = Math.max(meter.concurrent, meter.active);
      try {
        const length = await consume?.(segment) ?? end - start;
        return new Uint8Array(length).fill(start % 251).buffer;
      } finally {
        meter.bytes -= end - start;
        meter.active--;
      }
    };
    return response;
  };
  return { source: new RangeSource("pdf", rawSize, request), calls, meter };
}

const nextTurn = () => new Promise<void>(resolve => setTimeout(resolve, 0));

describe("large contiguous image stream", () => {
  it("rolls past one held body without exceeding 8 MiB or yielding the FIFO to a competing read", async () => {
    const first = gate(), lane = gate();
    const { source, calls, meter } = scan(async ({ start }) => {
      if (start === INITIAL_RANGE) await first.untilReleased;
      if (start === nextStart) await lane.untilReleased;
    });
    await source.readInitial();
    await source.readAfterOpen(rawEnd, rawSize);
    const image = source.readAfterOpen(INITIAL_RANGE, rawEnd);
    const competing = source.readAfterOpen(3, 4);
    await nextTurn();
    const before = calls.map(s => [s.start, s.end]);
    first.release();
    await nextTurn();
    const overlap = calls.slice(3);
    lane.release();
    const [bytes, other] = await Promise.all([image, competing]);
    expect(before).toEqual([[0, INITIAL_RANGE], [rawEnd, rawSize], [INITIAL_RANGE, nextStart]]);
    const lanes = RANGE_LIMIT / (overlap[0]!.end - nextStart);
    expect([2, 4]).toContain(lanes);
    expect(lanes).toBe(CONTIGUOUS_LANES);
    expect(meter.concurrent).toBe(lanes);
    expect(meter.peak).toBe(RANGE_LIMIT);
    expect(meter.bytes).toBe(0);
    expect(meter.full).toBe(0);
    // No wave barrier. The free lane can complete the tail before its sibling.
    expect(overlap.at(-1)?.end).toBe(rawEnd);
    expect(calls.at(-1)?.start).toBe(3);
    expect(other[0]).toBe(3);
    expect(bytes.byteLength).toBe(rawEnd - INITIAL_RANGE);
    expect(bytes.buffer.byteLength).toBe(bytes.byteLength);
    let cursor = INITIAL_RANGE;
    for (const { start, end } of calls.slice(2, -1)) {
      expect(start).toBe(cursor);
      expect(end - start).toBe(start === INITIAL_RANGE ? RANGE_LIMIT : Math.min(RANGE_LIMIT / lanes, rawEnd - start));
      expect(bytes[start - INITIAL_RANGE]).toBe(start % 251);
      expect(bytes[end - INITIAL_RANGE - 1]).toBe(start % 251);
      cursor = end;
    }
    expect(cursor).toBe(rawEnd);
    const transferred = structuredClone(bytes.buffer, { transfer: [bytes.buffer] });
    expect(transferred.byteLength).toBe(rawEnd - INITIAL_RANGE);
    expect(bytes.byteLength).toBe(0);
  });

  it("retries only the short final piece, with the identical end-exclusive interval", async () => {
    const { source, calls, meter } = scan(async ({ start, end, attempt }) => {
      if (end === rawEnd && attempt === 1) return end - start - 1;
    });
    await source.readInitial();
    const bytes = await source.readAfterOpen(INITIAL_RANGE, rawEnd);
    const last = INITIAL_RANGE + 4 * RANGE_LIMIT;
    expect(calls.filter(s => s.end === rawEnd).map(s => s.start)).toEqual([last, last]);
    expect(calls.filter(s => s.attempt > 1)).toHaveLength(1);
    expect(bytes.at(-1)).toBe(last % 251);
    expect(meter.peak).toBeLessThanOrEqual(RANGE_LIMIT);
    expect(meter.full).toBe(0);
  });

  it("shares a single retry across every lane, including the short tail", async () => {
    const { source, calls, meter } = scan(async ({ start, end, attempt }) => {
      if (attempt === 1 && (start === nextStart || end === rawEnd)) return end - start - 1;
    });
    await source.readInitial();
    await expect(source.readAfterOpen(INITIAL_RANGE, rawEnd)).rejects.toThrow("不完整");
    expect(calls.filter(s => s.attempt > 1).map(s => s.start)).toEqual([nextStart]);
    expect(meter.full).toBe(0);
  });

  it("cancels siblings on an ETag change and holds the reservation until their bodies settle", async () => {
    const held = gate();
    const { source, calls, meter } = scan(async ({ start }) => {
      if (start >= nextStart) await held.untilReleased;
    }, ({ start }) => start > nextStart ? '"replacement"' : '"one"');
    await source.readInitial();
    const result = source.readAfterOpen(INITIAL_RANGE, rawEnd).catch(error => error);
    const competing = source.readAfterOpen(3, 4);
    await nextTurn();
    const canceled = calls.find(s => s.start === nextStart)?.signal.aborted;
    const reachedQueue = calls.some(s => s.start === 3);
    held.release();
    expect(await result).toBeInstanceOf(SourceChanged);
    expect((await competing)[0]).toBe(3);
    expect(canceled).toBe(true);
    expect(reachedQueue).toBe(false);
    expect(calls.every(s => s.attempt === 1)).toBe(true);
    expect(meter.full).toBe(0);
  });

  it("aborts all active bodies and the waiting PDF.js request without any further fetch", async () => {
    const { source, calls, meter } = scan(async ({ start, signal }) => {
      if (start >= nextStart) await new Promise<void>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    await source.readInitial();
    const result = Promise.allSettled([source.readAfterOpen(INITIAL_RANGE, rawEnd), source.readAfterOpen(3, 4)]);
    await nextTurn();
    const active = meter.active, count = calls.length;
    source.abort();
    expect((await result).every(r => r.status === "rejected" && r.reason.name === "AbortError")).toBe(true);
    expect([2, 4]).toContain(active);
    expect(active).toBe(CONTIGUOUS_LANES);
    expect(calls).toHaveLength(count);
    expect(meter.bytes).toBe(0);
    expect(meter.full).toBe(0);
  });
});

describe("versioned PDF transport", () => {
  it("splits exactly at the protocol cap, preserving the end-exclusive contract", async () => {
    const size = RANGE_LIMIT * 2 + 27;
    const request = vi.fn(async (_: RequestInfo | URL, init?: RequestInit) => {
      const span = new Headers(init?.headers).get("range")!;
      const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(span)!;
      expect(Number(b) - Number(a) + 1).toBeLessThanOrEqual(RANGE_LIMIT);
      return part(Number(a), Number(b) + 1, size);
    });
    const source = new RangeSource("pdf", size, request);
    const bytes = await source.read(26, size);
    expect(request).toHaveBeenCalledTimes(3);
    expect(bytes.length).toBe(2 * RANGE_LIMIT + 1);
    for (const offset of [0, RANGE_LIMIT, RANGE_LIMIT * 2]) expect(bytes[offset]).toBe((26 + offset) % 255);
    for (const [a,b] of [[-1,4],[1,1],[0,size+1],[1.5,3]] as const) await expect(source.read(a,b)).rejects.toThrow(RangeError);
    expect(request).toHaveBeenCalledTimes(3);
  });
  it("rejects 200, wrong origin, total, short payloads and weak versions", async () => {
    for (const response of [new Response("xxxx"), part(1,5,10), part(0,4,9), part(0,4,10,'"one"',3), part(0,4,10,'W/"old"')]) {
      const source = new RangeSource("pdf", 10, async () => response);
      await expect(source.read(0,4)).rejects.toThrow();
    }
  });
  it("fails closed on a changed file without delivering mixed bytes", async () => {
    const request = vi.fn().mockResolvedValueOnce(part(0,4,10)).mockResolvedValueOnce(part(4,10,10,'"two"'));
    const source = new RangeSource("pdf", 10, request);
    await source.read(0,4);
    await expect(source.readAfterOpen(4,10)).rejects.toThrow(SourceChanged);
    expect(request).toHaveBeenCalledTimes(2);
  });
  it("only one same-version full response is allowed for a broken post-open range", async () => {
    const request = vi.fn().mockResolvedValueOnce(part(0,4,10)).mockResolvedValueOnce(part(4,7,10,'"one"',1))
      .mockResolvedValueOnce(new Response("0123456789", { headers: { ETag:'"one"', "content-length":"10" } }));
    const source = new RangeSource("pdf", 10, request);
    await source.read(0,4);
    expect(new TextDecoder().decode(await source.readAfterOpen(4,7))).toBe("456");
    expect(new TextDecoder().decode(await source.readAfterOpen(7,10))).toBe("789");
    await expect(source.readAfterOpen(8,11)).rejects.toThrow(RangeError);
    await expect(source.readAfterOpen(-3,1)).rejects.toThrow(RangeError);
    expect(request).toHaveBeenCalledTimes(3);
    source.abort();
    await expect(source.read(0,4)).rejects.toMatchObject({ name: "AbortError" });
  });
  it("holds the byte budget through body consumption and serves large spans in FIFO order", async () => {
    const size = RANGE_LIMIT + 2;
    let finish!: (data: ArrayBuffer) => void;
    const first = part(0,1,size);
    first.arrayBuffer = () => new Promise<ArrayBuffer>(resolve => { finish = resolve; });
    const request = vi.fn().mockResolvedValueOnce(first)
      .mockImplementationOnce(async () => part(1,size-1,size))
      .mockImplementationOnce(async () => part(size-1,size,size));
    const source = new RangeSource("pdf", size, request);
    const a = source.read(0,1), b = source.read(1,size-1), c = source.read(size-1,size);
    await Promise.resolve();
    expect(request).toHaveBeenCalledTimes(1);
    finish(new ArrayBuffer(1));
    const replies = await Promise.all([a,b,c]);
    expect(replies.map(r => r.length)).toEqual([1, RANGE_LIMIT, 1]);
    expect(request).toHaveBeenCalledTimes(3);
  });
  it("closes the whole queue on switch and limits many tiny requests", async () => {
    const request = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_,reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    }));
    const source = new RangeSource("pdf", 100, request);
    const pending = Promise.allSettled(Array.from({length: 80}, (_,i) => source.read(i,i+1)));
    expect(request).toHaveBeenCalledTimes(MAX_PARALLEL_RANGES);
    source.abort();
    expect((await pending).every(r => r.status === "rejected" && r.reason.name === "AbortError")).toBe(true);
    expect(request).toHaveBeenCalledTimes(MAX_PARALLEL_RANGES);
  });
  it("aborts in-flight work and never starts the next segment", async () => {
    const request = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_,reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    }));
    const source = new RangeSource("pdf", RANGE_LIMIT + 10, request);
    const task = source.read(0, RANGE_LIMIT + 10);
    source.abort();
    await expect(task).rejects.toMatchObject({ name: "AbortError" });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("keeps the initial range strict at 32 MiB, and retries once just above the threshold", async () => {
    expect(MAX_FULL_FALLBACK_BYTES).toBe(32 * 1024 * 1024);
    const size = MAX_FULL_FALLBACK_BYTES + 1;
    const small = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(new RangeSource("pdf", size - 1, small).readInitial()).rejects.toThrow();
    expect(small).toHaveBeenCalledTimes(1);
    const request = vi.fn().mockResolvedValueOnce(part(0, INITIAL_RANGE, size, '"one"', 1))
      .mockResolvedValueOnce(part(0, INITIAL_RANGE, size));
    expect(await new RangeSource("pdf", size, request).readInitial()).toHaveLength(INITIAL_RANGE);
    expect(request.mock.calls.map(call => rangeOf(call[1]))).toEqual(["bytes=0-262143", "bytes=0-262143"]);
  });

  it("pins a strong version even when the initial body is short and never retries a 409", async () => {
    const size = MAX_FULL_FALLBACK_BYTES + 1;
    const changed = vi.fn().mockResolvedValueOnce(part(0, INITIAL_RANGE, size, '"one"', 2))
      .mockResolvedValueOnce(part(0, INITIAL_RANGE, size, '"two"'));
    await expect(new RangeSource("pdf", size, changed).readInitial()).rejects.toThrow(SourceChanged);
    expect(changed).toHaveBeenCalledTimes(2);
    const conflict = vi.fn().mockResolvedValueOnce(new Response(null, { status: 409 }));
    await expect(new RangeSource("pdf", size, conflict).readInitial()).rejects.toThrow(SourceChanged);
    expect(conflict).toHaveBeenCalledTimes(1);
  });

  it("retries only the failed segment of a large PDF with no full request", async () => {
    const size = MAX_FULL_FALLBACK_BYTES + 1;
    const request = vi.fn().mockResolvedValueOnce(part(0, 1, size))
      .mockImplementationOnce(async () => part(1, 1 + RANGE_LIMIT, size))
      .mockResolvedValueOnce(part(1 + RANGE_LIMIT, 4 + RANGE_LIMIT, size, '"one"', 2))
      .mockResolvedValueOnce(part(1 + RANGE_LIMIT, 4 + RANGE_LIMIT, size));
    const source = new RangeSource("pdf", size, request);
    await source.read(0, 1);
    const result = await source.readAfterOpen(1, 4 + RANGE_LIMIT);
    expect(result).toHaveLength(RANGE_LIMIT + 3);
    expect(result[0]).toBe(1);
    expect(result[RANGE_LIMIT]).toBe((1 + RANGE_LIMIT) % 255);
    expect(request.mock.calls.map(call => rangeOf(call[1]))).toEqual([
      "bytes=0-0", "bytes=1-8388608", "bytes=8388609-8388611", "bytes=8388609-8388611",
    ]);
  });

  it("does not allocate the whole destination on an initial fault, or issue a third attempt", async () => {
    const size = Number.MAX_SAFE_INTEGER;
    const request = vi.fn().mockResolvedValueOnce(part(0, 1, size))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockRejectedValueOnce(new TypeError("offline"));
    const source = new RangeSource("pdf", size, request);
    await source.read(0, 1);
    await expect(source.readAfterOpen(1, size)).rejects.toThrow("offline");
    expect(request.mock.calls.map(call => rangeOf(call[1]))).toEqual(["bytes=0-0", "bytes=1-8388608", "bytes=1-8388608"]);
  });

  it("refuses a changed ETag on retry and does not retry a canceled large read", async () => {
    const size = MAX_FULL_FALLBACK_BYTES + 1;
    const request = vi.fn().mockResolvedValueOnce(part(0, 1, size))
      .mockRejectedValueOnce(new TypeError("temporary"))
      .mockResolvedValueOnce(part(1, 2, size, '"two"'));
    const source = new RangeSource("pdf", size, request);
    await source.read(0, 1);
    await expect(source.readAfterOpen(1, 2)).rejects.toThrow(SourceChanged);
    expect(request).toHaveBeenCalledTimes(3);

    const canceled = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    }));
    const opening = new RangeSource("pdf", size, canceled);
    const pending = opening.readInitial();
    opening.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(canceled).toHaveBeenCalledTimes(1);
  });

  it("recovers once at exactly 32 MiB, waiting for competing bodies before issuing the full request", async () => {
    const size = MAX_FULL_FALLBACK_BYTES;
    const held = part(1, 2, size);
    let finish!: (data: ArrayBuffer) => void;
    held.arrayBuffer = () => new Promise<ArrayBuffer>(resolve => { finish = resolve; });
    const request = vi.fn().mockResolvedValueOnce(part(0, 1, size)).mockResolvedValueOnce(held)
      .mockResolvedValueOnce(part(2, 3, size, '"one"', 0)).mockResolvedValueOnce(part(3, 4, size, '"one"', 0))
      .mockResolvedValueOnce(fullResponse(size));
    const source = new RangeSource("pdf", size, request);
    await source.read(0, 1);
    const reads = [source.readAfterOpen(1, 2), source.readAfterOpen(2, 3), source.readAfterOpen(3, 4)];
    await new Promise(resolve => setTimeout(resolve, 0));
    const beforeRelease = request.mock.calls.length;
    finish(new ArrayBuffer(1));
    const results = await Promise.all(reads);
    expect(beforeRelease).toBe(4);
    expect(results.map(bytes => bytes.length)).toEqual([1, 1, 1]);
    expect(request.mock.calls.map(call => rangeOf(call[1]))).toEqual(["bytes=0-0", "bytes=1-1", "bytes=2-2", "bytes=3-3", null]);
  });

  it("applies the byte and concurrency limits to transferable copies of a recovered buffer", async () => {
    const size = RANGE_LIMIT + 1;
    const request = vi.fn().mockResolvedValueOnce(part(0, 1, size)).mockRejectedValueOnce(new TypeError("temporary"))
      .mockResolvedValueOnce(fullResponse(size));
    const source = new RangeSource("pdf", size, request);
    await source.read(0, 1);
    await source.readAfterOpen(1, 2);
    const copies = vi.spyOn(Uint8Array.prototype, "slice");
    try {
      for (const [count, length, allowed] of [[24, 1, MAX_PARALLEL_RANGES], [6, RANGE_LIMIT / 4, 4]] as const) {
        copies.mockClear();
        const pending = Array.from({ length: count }, () => source.readAfterOpen(1, 1 + length));
        await Promise.resolve();
        const firstBatch = copies.mock.calls.length;
        const answers = await Promise.all(pending);
        expect(firstBatch).toBe(allowed);
        expect(answers.every(bytes => bytes.length === length)).toBe(true);
        expect(new Set(answers.map(bytes => bytes.buffer)).size).toBe(count);
      }
    } finally {
      copies.mockRestore();
      source.abort();
    }
    expect(request).toHaveBeenCalledTimes(3);
  });
});
