// M14 · 文献库的「更改 / 替换 / 移除」浮层（docs/05 §3.2）。
//
// 为什么是应用内浮层：docs/16 §5「确认框用应用内浮层，不用系统原生弹窗」，
// 且 WebView2 不支持 window.prompt（AppShell 的添加库根输入框就是因此改成应用内的）。

import { useCallback, useRef, useState, type ReactElement } from "react";

import { CMD } from "../contracts/cmd";
import type { LibraryRootDto } from "../contracts/types";
import { call } from "../core/ipc";
import { WorkspaceDialog } from "./WorkspaceDialog";
import {
  normalizeRootName, rootLabel, rootNameError, rootRemoveBody, rootReplaceBody,
  PICK_FOLDER_TIMEOUT_MS, SCAN_TIMEOUT_MS, scanWarnings,
} from "./library-roots";

interface RootDialogProps {
  root: LibraryRootDto;
  onClose: () => void;
  onDone: (message: string) => void;
}

function errorMessage(error: unknown): string {
  const e = error as { code?: string; detail?: string; message?: string };
  if (e?.detail?.startsWith("timeout after ")) {
    return "等待超时。操作可能仍在进行，请刷新文献库核实结果。";
  }
  const reason = e?.detail || e?.message;
  return (e?.code ?? "E_INTERNAL") + (reason ? " — " + reason : "");
}

/// 更改：只改显示名。换文件夹走「替换」，避免一次操作同时动名字和内容。
export function RootRenameDialog({ root, onClose, onDone }: RootDialogProps): ReactElement {
  const [name, setName] = useState(root.displayName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = useCallback(async () => {
    const problem = rootNameError(name);
    if (problem !== null) {
      setError(problem);
      return;
    }
    const value = normalizeRootName(name);
    if (value === null || busy) return;
    if (value === root.displayName.trim()) {
      onClose();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await call(CMD.LIBRARY_ROOT_UPDATE, { id: root.id, displayName: value });
      onDone("已更改文献库名称");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }, [busy, name, onClose, onDone, root.displayName, root.id]);

  return (
    <WorkspaceDialog label="更改文献库" locked={busy} onClose={onClose}>
      <div className="lg-overlay-panel lg-dialog">
        <h2 className="lg-dialog-title">更改文献库</h2>
        <p className="lg-dialog-body">
          只改显示名。要换文件夹请用【替换】—— 换文件夹等于换内容，旧的文献记录必须一并清除。
        </p>
        <p className="lg-dialog-sub lg-muted">{root.path}</p>
        <label className="lg-field">
          <span className="lg-field-label">显示名</span>
          <input
            disabled={busy}
            className="lg-field-input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing && !e.repeat) void submit();
            }}
          />
        </label>
        {error !== null ? <p className="lg-dialog-error">{error}</p> : null}
        <div className="lg-dialog-actions">
          <button type="button" className="lg-btn lg-btn-primary" disabled={busy} onClick={() => void submit()}>
            保存
          </button>
          <button type="button" className="lg-btn" disabled={busy} onClick={onClose}>
            取消
          </button>
        </div>
      </div>
    </WorkspaceDialog>
  );
}

