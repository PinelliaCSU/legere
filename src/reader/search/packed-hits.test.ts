import { expect, it } from "vitest";
import { findInPage, stepOccurrence, type DocSearchHit } from "./doc-search";
import { packHit, unpackRanges } from "./packed-hits";

it("round trips short, long, repeated and expanded UTF-16 offsets without losing the scan order", () => {
  const pages: DocSearchHit[] = [
    { pageNo: 900, ranges: [[0,1],[0,1],[255,510]], snippet: "🙂全文" },
    { pageNo: 901, ranges: [[256,257],[65535,65536]], snippet: "断行" },
    { pageNo: 1, ranges: [[65536,65537],[65545,200000]], snippet: "one long span" },
    { pageNo: 2, ranges: findInPage("𐐀中\n文 ＡＢ\u00ad中\n文", "中文"), snippet: "中文" },
  ];
  const packed = pages.map(packHit);
  expect(packed.map(page => page.ranges.pairs.BYTES_PER_ELEMENT)).toEqual([1,2,4,1]);
  expect(packed.map(hit => ({ ...hit, ranges: unpackRanges(hit.ranges) }))).toEqual(pages);
  for (const page of pages) {
    for (const rangeIndex of page.ranges.keys()) {
      const cursor = { pageNo: page.pageNo, rangeIndex };
      for (const delta of [-1, 1] as const) {
        expect(stepOccurrence(packed, cursor, delta)).toEqual(stepOccurrence(pages, cursor, delta));
      }
    }
  }
});

it("retains every single-character match across 12,000 pages at 2 bytes per interval", () => {
  const ranges = findInPage("示例文字".repeat(189), "示");
  const hits = Array.from({ length: 12000 }, (_, i) => packHit({ pageNo: i + 1, ranges, snippet: "示例" }));
  expect(hits.reduce((n,h) => n+h.ranges.length, 0)).toBe(2268000);
  expect(hits.reduce((n,h) => n+h.ranges.pairs.byteLength, 0)).toBe(4536000);
  expect(unpackRanges(hits[11999]!.ranges)).toEqual(ranges);
  expect(stepOccurrence(hits, {pageNo:1,rangeIndex:0}, -1)).toEqual({pageNo:12000,rangeIndex:188});
});
