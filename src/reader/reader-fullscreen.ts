import { useCallback, useLayoutEffect, useRef, useState } from "react";

export interface ReaderFullscreen {
  active: boolean;
  toggle: () => Promise<boolean | undefined>;
}

// Both panes share a native window. Queue the restore behind any pending
// fullscreen request so an old session cannot go fullscreen after it closes.
let windowRequests = Promise.resolve();

function setWindowFullscreen(active: boolean): Promise<void> {
  const request = windowRequests.then(async () => {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().setFullscreen(active);
  });
  windowRequests = request.catch(() => undefined);
  return request;
}

export function useReaderFullscreen(enabled: boolean): ReaderFullscreen {
  const [active, setActive] = useState(false);
  const session = useRef<{ active: boolean; pending: boolean; touched: boolean } | null>(null);

  useLayoutEffect(() => {
    if (!enabled) return;
    const current = { active: false, pending: false, touched: false };
    session.current = current;
    setActive(false);
    return () => {
      session.current = null;
      if (current.touched) void setWindowFullscreen(false).catch(() => undefined);
    };
  }, [enabled]);

  const toggle = useCallback(async () => {
    const current = session.current;
    if (!current || current.pending) return;
    const next = !current.active;
    current.pending = true;
    current.touched = true;
    try {
      await setWindowFullscreen(next);
      if (session.current !== current) return;
      current.active = next;
      setActive(next);
      return next;
    } catch (error) {
      if (session.current === current) throw error;
    } finally {
      current.pending = false;
    }
  }, []);

  return { active, toggle };
}
