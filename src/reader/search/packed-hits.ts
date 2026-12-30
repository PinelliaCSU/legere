import type { DocSearchHit, SearchCursor } from "./doc-search";

// A frequent character can occur millions of times in a long document.
// Keep UTF-16 start deltas and lengths at the narrowest lossless width on
// each page. Highlight blocks can decode straight from the packed offsets.
type Pairs = Uint8Array | Uint16Array | Uint32Array;
export type PackedRanges = { length: number; pairs: Pairs };
export interface PackedHit {
  pageNo: number;
  snippet: string;
  ranges: PackedRanges;
}

export function summarizeHits(hits: readonly PackedHit[], activeHit: SearchCursor | null) {
  let ordinal = activeHit ? activeHit.rangeIndex + 1 : 0;
  let hitCount = 0;
  let activePage: PackedHit | undefined;
  for (const page of hits) {
    hitCount += page.ranges.length;
    if (page.pageNo === activeHit?.pageNo) activePage = page;
    if (activeHit && page.pageNo < activeHit.pageNo) ordinal += page.ranges.length;
  }
  return { activePage, hitCount, ordinal };
}

export function packRanges(read: () => Iterable<readonly [number, number]>): PackedRanges {
  let previous = 0;
  let largest = 0;
  let length = 0;
  for (const [start, end] of read()) {
    largest = Math.max(largest, start - previous, end - start);
    previous = start;
    length++;
  }
  const Width = largest <= 255 ? Uint8Array : largest <= 65535 ? Uint16Array : Uint32Array;
  const pairs = new Width(length * 2);
  previous = 0;
  let i = 0;
  for (const [start, end] of read()) {
    pairs[i++] = start - previous;
    pairs[i++] = end - start;
    previous = start;
  }
  return { length, pairs };
}

export function packHit({ pageNo, snippet, ranges }: DocSearchHit): PackedHit {
  // A small substring may otherwise retain the whole original page string.
  return { pageNo, snippet: Array.from(snippet).join(""), ranges: packRanges(() => ranges) };
}

// The returned start is the checkpoint for the next block. Callers can
// replay a single block without decoding all preceding occurrences.
export function visitRanges(
  { pairs, length }: PackedRanges, first: number, until: number, previous: number,
  visit: (start: number, end: number, index: number) => void,
): number {
  let start = previous;
  const limit = Math.min(until, length);
  for (let i = first; i < limit; ++i) {
    start += pairs[2 * i]!;
    visit(start, start + pairs[2 * i + 1]!, i);
  }
  return start;
}

export function unpackRanges(ranges: PackedRanges): DocSearchHit["ranges"] {
  const result = new Array<[number, number]>(ranges.length);
  visitRanges(ranges, 0, ranges.length, 0, (start, end, index) => {
    result[index] = [start, end];
  });
  return result;
}
