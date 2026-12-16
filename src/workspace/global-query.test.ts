import { describe, expect, it, vi } from "vitest";
import type { GlobalSearchPageDto } from "../contracts/types";
import { affectsSearch, GlobalQuery } from "./global-query";

function page(offset: number, snapshot = "same"): GlobalSearchPageDto {
  return { items: [], totalDocuments: 120, snapshot, offset, limit: 20, tookMs: 11 };
}

function deferred() {
  let resolve!: (value: GlobalSearchPageDto) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<GlobalSearchPageDto>((ok, error) => { resolve = ok; reject = error; });
  return { promise, resolve, reject };
}

describe("全库检索分页", () => {
  it("仅已变动的可见命中与未返回的查询失效，其他文献和新增文件不打断当前页", () => {
    const items = [{ document: { id: 12, libraryRootId: 3 } }];
    expect(affectsSearch({ kinds: ["removed"], rootId: 3, documentIds: [] }, items, false)).toBe(true);
    expect(affectsSearch({ kinds: ["updated"], rootId: null, documentIds: [12] }, items, false)).toBe(true);
    expect(affectsSearch({ kinds: ["updated"], rootId: 3, documentIds: [13] }, items, false)).toBe(false);
    expect(affectsSearch({ kinds: ["removed"], rootId: 4, documentIds: [] }, items, false)).toBe(false);
    expect(affectsSearch({ kinds: ["added"], rootId: 3, documentIds: [] }, items, true)).toBe(false);
    expect(affectsSearch({ kinds: ["updated"], rootId: null, documentIds: [] }, [], true)).toBe(true);
  });

  it("按 Unicode 字符限制最短查询，初始每页取 20 本各 3 个命中页", async () => {
    const provider = vi.fn(async () => page(0));
    const query = new GlobalQuery();
    expect(await query.run(provider, "  🐋 ")).toEqual({ error: "请输入至少 2 个字" });
    expect(provider).not.toHaveBeenCalled();
    expect(await query.run(provider, "  自由 ")).toEqual({ page: page(0), refreshed: false });
    expect(provider).toHaveBeenCalledWith({
      query: "自由", mode: "phrase", hitsPerDocument: 3, documentLimit: 20, documentOffset: 0,
    });
  });

  it("拒绝迟到的成功与错误，包括组件关闭后返回的请求", async () => {
    const query = new GlobalQuery();
    const a = deferred();
    const b = deferred();
    const first = query.run(() => a.promise, "首次");
    const old = query.run(() => b.promise, "迟到");
    const latest = await query.run(async () => page(40), "最新", 40, "same");
    expect(latest).toEqual({ page: page(40), refreshed: false });
    a.resolve(page(0));
    b.reject({ code: "E_INVALID_ARG" });
    expect(await first).toBeNull();
    expect(await old).toBeNull();
    const closing = deferred();
    const pending = query.run(() => closing.promise, "关闭");
    query.cancel();
    closing.resolve(page(0));
    expect(await pending).toBeNull();
  });

  it("查询顺序改变时丢弃下一页，重新请求完整首页", async () => {
    const provider = vi.fn().mockResolvedValueOnce(page(20, "changed")).mockResolvedValueOnce(page(0, "published"));
    const query = new GlobalQuery();
    expect(await query.run(provider, "自由", 20, "same")).toEqual({ page: page(0, "published"), refreshed: true });
    expect(provider.mock.calls.map(args => args[0].documentOffset)).toEqual([20, 0]);
  });

  it("刷新首页时若再次更换查询，刷新结果也不能污染新列表", async () => {
    const refresh = deferred();
    const provider = vi.fn().mockResolvedValueOnce(page(80, "other")).mockReturnValueOnce(refresh.promise);
    const query = new GlobalQuery();
    const old = query.run(provider, "此前", 80, "same");
    await Promise.resolve();
    expect(provider).toHaveBeenCalledTimes(2);
    const next = await query.run(async () => page(0, "fresh"), "下一次");
    refresh.resolve(page(0, "other"));
    expect(await old).toBeNull();
    expect(next).toEqual({ page: page(0, "fresh"), refreshed: false });
  });
});
