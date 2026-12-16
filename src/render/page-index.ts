import type { PageGeometry } from "../pdf-engine/types";
import { PAGE_GAP } from "./layout";

export type PagePosition = {
  pageNo: number; top: number; left: number; width: number; height: number;
  geometry?: PageGeometry;
};
export type Anchor = { pageNo: number; u: number; v: number; x: number; y: number };

export function checkGeometry(geometry: PageGeometry) {
  if (![geometry.widthPt, geometry.heightPt].every(n => Number.isFinite(n) && n > 0)) {
    throw new RangeError("无效的页面尺寸");
  }
  return geometry;
}

const pixels = (points: number, scale: number) => Math.max(1, Math.round(points * scale));

/** Sparse Fenwick tree of corrections to the estimated stride. During a gesture
 * project only the window from the last committed tree. Gaps stay in CSS pixels. */
export class PageIndex {
  private known = new Map<number, PageGeometry>();
  private deltas = new Map<number, number>();
  private revision = 0;
  constructor(readonly count: number, private estimate: PageGeometry, public scale: number) {
    if (!Number.isInteger(count) || count < 1 || count > 0x3fffffff || !(scale > 0 && Number.isFinite(scale))) {
      throw new RangeError("无效的页数或比例");
    }
    checkGeometry(estimate);
  }
  private check(page: number) {
    if (!Number.isInteger(page) || page < 1 || page > this.count) throw new RangeError("页码越界");
  }
  get knownCount() { return this.known.size; }
  get(page: number) { return this.known.get(page); }
  measure(page: number, geometry: PageGeometry) {
    this.check(page);
    checkGeometry(geometry);
    const previous = this.known.get(page) ?? this.estimate;
    this.known.set(page, geometry);
    const diff = pixels(geometry.heightPt, this.scale) - pixels(previous.heightPt, this.scale);
    if (diff === 0) return;
    for (let i = page; i <= this.count; i += i & -i) {
      const value = (this.deltas.get(i) ?? 0) + diff;
      if (value === 0) this.deltas.delete(i);
      else this.deltas.set(i, value);
    }
  }

  cancelRebuild() { this.revision++; }

  // JS map iterators include pages appended while a rebuild is yielding.
  // Measurements in this session are immutable. A new scale invalidates old work.
  async prepareScale(scale: number, yieldFrame: () => Promise<void>) {
    const revision = ++this.revision;
    if (scale === this.scale) return;
    const next = new PageIndex(this.count, this.estimate, scale);
    let start = performance.now();
    for (const [no, geo] of this.known) {
      next.measure(no, geo);
      if (next.knownCount % 256 === 0 && performance.now() - start > 2) {
        await yieldFrame();
        if (this.revision !== revision) return;
        start = performance.now();
      }
    }
    return () => {
      if (this.revision !== revision) return;
      if (this.known.size > next.knownCount) {
        for (const [no, geo] of this.known) if (!next.get(no)) next.measure(no, geo);
      }
      this.scale = scale;
      this.deltas = next.deltas;
    };
  }

  topOf(page: number, scale = this.scale) {
    this.check(page);
    let delta = 0;
    for (let i = page - 1; i > 0; i -= i & -i) delta += this.deltas.get(i) ?? 0;
    return (page - 1) * (pixels(this.estimate.heightPt, scale) + PAGE_GAP) + delta * (scale / this.scale);
  }

  box(page: number, scale = this.scale, width = 0, single = false): PagePosition {
    this.check(page);
    const geometry = this.get(page);
    const size = geometry ?? this.estimate;
    const w = pixels(size.widthPt, scale);
    return { pageNo: page, geometry, width: w, height: pixels(size.heightPt, scale),
      top: single ? 0 : this.topOf(page, scale), left: Math.max(0, (width - w) / 2) };
  }
  totalHeight(scale = this.scale) {
    const last = this.box(this.count, scale);
    return last.top + last.height;
  }
  pageAt(y: number, scale = this.scale) {
    if (!Number.isFinite(y)) throw new RangeError("无效的滚动位置");
    const stride = pixels(this.estimate.heightPt, scale) + PAGE_GAP;
    let prefix = 0, top = 0;
    for (let step = 2 ** Math.floor(Math.log2(this.count)); step >= 1; step /= 2) {
      const next = prefix + step;
      if (next >= this.count) continue;
      const end = top + step * stride + (this.deltas.get(next) ?? 0) * (scale / this.scale);
      if (end <= y) { prefix = next; top = end; }
    }
    return prefix + 1;
  }
  visible(y: number, height: number, scale = this.scale) {
    const start = this.pageAt(y, scale);
    const box = this.box(start, scale);
    const first = Math.min(this.count, start + Number(box.top + box.height <= y));
    const end = this.pageAt(y + height, scale);
    const last = Math.max(first, end - Number(this.topOf(end, scale) >= y + height));
    return { first, last };
  }
}

/** Preserve the screen coordinate of the nearest edge for points in a gap. */
export function anchorAt(box: PagePosition, left: number, top: number, x: number, y: number): Anchor {
  const localX = Math.max(0, Math.min(box.width, left + x - box.left));
  const localY = Math.max(0, Math.min(box.height, top + y - box.top));
  return { pageNo: box.pageNo, u: localX / box.width, v: localY / box.height,
    x: box.left + localX - left, y: box.top + localY - top };
}
export function restoreAnchor(box: PagePosition, a: Anchor) {
  return { left: box.left + a.u * box.width - a.x, top: box.top + a.v * box.height - a.y };
}
