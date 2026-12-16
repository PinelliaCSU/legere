import type { FolderDto } from "../contracts/types";

export interface TreeRow extends FolderDto {
  key: string;
  depth: number;
  expanded: boolean;
}

export function folderKey(rootId: number, path: string): string {
  return rootId + ":" + path;
}

export function directoryRows(
  items: readonly FolderDto[], depth: number, expanded: ReadonlyMap<string, boolean>,
): TreeRow[] {
  return items.map(folder => {
    const key = folderKey(folder.rootId, folder.path);
    return { ...folder, key, depth, expanded: expanded.get(key) ?? depth === 0 };
  });
}
