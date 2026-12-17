import { expect, it } from "vitest";
import { findInPage, stepOccurrence, type DocSearchHit } from "./doc-search";
import { packHit, unpackRanges, visitRanges } from "./packed-hits";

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

it.each([3, 257, 65537])("replays arbitrary dense blocks from exact UTF-16 checkpoints (gap %i)", gap => {
  const source: DocSearchHit["ranges"] = [];
  let start = 0;
  for (let i = 0; i < 40_000; i++) {
    // Include duplicate offsets, matches crossing a line and wide deltas
    // exactly at block boundaries. The final block is intentionally short.
    start += i % 128 === 0 ? gap : i % 17 === 0 ? 0 : 3;
    source.push([start, start + (i % 13 === 0 ? 3 : 1)]);
  }
  const { ranges } = packHit({ pageNo: 77, snippet: "", ranges: source });
  const checkpoints: number[] = [];
  let previous = 0;
  const restored: DocSearchHit["ranges"] = [];
  for (let first = 0; first < ranges.length; first += 128) {
    checkpoints.push(previous);
    previous = visitRanges(ranges, first, first + 128, previous, (start, end, index) => {
      restored[index] = [start, end];
    });
  }
  expect(restored).toEqual(source);
  for (const block of [312, 0, 1, 174, 311]) {
    const first = block * 128;
    const part: DocSearchHit["ranges"] = [];
    const last = visitRanges(ranges, first, first + 128, checkpoints[block]!, (start, end) => {
      part.push([start, end]);
    });
    expect(part).toEqual(source.slice(first, first + 128));
    expect(last).toBe(part.at(-1)?.[0]);
  }
});