/// 替换：把库根指向新文件夹。旧文档记录由后端在同一事务里删除（R23）。
/// 新文件夹只能由系统文件管理器窗口给出；选中后只读展示，不给手输框
/// （文件管理器返回的就是绝对路径，省掉「反斜杠转义 + 打错路径」两类问题）。
export function RootReplaceDialog({ root, onClose, onDone }: RootDialogProps): ReactElement {
  const [path, setPath] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const pickFolder = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const picked = await call(CMD.LIBRARY_PICK_FOLDER, {}, { timeoutMs: PICK_FOLDER_TIMEOUT_MS });
      // 取消 = 保持原样：之前选过的路径不清空，也不改文案。
      if (picked !== null) setPath(picked);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }, [busy]);

  const submit = useCallback(async () => {
    if (path === null || busy) return;
    setBusy(true);
    setError(null);
    try {
      const replaced = await call(CMD.LIBRARY_ROOT_REPLACE, { id: root.id, path }, { timeoutMs: 60_000 });
      // 同步扫描：替换后回去刷新必须有确定的「已扫完」时刻，
      // 否则后台扫描与列表读取抢跑，界面上就是「替换了却还是空的」（原 LIBRARY_SCAN_START 的问题）。
      //
      // 库根此时已经换成新路径了：扫描再失败也不能把对话框留在「替换失败」的样子上忽悠用户，
      // 所以这里吞掉扫描错误，只把「可以点刷新重试」写进提示。
      const outcome = await call(CMD.LIBRARY_SCAN_NOW, { rootId: replaced.id }, { timeoutMs: SCAN_TIMEOUT_MS }).catch(
        () => null,
      );
      const action = replaced.path === root.path ? "文件夹未变，已保留原文献库" : "已替换文献库";
      onDone(action + (outcome === null ? "，扫描未完成，可点【刷新】重试"
        : "，已扫描 " + outcome.scanned + " 份文件" + scanWarnings(outcome)));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }, [busy, onDone, path, root.id, root.path]);

  return (
    <WorkspaceDialog label="替换文献库" locked={busy} onClose={onClose}>
      <div className="lg-overlay-panel lg-dialog">
        <h2 className="lg-dialog-title">替换文献库</h2>
        <p className="lg-dialog-body">{rootReplaceBody(rootLabel(root))}</p>
        <p className="lg-dialog-sub lg-muted">原文件夹　{root.path}</p>
        <div className="lg-field">
          <span className="lg-field-label">新文件夹</span>
          <p className="lg-dialog-sub lg-muted">{path ?? "还没有选择文件夹"}</p>
          <button type="button" className="lg-btn" disabled={busy} onClick={() => void pickFolder()}>
            选择文件夹…
          </button>
        </div>
        {error !== null ? <p className="lg-dialog-error">{error}</p> : null}
        <div className="lg-dialog-actions">
          <button type="button" className="lg-btn lg-btn-primary" disabled={busy || path === null} onClick={() => void submit()}>
            替换
          </button>
          <button type="button" className="lg-btn" disabled={busy} onClick={onClose}>
            取消
          </button>
        </div>
      </div>
    </WorkspaceDialog>
  );
}

/// 移除操作先聚焦取消，避免按回车重复触发破坏性操作。
export function RootRemoveDialog({ root, onClose, onDone }: RootDialogProps): ReactElement {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const returnTarget = useRef<HTMLElement | null>(null);

  const submit = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await call(CMD.LIBRARY_ROOT_REMOVE, { id: root.id, purge: false }, { timeoutMs: 60_000 });
      // The row that opened the dialog disappears after a successful removal.
      returnTarget.current = document.querySelector("[data-add-root]");
      onDone("已移除文献库");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }, [busy, onDone, root.id]);

  return (
    <WorkspaceDialog label="移除文献库" locked={busy} onClose={onClose} returnTarget={returnTarget}>
      <div className="lg-overlay-panel lg-dialog">
        <h2 className="lg-dialog-title">移除这个文献库？</h2>
        <p className="lg-dialog-body">{rootRemoveBody(rootLabel(root))}</p>
        <p className="lg-dialog-sub lg-muted">{root.path}</p>
        {error !== null ? <p className="lg-dialog-error">{error}</p> : null}
        <div className="lg-dialog-actions">
          <button type="button" className="lg-btn lg-btn-primary" disabled={busy} onClick={() => void submit()}>
            移除
          </button>
          <button type="button" data-initial-focus="" className="lg-btn" disabled={busy} onClick={onClose}>
            取消
          </button>
        </div>
      </div>
    </WorkspaceDialog>
  );
}
