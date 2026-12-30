import { useEffect, useId, useRef, useState } from "react";
import { CMD } from "../contracts/cmd";
import type { ReadingHistoryItem } from "../contracts/types";
import { call } from "../core/ipc";
import { displayTitle } from "../workspace/title-clean";

export function ReadingHistory({ currentId, onOpen }: { currentId: number; onOpen: (id: number) => void }) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const [books, setBooks] = useState<ReadingHistoryItem[]>([]);
  const [status, setStatus] = useState("");
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    let active = true;
    void call(CMD.DOCUMENT_READING_HISTORY, { currentId }).then(items => {
      if (!active) return;
      setBooks(items);
      setStatus(items.length ? "" : "还没有读过其他书");
    }).catch(() => {
      if (active) setStatus("读取历史失败，请重新打开");
    });
    const closeOutside = (event: Event) => {
      if (event.target instanceof Node && !container.current?.contains(event.target)) setOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      event.preventDefault();
      setOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("focusin", closeOutside);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      active = false;
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("focusin", closeOutside);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [open, currentId]);

  return (
    <div className="lg-reading-history" ref={container}>
      <button type="button" className="lg-reader-corner" title="阅读历史" aria-label="阅读历史"
        aria-expanded={open} aria-controls={open ? panelId : undefined} ref={trigger}
        onClick={() => {
          setBooks([]);
          setStatus("正在读取…");
          setOpen(!open);
        }}>
        <svg aria-hidden="true" width="12" height="12" viewBox="0 0 16 16" fill="none"
          stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="8" cy="8" r="6.5" /><path d="M8 4v4l2.5 1.5" />
        </svg>历史
      </button>
      {open && (
        <div className="lg-history-panel" id={panelId}>
          {status ? <p role="status">{status}</p> : (
            <ul aria-label="最近阅读的书籍">
              {books.map(book => {
                const title = displayTitle(book.fileName);
                return (
                  <li key={book.id}>
                    <button type="button" title={title} onClick={() => onOpen(book.id)}>{title}</button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
