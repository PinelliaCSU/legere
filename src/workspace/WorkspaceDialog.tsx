import { useLayoutEffect, useRef, type ReactElement, type ReactNode, type RefObject } from "react";

interface Props {
  label: string;
  onClose: () => void;
  search?: boolean;
  locked?: boolean;
  returnTarget?: RefObject<HTMLElement | null>;
  children: ReactNode;
}

const controls = "input:enabled,button:enabled";

// The browser may send keys to the document while a focused button is
// disabled, removed or blurred. React bubbling inside the dialog alone
// cannot shield window-level reader and bookshelf shortcuts at that point.
export function WorkspaceDialog({ label, onClose, search, locked, returnTarget, children }: Props): ReactElement {
  const ref = useRef<HTMLDivElement>(null);
  const state = useRef({ onClose, locked, search });
  useLayoutEffect(() => { state.current = { onClose, locked, search }; });

  useLayoutEffect(() => {
    const layer = ref.current;
    if (!layer) return;
    const previous = document.activeElement;
    const background = Array.from(layer.parentElement?.children ?? [])
      .filter((el): el is HTMLElement => el instanceof HTMLElement && el !== layer && !el.inert);
    const focus = () => {
      const initial = layer.querySelector<HTMLElement>("[data-initial-focus]:enabled");
      (initial ?? layer.querySelector<HTMLElement>(controls) ?? layer).focus({ preventScroll: true });
    };
    const inside = (event: Event) => event.target instanceof Node && layer.contains(event.target);
    const onFocus = (event: FocusEvent) => { if (!inside(event)) focus(); };
    const onKey = (event: KeyboardEvent) => {
      const toggle = (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k";
      if (!event.isComposing && (toggle || event.key === "Escape")) {
        event.preventDefault();
        event.stopPropagation();
        const current = state.current;
        if (!current.locked && !event.repeat && (!toggle || current.search)) current.onClose();
        return;
      }
      if (!inside(event)) {
        event.preventDefault();
        event.stopPropagation();
        focus();
        return;
      }
      if (event.key !== "Tab" || event.isComposing) return;
      const items = layer.querySelectorAll<HTMLElement>(controls);
      const first = items[0] ?? layer;
      const last = items[items.length - 1] ?? layer;
      if (event.target === layer || event.target === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    };
    for (const el of background) el.inert = true;
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("focusin", onFocus, true);
    focus();
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("focusin", onFocus, true);
      for (const el of background) el.inert = false;
      const target = returnTarget?.current ?? previous;
      if (target instanceof HTMLElement && target.isConnected) target.focus({ preventScroll: true });
    };
  }, [returnTarget]);

  return (
    <div ref={ref} className="lg-overlay" role="dialog" aria-label={label} aria-modal="true" tabIndex={-1}
      onKeyDown={event => event.stopPropagation()}
      onPointerDown={event => { if (event.target === event.currentTarget) event.preventDefault(); }}>
      {children}
    </div>
  );
}
