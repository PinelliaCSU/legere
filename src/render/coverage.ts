import type { TileSpec, TileBitmap } from "./tiles";

// Keep old rasters only where they supply coverage that is still missing.
// Visiting the backing tiles first avoids stacking incomplete zoom levels.
// Compare normalized page coordinates so changes to DPR work like zoom.
type Bounds = TileSpec["bounds"];
export function previousCoverage(old: TileBitmap[], missing: TileSpec[]): TileBitmap[] {
  if (!missing.length || !old.length) return [];
  const target = missing[0]!;
  const keep: TileBitmap[] = [];
  let holes = missing.map(m => m.bounds);
  for (const tile of old) {
    if (!holes.length) break;
    if (tile.scale === target.scale && tile.pixelRatio === target.pixelRatio) continue;
    const b = tile.bounds;
    const remaining: Bounds[] = [];
    let needed = false;
    for (const r of holes) {
      const x = Math.max(r.x, b.x), y = Math.max(r.y, b.y);
      const right = Math.min(r.x + r.w, b.x + b.w);
      const bottom = Math.min(r.y + r.h, b.y + b.h);
      // Ignore round-off along shared tile boundaries.
      if (right - x <= 1e-12 || bottom - y <= 1e-12) {
        remaining.push(r);
        continue;
      }
      needed = true;
      if (x > r.x) remaining.push({ ...r, w: x - r.x });
      if (right < r.x + r.w) remaining.push({ ...r, x: right, w: r.x + r.w - right });
      if (y > r.y) remaining.push({ x, y: r.y, w: right - x, h: y - r.y });
      if (bottom < r.y + r.h) remaining.push({ x, y: bottom, w: right - x, h: r.y + r.h - bottom });
    }
    if (needed) keep.push(tile);
    // Alternating horizontal and vertical strips can split holes quadratically.
    // Restart on a coordinate grid before the next pass becomes expensive.
    if (remaining.length > 96) return fragmented(old, missing);
    holes = remaining;
  }
  return keep;
}


/** Keep the first available backing for every positive-area rectangle.
 * A compressed scan line is enough, regardless of the number of fragments.
 * One bit for each horizontal interval avoids allocating smaller rectangles. */
function fragmented(old: TileBitmap[], missing: TileSpec[]): TileBitmap[] {
  const target = missing[0]!;
  const layers = old.filter(t => t.scale !== target.scale || t.pixelRatio !== target.pixelRatio);
  const rects = [...missing, ...layers].map(t => t.bounds);
  const compress = (edges: number[]) => {
    const index = new Map<number, number>();
    let at = -1, prior = -Infinity;
    for (const edge of edges.sort((a, b) => a - b)) {
      if (edge - prior > 1e-12) { ++at; prior = edge; }
      index.set(edge, at);
    }
    return { index, size: at };
  };
  const xs = compress(rects.flatMap(r => [r.x, r.x + r.w]));
  const ys = compress(rects.flatMap(r => [r.y, r.y + r.h]));
  const intervals = rects.map(r => ({
    x0: xs.index.get(r.x)!, x1: xs.index.get(r.x + r.w)!,
    y0: ys.index.get(r.y)!, y1: ys.index.get(r.y + r.h)!,
  }));
  const row = new Uint32Array(Math.ceil(xs.size / 32));
  const keep = new Uint8Array(layers.length);
  for (let y = 0; y < ys.size; ++y) {
    row.fill(0);
    for (let i = 0; i < intervals.length; ++i) {
      const { x0, x1, y0, y1 } = intervals[i]!;
      if (y < y0 || y >= y1 || x1 <= x0) continue;
      const first = x0 >>> 5, last = (x1 - 1) >>> 5;
      for (let w = first; w <= last; ++w) {
        const bits = (w === first ? -1 << (x0 & 31) : -1) &
          (w === last ? 0xffffffff >>> ((32 - x1) & 31) : -1);
        if (i < missing.length) row[w] = row[w]! | bits;
        else if (row[w]! & bits) {
          row[w] = row[w]! & ~bits;
          keep[i - missing.length] = 1;
        }
      }
    }
  }
  return layers.filter((_, i) => keep[i]);
}
