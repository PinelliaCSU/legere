import { useEffect, useState, type ReactElement } from "react";

import { CMD } from "../contracts/cmd";
import { EVT } from "../contracts/evt";
import type { IndexStatusDto } from "../contracts/types";
import { call, IpcError, subscribe } from "../core/ipc";

function useIndexStatus(): IndexStatusDto | null {
  const [status, setStatus] = useState<IndexStatusDto | null>(null);
  useEffect(() => {
    let live = true;
    let received = false;
    let stop: (() => void) | undefined;
    // A worker taking over an idle library might emit exactly one event.
    // Subscribe before fetching the snapshot to avoid missing that transition.
    void subscribe(EVT.INDEX_PROGRESS, progress => {
      if (!live) return;
      received = true;
      setStatus(progress);
    }).catch(() => undefined).then(dispose => {
      if (!live) { dispose?.(); return; }
      stop = dispose;
      if (received) return;
      void call(CMD.INDEX_STATUS, {}).then(snapshot => {
        if (live && !received) setStatus(snapshot);
      }).catch(() => undefined);
    });
    return () => { live = false; stop?.(); };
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
  const label = status?.workerOwner === "external" ? "其他窗口管理索引 " : status?.paused ? "索引已暂停 " : "索引 ";
  const progress = pending > 0 ? label + done + "/" + total : "";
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

export function pauseControl(owner: IndexStatusDto["workerOwner"] | undefined, manual: boolean) {
  if (owner === "external") return {
    disabled: true, label: "其他窗口管理索引", title: "请在管理索引的 Legere 窗口中暂停或恢复",
  };
  if (owner !== "local") return { disabled: true, label: "索引准备中", title: undefined };
  return { disabled: false, label: manual ? "恢复索引" : "暂停索引", title: undefined };
}

export function IndexPauseButton({ onStatus }: { onStatus: (message: string) => void }): ReactElement {
  const status = useIndexStatus();
  const [busy, setBusy] = useState(false);
  // An acknowledgment only applies to the role and snapshot that sent it.
  const [ack, setAck] = useState<{ snapshot: IndexStatusDto; paused: boolean }>();
  const manual = ack && ack.snapshot === status ? ack.paused : status?.manualPaused ?? false;
  const control = pauseControl(status?.workerOwner, manual);
  const toggle = async () => {
    if (busy || control.disabled || !status) return;
    const paused = !manual;
    setBusy(true);
    try {
      await call(CMD.INDEX_PAUSE, { paused, source: "manual" });
      setAck({ snapshot: status, paused });
    } catch (err) {
      onStatus(err instanceof IpcError && err.code === "E_BUSY" ? err.message : "无法更改索引状态，请重试");
    } finally {
      setBusy(false);
    }
  };
  return <button type="button" className="lg-btn" disabled={busy || control.disabled} title={control.title}
    onClick={() => void toggle()}>{control.label}</button>;
}
