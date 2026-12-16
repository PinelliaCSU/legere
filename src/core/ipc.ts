// IPC 客户端（docs/05-api-contracts.md §5）。
// 职责：把 Tauri 的原始错误归一化为 ApiError、加超时、去重事件订阅。
// 禁止任何模块绕过本文件直接 import invoke。

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { CommandMap, CmdName } from "../contracts/cmd";
import type { EventMap } from "../contracts/evt";
import { API_ERROR_TEXT, isApiError, type ApiError, type ApiErrorCode } from "../contracts/errors";

const DEFAULT_TIMEOUT_MS = 15_000;

export class IpcError extends Error implements ApiError {
  readonly code: ApiErrorCode;
  readonly detail?: string;
  readonly retriable: boolean;

  constructor(error: ApiError) {
    super(error.message);
    this.name = "IpcError";
    this.code = error.code;
    this.retriable = error.retriable;
    if (error.detail !== undefined) this.detail = error.detail;
  }
}

// Tauri 会以 JSON 字符串或普通对象抛出错误；两种都要能识别，否则会丢 code。
export function normalizeError(raw: unknown): ApiError {
  if (isApiError(raw)) return raw;
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isApiError(parsed)) return parsed;
    } catch {
      // 非 JSON：落到兜底分支，不吞掉原文。
    }
    return { code: "E_INTERNAL", message: API_ERROR_TEXT.E_INTERNAL, detail: raw, retriable: true };
  }
  if (typeof raw === "object" && raw !== null) {
    const rec = raw as Record<string, unknown>;
    if (typeof rec["code"] === "string") {
      const code = rec["code"];
      if (isApiError({ code, message: "x" })) {
        return {
          code: code as ApiErrorCode,
          message: typeof rec["message"] === "string" ? rec["message"] : API_ERROR_TEXT[code as ApiErrorCode],
          ...(typeof rec["detail"] === "string" ? { detail: rec["detail"] } : {}),
          retriable: rec["retriable"] === true,
        };
      }
    }
    return { code: "E_INTERNAL", message: API_ERROR_TEXT.E_INTERNAL, detail: String(rec["message"] ?? ""), retriable: true };
  }
  return { code: "E_INTERNAL", message: API_ERROR_TEXT.E_INTERNAL, detail: String(raw), retriable: true };
}

export async function call<K extends CmdName>(
  name: K,
  args: CommandMap[K]["args"],
  opts?: { timeoutMs?: number },
): Promise<CommandMap[K]["result"]> {
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject({
        code: "E_INTERNAL",
        message: API_ERROR_TEXT.E_INTERNAL,
        detail: `timeout after ${timeoutMs}ms: ${name}`,
        retriable: true,
      } satisfies ApiError);
    }, timeoutMs);
  });

  try {
    return (await Promise.race([
      invoke<CommandMap[K]["result"]>(name, args as Record<string, unknown>),
      timeout,
    ])) as CommandMap[K]["result"];
  } catch (raw) {
    throw new IpcError(normalizeError(raw));
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

type EventListener = (payload: unknown) => void;
const subscriptions = new Map<string, { handlers: Set<EventListener>; ready: Promise<UnlistenFn> }>();

// 重复订阅同一事件必须复用同一个底层 listen（05 §4 第 3 条）。
export async function subscribe<E extends keyof EventMap>(
  event: E,
  handler: (payload: EventMap[E]) => void,
): Promise<() => void> {
  const key = String(event);
  let entry = subscriptions.get(key);
  if (!entry) {
    const handlers = new Set<EventListener>();
    const ready = listen<EventMap[E]>(key, (evt) => {
      for (const notify of handlers) notify(evt.payload);
    });
    entry = { handlers, ready };
    // 等待 listen 返回前就登记，StrictMode 重挂和同时发起的订阅共用一个请求。
    subscriptions.set(key, entry);
  }
  const notify: EventListener = (payload) => handler(payload as EventMap[E]);
  entry.handlers.add(notify);
  let unlisten: UnlistenFn;
  try {
    unlisten = await entry.ready;
  } catch (error) {
    if (subscriptions.get(key) === entry) subscriptions.delete(key);
    entry.handlers.clear();
    throw error;
  }
  return () => {
    if (entry.handlers.delete(notify) && entry.handlers.size === 0) {
      subscriptions.delete(key);
      unlisten();
    }
  };
}
