import { beforeEach, describe, expect, it, vi } from "vitest";

const { listen } = vi.hoisted(() => ({ listen: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen }));
import { subscribe } from "./ipc";
import { EVT } from "../contracts/evt";

describe("共享 IPC 订阅", () => {
  beforeEach(() => listen.mockReset());

  it("并发订阅只安装一次，逐个解绑后不再投递，重复清理无副作用", async () => {
    const stop = vi.fn();
    listen.mockResolvedValue(stop);
    const first = vi.fn();
    const second = vi.fn();
    const [releaseA, releaseB] = await Promise.all([subscribe(EVT.APP_READY, first), subscribe(EVT.APP_READY, second)]);
    expect(listen).toHaveBeenCalledTimes(1);
    const dispatch = listen.mock.calls[0]?.[1];
    dispatch({ payload: { version: "a" } });
    releaseA();
    releaseA();
    dispatch({ payload: { version: "b" } });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(2);
    expect(stop).not.toHaveBeenCalled();
    releaseB();
    dispatch({ payload: { version: "c" } });
    expect(second).toHaveBeenCalledTimes(2);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("底层申请失败后可重试，重复注册同一回调也有独立生命周期", async () => {
    const stop = vi.fn();
    listen.mockRejectedValueOnce(new Error("closed")).mockResolvedValue(stop);
    const handler = vi.fn();
    await expect(subscribe(EVT.INDEX_PROGRESS, handler)).rejects.toThrow("closed");
    const releaseA = await subscribe(EVT.INDEX_PROGRESS, handler);
    const releaseB = await subscribe(EVT.INDEX_PROGRESS, handler);
    releaseA();
    listen.mock.calls[1]?.[1]({ payload: {} });
    expect(handler).toHaveBeenCalledTimes(1);
    releaseB();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(listen).toHaveBeenCalledTimes(2);
  });
});
