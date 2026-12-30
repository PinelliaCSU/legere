import { packHit, type PackedHit } from "./search/packed-hits";

/** Match literal text without using normalized offsets as original offsets.
 * RegExp case folding preserves UTF-16 match indices (including non-BMP text). */
export function literalMatches(text: string, query: string): [number, number][] {
  if (!query) return [];
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return Array.from(text.matchAll(new RegExp(escaped, "giu")), m => [m.index!, m.index! + m[0].length]);
}

export function searchTextPages(pages: readonly string[], query: string): PackedHit[] {
  const hits: PackedHit[] = [];
  pages.forEach((text, index) => {
    const ranges = literalMatches(text, query);
    if (ranges.length) hits.push(packHit({ pageNo: index + 1, ranges, snippet: "" }));
  });
  return hits;
}
