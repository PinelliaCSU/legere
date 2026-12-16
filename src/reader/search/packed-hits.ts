import type { DocSearchHit } from "./doc-search";

// A frequent character can occur millions of times in a long document.
// Keep UTF-16 start deltas and lengths at the narrowest lossless width on
// each page. Only the active highlight layer needs ordinary JS pairs.
type Pairs = Uint8Array | Uint16Array | Uint32Array;
type PackedRanges = { length: number; pairs: Pairs };
export interface PackedHit {
  pageNo: number;
  snippet: string;
  ranges: PackedRanges;
}

export function packHit({ pageNo, snippet, ranges }: DocSearchHit): PackedHit {
  let previous = 0;
  let largest = 0;
  for (const [start, end] of ranges) {
    largest = Math.max(largest, start - previous, end - start);
    previous = start;
  }
  const Width = largest <= 255 ? Uint8Array : largest <= 65535 ? Uint16Array : Uint32Array;
  const pairs = new Width(ranges.length * 2);
  previous = 0;
  let i = 0;
  for (const [start, end] of ranges) {
    pairs[i++] = start - previous;
    pairs[i++] = end - start;
    previous = start;
  }
  // A small substring may otherwise retain the whole original page string.
  return { pageNo, snippet: Array.from(snippet).join(""), ranges: { length: ranges.length, pairs } };
}

export function unpackRanges({ pairs, length }: PackedRanges): DocSearchHit["ranges"] {
  const result = new Array<[number, number]>(length);
  let start = 0;
  for (let i = 0; i < length; ++i) {
    start += pairs[2 * i]!;
    result[i] = [start, start + pairs[2 * i + 1]!];
  }
  return result;
}
