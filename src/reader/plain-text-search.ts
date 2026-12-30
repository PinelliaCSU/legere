import { packRanges, visitRanges, type PackedHit, type PackedRanges } from "./search/packed-hits";

/** Match literal text without using normalized offsets as original offsets.
 * RegExp case folding preserves UTF-16 match indices (including non-BMP text). */
function* literalMatches(text: string, pattern: RegExp): Iterable<[number, number]> {
  for (const match of text.matchAll(pattern)) {
    yield [match.index, match.index + match[0].length];
  }
}

export function searchTextPages(pages: readonly string[], query: string): PackedHit[] {
  if (!query) return [];
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  const hits: PackedHit[] = [];
  pages.forEach((text, index) => {
    const ranges = packRanges(() => literalMatches(text, pattern));
    if (ranges.length) hits.push({ pageNo: index + 1, ranges, snippet: "" });
  });
  return hits;
}

const MAX_HIGHLIGHTS = 4096;

export function textHighlights(ranges: PackedRanges, activeIndex = 0) {
  const first = Math.max(0, Math.min(activeIndex - MAX_HIGHLIGHTS / 2, ranges.length - MAX_HIGHLIGHTS));
  const highlights: { start: number; end: number; index: number }[] = [];
  // The result list and navigation retain all matches. Only mount nearby marks.
  visitRanges(ranges, 0, first + MAX_HIGHLIGHTS, 0, (start, end, index) => {
    if (index >= first) highlights.push({ start, end, index });
  });
  return highlights;
}
