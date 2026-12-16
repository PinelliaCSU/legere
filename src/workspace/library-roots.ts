// M14 · 文献库管理的纯逻辑（docs/05 §3.2）。
//
// 只放能在 node 环境单测的东西：输入归一化、校验、确认文案。
// 交互与 IO 在 LibraryDialogs.tsx / AppShell.tsx。

import type { DocumentDto, LibraryRootDto, ScanOutcomeDto } from "../contracts/types";

export const PICK_FOLDER_TIMEOUT_MS = 300_000;
export const SCAN_TIMEOUT_MS = 120_000;

export function scanWarnings(scan: ScanOutcomeDto): string {
  return (scan.incompleteRoots ? "，" + scan.incompleteRoots + " 个文献库未能完整读取，已保留原记录" : "")
    + (scan.settling ? "，" + scan.settling + " 个文件尚在写入，稍后自动重试" : "");
}

/// 表单里的显示名 -> 提交值：trim 后为空视为「没填」，由调用方拦下（不允许清空名称）。
export function normalizeRootName(raw: string): string | null {
  const trimmed = raw.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/// 校验显示名：返回 null 表示通过，否则返回给用户看的错误。
export function rootNameError(raw: string): string | null {
  const name = normalizeRootName(raw);
  if (name === null) return "文献库名称不能为空";
  if (name.length > 120) return "文献库名称过长（最多 120 字）";
  return null;
}

/// 表单里的路径 -> 提交值：只做 trim；绝对化/规范化由后端 ensure_root_dir 负责。
export function normalizeRootPathInput(raw: string): string | null {
  const trimmed = raw.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/// 列表里显示的名字：displayName 为空时回退到路径末段（库根可能被手工改坏）。
export function rootLabel(root: Pick<LibraryRootDto, "displayName" | "path">): string {
  const name = root.displayName.trim();
  if (name.length > 0) return name;
  const normalized = root.path.replace(/[\\/]+$/, "");
  const last = normalized.split(/[\\/]/).pop();
  return last !== undefined && last.length > 0 ? last : root.path;
}

type RootLocation = Pick<LibraryRootDto, "displayName" | "path">;

export function documentLocation(
  roots: ReadonlyMap<number, RootLocation>,
  book: Pick<DocumentDto, "libraryRootId" | "relPath">,
): string {
  const root = roots.get(book.libraryRootId);
  if (!root) return "文献库 #" + book.libraryRootId + " · " + book.relPath;
  return rootLabel(root) + " · " + root.path.replace(/[\\/]+$/, "") + "/" + book.relPath;
}

export function rootReplaceBody(displayName: string): string {
  return `将《${displayName}》换到其他文件夹后，原文献记录会被全部删除，包括索引、书签和阅读进度。磁盘上的原文件不会被删除。替换后会自动扫描新文件夹。选择原文件夹会保留现有记录。`;
}

export function rootRemoveBody(displayName: string): string {
  return `移除《${displayName}》会删除库内的文献记录、索引、书签和阅读进度，磁盘上的原文件不会被删除。重新添加文件夹无法恢复原有书签和阅读进度。`;
}
