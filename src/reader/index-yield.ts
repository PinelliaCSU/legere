// 阅读让位（docs/08 §8）：连续交互 > 150ms 暂停后台索引，空闲 1.5s 恢复。
//
// The worker tracks manual and reader pauses separately. Serializing the IPC
// across sessions prevents a slow pause from arriving after the matching resume.

import { CMD } from "../contracts/cmd";
import { call } from "../core/ipc";

export interface IndexYieldOptions {
  /// 连续交互多少毫秒后暂停（防抖动：翻一页不值得停索引）。
  pauseAfterMs?: number;
  /// 空闲多少毫秒后恢复。
  resumeAfterMs?: number;
  /// 注入命令通道（单测用）。
  setPaused?: (paused: boolean) => Promise<void>;
}

export interface IndexYield {
  /// 用户在阅读器里产生了一次交互（滚动 / 滚轮 / 按键）。
  notifyInteraction(): void;
  /// 离开阅读器：清空定时器，并把索引恢复回去。
  dispose(): void;
}

const DEFAULT_PAUSE_AFTER_MS = 150;
const DEFAULT_RESUME_AFTER_MS = 1500;

let pending: Promise<void> = Promise.resolve();
let generation = 0;
let recovery: ReturnType<typeof setTimeout> | undefined;

function callIndexPause(paused: boolean, backoff = 250): Promise<void> {
  const request = ++generation;
  clearTimeout(recovery);
  recovery = undefined;
  const invoke = async (): Promise<void> => {
    const send = () => call(CMD.INDEX_PAUSE, { paused, source: "reader" });
    try {
      // One immediate release retry stays in the serialized command.
      await (paused ? send() : send().catch(send));
    } catch (error) {
      // A timeout can mean a lost reply even when the pause took effect.
      // Recover only the reader flag, including after disposal. A later
      // interaction supersedes this timer across the whole window.
      if (request === generation) {
        recovery = setTimeout(() => {
          if (request === generation) void callIndexPause(false, Math.min(backoff * 2, 30_000));
        }, backoff);
      }
      // Keep the local desired state released while its retry is pending.
      // A failed pause, on the other hand, can be requested next interaction.
      if (paused) throw error;
    }
  };
  pending = pending.then(invoke, invoke);
  return pending;
}

export function createIndexYield(options: IndexYieldOptions = {}): IndexYield {
  const pauseAfterMs = options.pauseAfterMs ?? DEFAULT_PAUSE_AFTER_MS;
  const resumeAfterMs = options.resumeAfterMs ?? DEFAULT_RESUME_AFTER_MS;
  const apply = options.setPaused ?? callIndexPause;
  let paused = false;
  let revision = 0;
  let disposed = false;
  let pauseTimer: ReturnType<typeof setTimeout> | null = null;
  let resumeTimer: ReturnType<typeof setTimeout> | null = null;

  const clearPause = (): void => {
    if (pauseTimer !== null) {
      clearTimeout(pauseTimer);
      pauseTimer = null;
    }
  };
  const clearResume = (): void => {
    if (resumeTimer !== null) {
      clearTimeout(resumeTimer);
      resumeTimer = null;
    }
  };

  const setPaused = (next: boolean): void => {
    if (paused === next) return;
    paused = next;
    const request = ++revision;
    void apply(next).catch(() => {
      if (request !== revision) return;
      paused = !next;
    });
  };

  return {
    notifyInteraction(): void {
      if (disposed) return;
      if (!paused && pauseTimer === null) {
        pauseTimer = setTimeout(() => {
          pauseTimer = null;
          if (!disposed) setPaused(true);
        }, pauseAfterMs);
      }
      clearResume();
      resumeTimer = setTimeout(() => {
        resumeTimer = null;
        if (!disposed) setPaused(false);
      }, resumeAfterMs);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      clearPause();
      clearResume();
      // 离开阅读器必须恢复：别把索引永久留在暂停状态。
      if (paused) setPaused(false);
    },
  };
}
