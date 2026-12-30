import { describe, expect, it } from "vitest";
import { literalMatches, searchTextPages } from "./plain-text-search";
import { stepOccurrence } from "./search/doc-search";
import { summarizeHits, unpackRanges } from "./search/packed-hits";

describe("TXT 字面量搜索", () => {
  it("保留 UTF-16 偏移，转义正则符号", () => {
    expect(literalMatches("🙂A+B a+b", "a+b")).toEqual([[2, 5], [6, 9]]);
    expect(literalMatches("文🙂文🙂", "🙂")).toEqual([[1, 3], [4, 6]]);
    expect(literalMatches("anything", "")).toEqual([]);
  });
  it("跨逻辑页循环跳转并跳过空页", () => {
    const hits = searchTextPages(["", "🙂x x", "无匹配", "x"], "x");
    const first = { pageNo: 2, rangeIndex: 0 };
    const second = { pageNo: 2, rangeIndex: 1 };
    const last = { pageNo: 4, rangeIndex: 0 };
    expect(hits.map(hit => hit.pageNo)).toEqual([2, 4]);
    expect(unpackRanges(hits[0]!.ranges)).toEqual([[2, 3], [4, 5]]);
    expect(stepOccurrence(hits, first, 1)).toEqual(second);
    expect(stepOccurrence(hits, second, 1)).toEqual(last);
    expect(stepOccurrence(hits, last, 1)).toEqual(first);
    expect(stepOccurrence(hits, first, -1)).toEqual(last);
    expect(summarizeHits(hits, last)).toMatchObject({ ordinal: 3, hitCount: 3 });
    expect(searchTextPages(["", "无匹配"], "x")).toEqual([]);
  });
});
