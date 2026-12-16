import type { LibraryChangedEvent } from "../contracts/evt";
import type { DocumentDto, GlobalSearchPageDto, GlobalSearchParams } from "../contracts/types";

type Query = (params: GlobalSearchParams) => Promise<GlobalSearchPageDto>;
export type SearchResponse =
  | { page: GlobalSearchPageDto; refreshed: boolean }
  | { error: string }
  | null;

// Publication progress and additions don't invalidate a displayed page.
// Remove stale targets on a source change, without running a background search.
export function affectsSearch(
  change: LibraryChangedEvent,
  items: readonly { document: Pick<DocumentDto, "id" | "libraryRootId"> }[],
  inFlight: boolean,
): boolean {
  if (!change.kinds.some(kind => kind === "removed" || kind === "updated")) return false;
  if (inFlight) return true;
  return items.some(({ document }) =>
    (change.rootId === null || change.rootId === document.libraryRootId)
    && (change.documentIds.length === 0 || change.documentIds.includes(document.id)));
}

// 文献翻页只显示当前一批。若一次后台发布改变了排名，不能把不同快照当成连续分页。
export class GlobalQuery {
  private sequence = 0;

  cancel(): void {
    this.sequence++;
  }

  async run(search: Query, text: string, offset = 0, snapshot?: string): Promise<SearchResponse> {
    const sequence = ++this.sequence;
    const query = text.trim();
    if (Array.from(query).length < 2) return { error: "请输入至少 2 个字" };
    const params: GlobalSearchParams = {
      query, mode: "phrase", hitsPerDocument: 3, documentOffset: offset, documentLimit: 20,
    };
    try {
      const result = await search(params);
      if (this.sequence !== sequence) return null;
      const refreshed = snapshot !== undefined && result.snapshot !== snapshot;
      const page = refreshed && offset > 0 ? await search({ ...params, documentOffset: 0 }) : result;
      return this.sequence === sequence ? { page, refreshed } : null;
    } catch (err) {
      if (this.sequence !== sequence) return null;
      return { error: "检索失败，请重试（" + ((err as { code?: string })?.code ?? "E_INTERNAL") + "）" };
    }
  }
}
