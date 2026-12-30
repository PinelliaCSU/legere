import { describe, expect, it } from "vitest";
import { searchTextPages, textHighlights } from "./plain-text-search";
import { stepOccurrence } from "./search/doc-search";
import { summarizeHits, unpackRanges } from "./search/packed-hits";

describe("TXT 字面量搜索", () => {
  it("保留 UTF-16 偏移，转义正则符号", () => {
    expect(unpackRanges(searchTextPages(["🙂A+B a+b"], "a+b")[0]!.ranges)).toEqual([[2, 5], [6, 9]]);
    expect(unpackRanges(searchTextPages(["文🙂文🙂"], "🙂")[0]!.ranges)).toEqual([[1, 3], [4, 6]]);
    expect(searchTextPages(["anything"], "")).toEqual([]);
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

  it("retains dense match counts while bounding rendered highlights", () => {
    const hit = searchTextPages(["ab".repeat(30_000)], "a")[0]!;
    const highlights = textHighlights(hit.ranges, 29_999);
    expect(hit.ranges.length).toBe(30_000);
    expect(highlights.length).toBeLessThan(30_000);
    expect(highlights.at(-1)).toEqual({ index: 29_999, start: 59_998, end: 59_999 });
  });
});
