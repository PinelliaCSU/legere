import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createIndexYield } from "./index-yield";

const { call } = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("../core/ipc", () => ({ call }));

describe("阅读让位（P2-2）", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("连续交互超过 150ms 才暂停，空闲 1.5s 后恢复", async () => {
    const calls: boolean[] = [];
    const yieldTo = createIndexYield({
      setPaused: async (paused) => {
        calls.push(paused);
      },
    });
    yieldTo.notifyInteraction();
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toEqual([]); // 还没到 150ms：不打断索引
    await vi.advanceTimersByTimeAsync(60);
    expect(calls).toEqual([true]);
    await vi.advanceTimersByTimeAsync(1500);
    expect(calls).toEqual([true, false]);
    yieldTo.dispose();
  });

  it("持续交互不会反复暂停/恢复（只在 150ms 后停一次）", async () => {
    const calls: boolean[] = [];
    const yieldTo = createIndexYield({
      setPaused: async (paused) => {
        calls.push(paused);
      },
    });
    for (let i = 0; i < 10; i += 1) {
      yieldTo.notifyInteraction();
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(calls).toEqual([true]);
    yieldTo.dispose();
  });

  it("dispose 时若仍处于暂停，必须恢复索引", async () => {
    const calls: boolean[] = [];
    const yieldTo = createIndexYield({
      setPaused: async (paused) => {
        calls.push(paused);
      },
    });
    yieldTo.notifyInteraction();
    await vi.advanceTimersByTimeAsync(200);
    expect(calls).toEqual([true]);
    yieldTo.dispose();
    expect(calls).toEqual([true, false]);
  });

  it("命令失败时回滚标记，不影响后续交互", async () => {
    let fail = true;
    const calls: boolean[] = [];
    const yieldTo = createIndexYield({
      setPaused: async (paused) => {
        calls.push(paused);
        if (fail) throw new Error("db down");
      },
    });
    yieldTo.notifyInteraction();
    await vi.advanceTimersByTimeAsync(200);
    fail = false;
    yieldTo.notifyInteraction();
    await vi.advanceTimersByTimeAsync(200);
    expect(calls.filter((c) => c === true)).toHaveLength(2);
    yieldTo.dispose();
  });

  it("离开后连续恢复失败，只保留一个退避重试，成功后停止", async () => {
    call.mockReset().mockResolvedValueOnce(undefined);
    for (let i = 0; i < 4; ++i) call.mockRejectedValueOnce(new Error("lost reply"));
    call.mockResolvedValue(undefined);
    const reader = createIndexYield();
    reader.notifyInteraction();
    await vi.advanceTimersByTimeAsync(150);
    reader.dispose();
    await vi.advanceTimersByTimeAsync(249);
    expect(call).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(call).toHaveBeenCalledTimes(5);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(call.mock.calls).toEqual([true, false, false, false, false, false].map(paused =>
      ["index_pause", { paused, source: "reader" }]));
  });

  it("新书开始交互时撤销旧书的延迟恢复", async () => {
    const lost = new Error("busy");
    call.mockReset().mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(lost).mockRejectedValueOnce(lost).mockResolvedValue(undefined);
    const old = createIndexYield();
    old.notifyInteraction();
    await vi.advanceTimersByTimeAsync(150);
    old.dispose();
    await vi.advanceTimersByTimeAsync(1);
    const next = createIndexYield();
    next.notifyInteraction();
    await vi.advanceTimersByTimeAsync(1000);
    expect(call.mock.calls.map(args => args[1].paused)).toEqual([true, false, false, true]);
    next.dispose();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(call.mock.calls.map(args => args[1].paused)).toEqual([true, false, false, true, false]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("暂停回复丢失后即使立即退出也会释放阅读标记", async () => {
    call.mockReset().mockRejectedValueOnce(new Error("timeout")).mockResolvedValue(undefined);
    const reader = createIndexYield();
    reader.notifyInteraction();
    await vi.advanceTimersByTimeAsync(150);
    reader.dispose();
    await vi.advanceTimersByTimeAsync(250);
    expect(call.mock.calls).toEqual([true, false].map(paused =>
      ["index_pause", { paused, source: "reader" }]));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("跨书串行发送阅读暂停，旧书恢复重试不能越过新书暂停", async () => {
    vi.useRealTimers();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    call.mockReset()
      .mockReturnValueOnce(gate)
      .mockRejectedValueOnce(new Error("temporary IPC error"))
      .mockResolvedValue(undefined);
    const options = { pauseAfterMs: 0, resumeAfterMs: 10000 };
    const first = createIndexYield(options);
    const second = createIndexYield(options);
    try {
      first.notifyInteraction();
      await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(1));
      first.dispose();
      second.notifyInteraction();
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(call).toHaveBeenCalledTimes(1);
      release();
      await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(4));
      second.dispose();
      second.dispose();
      await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(5));
      expect(call.mock.calls).toEqual([true, false, false, true, false].map((paused) => [
        "index_pause",
        { paused, source: "reader" },
      ]));
    } finally {
      release();
      first.dispose();
      second.dispose();
    }
  });
});
