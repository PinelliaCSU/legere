import { useEffect, useLayoutEffect, useRef } from "react";

import type { EventMap } from "../contracts/evt";
import { subscribe } from "../core/ipc";

// 监听句柄可能在组件卸载后才返回。回调只使用本次已提交渲染的状态。
export function useEvent<E extends keyof EventMap>(
  event: E,
  handler: (payload: EventMap[E]) => void,
  active = true,
): void {
  const latest = useRef(handler);
  useLayoutEffect(() => { latest.current = handler; });
  useEffect(() => {
    if (!active) return;
    let live = true;
    let stop: (() => void) | undefined;
    void subscribe(event, payload => {
      if (live) latest.current(payload);
    }).then(dispose => {
      if (live) stop = dispose;
      else dispose();
    }).catch(() => {
      if (live) console.warn("无法订阅事件", event);
    });
    return () => {
      live = false;
      stop?.();
    };
  }, [active, event]);
}
