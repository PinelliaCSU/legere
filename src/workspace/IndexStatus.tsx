import { useEffect, useRef, useState, type ReactElement } from "react";

import { CMD } from "../contracts/cmd";
import { EVT } from "../contracts/evt";
import type { IndexStatusDto } from "../contracts/types";
import { call } from "../core/ipc";
import { useEvent } from "./use-event";

function useIndexStatus(): IndexStatusDto | null {
  const [status, setStatus] = useState<IndexStatusDto | null>(null);
  const revision = useRef(0);
  useEvent(EVT.INDEX_PROGRESS, progress => {
    revision.current++;
    setStatus(progress);
  });
  useEffect(() => {
    const current = ++revision.current;
    void call(CMD.INDEX_STATUS, {}).then(snapshot => {
      if (revision.current === current) setStatus(snapshot);
    }).catch(() => undefined);
    return () => { revision.current++; };
  }, []);
  return status;
}

export type StatusMessage = string | { error: string };

export function statusText(message: StatusMessage, busy: string, progress: string): string {
  if (busy) return busy;
  if (typeof message === "string") return progress || message;
  return progress ? message.error + " · " + progress : message.error;
}

// 进度只刷新状态栏，持续索引或暂停期间仍保留前台操作的错误原因。
export function IndexStatus({ message, busy }: { message: StatusMessage; busy: string }): ReactElement {
  const status = useIndexStatus();
  const pending = status ? status.running + status.queued : 0;
  const total = status ? Math.max(pending, status.documentsIndexed + status.documentsFailed
    + status.documentsNoText + status.documentsPending) : 0;
  const done = total - pending;
  const progress = pending > 0 ? (status?.paused ? "索引已暂停 " : "索引 ") + done + "/" + total : "";
  const text = statusText(message, busy, progress);
  return (
    <>
      {pending > 0 && total > 0 && (
        <span className="lg-progress" title="索引进度">
          <span style={{ width: Math.round((done / total) * 100) + "%" }} />
        </span>
      )}
      <span className="lg-status" title={text}
        style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>{text}</span>
    </>
  );
}

export function IndexPauseButton({ onStatus }: { onStatus: (message: string) => void }): ReactElement {
  const status = useIndexStatus();
  const [busy, setBusy] = useState(false);
  const [manual, setManual] = useState<boolean | null>(null);
  useEffect(() => { if (status) setManual(status.manualPaused); }, [status]);
  const toggle = async () => {
    const paused = !manual;
    setBusy(true);
    try {
      await call(CMD.INDEX_PAUSE, { paused, source: "manual" });
      setManual(paused);
    } catch {
      onStatus("无法更改索引状态，请重试");
    } finally {
      setBusy(false);
    }
  };
  return <button type="button" className="lg-btn" disabled={busy || !status}
    onClick={() => void toggle()}>{manual ? "恢复索引" : "暂停索引"}</button>;
}
