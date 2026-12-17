import type { RenderRequest } from "../pdf-engine/types";
import { pageScore, shouldSkipPrefetch } from "./layout";
import { BURST_PREVIEWS, PREVIEW_STRIDE, type ViewportState } from "./types";

const TILE_SIZE = 1024; // device pixels
type Rect = NonNullable<RenderRequest["clipBox"]>;

export interface TileSpec {
  key: string;
  pageNo: number;
  scale: number;
  pixelRatio: number;
  clip?: Rect;
  // Fractions of the rotated page; old bitmaps retain their position at any zoom.
  bounds: Rect;
  visible: boolean;
  preview?: boolean;
  priority: number;
}

export interface TileBitmap extends TileSpec {
  canvas: HTMLCanvasElement;
}

export function intersects(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

export function planTiles(v: ViewportState, prefetch: number, direction: -1 | 0 | 1,
  cachedScaleOf: (pageNo: number) => number | null = () => null, rasterScale = v.scale): TileSpec[] {
  if (!v.pages.length || v.viewportWidth <= 0 || v.viewportHeight <= 0) return [];
  const ratio = v.pixelRatio ?? 1;
  const onScreenPages = v.pages.filter(box => v.mode === "single" ? box.pageNo === v.currentPage
    : box.top + box.height > v.scrollTop && box.top < v.scrollTop + v.viewportHeight);
  if (!onScreenPages.length) return [];
  const visible = { first: onScreenPages[0]!.pageNo, last: onScreenPages.at(-1)!.pageNo };
  const extra = shouldSkipPrefetch(visible) || v.mode === "single" ? 0 : prefetch;
  const currentPage = v.mode === "single" ? v.currentPage
    : onScreenPages.find(box => box.top + box.height > v.scrollTop + v.viewportHeight / 2)?.pageNo ?? visible.last;
  const result: TileSpec[] = [];
  for (const box of v.pages) {
    const { pageNo, geometry: geo } = box;
    if (pageNo < visible.first - extra || pageNo > visible.last + extra) continue;
    const onScreen = pageNo >= visible.first && pageNo <= visible.last;
    const width = Math.ceil((geo.widthPt * rasterScale) * ratio);
    const height = Math.ceil((geo.heightPt * rasterScale) * ratio);
    if (!width || !height || !box.width || !box.height) continue;
    const sx = width / box.width;
    const sy = height / box.height;
    const top = v.mode === "single" ? 0 : box.top;
    const localTop = (v.scrollTop - top) * sy;
    const localLeft = ((v.scrollLeft ?? 0) - box.left) * sx;
    const view = { x: localLeft, y: localTop, w: v.viewportWidth * sx, h: v.viewportHeight * sy };
    // Reserve a narrow leading margin for newly exposed edges while the
    // gesture is still moving. Keep normal tile costs at rest.
    const margin = rasterScale === v.scale ? 0 : TILE_SIZE / 8;
    const coverage = { x: view.x - margin, y: view.y - margin,
      w: view.w + 2 * margin, h: view.h + 2 * margin };
    const pagePriority = pageScore(box, {
      range: visible, scrollTop: v.scrollTop + (v.mode === "single" ? box.top : 0),
      viewportHeight: v.viewportHeight, currentPage,
      scrollSign: direction, scale: v.scale, cachedScaleOf,
    });
    const key = [pageNo, rasterScale, ratio].join("/");
    // Small pages fit comfortably in a single bitmap; avoid replaying their display list.
    if (width <= TILE_SIZE * 2 && height <= TILE_SIZE * 2 && width * height <= TILE_SIZE ** 2) {
      result.push({ key, pageNo, scale: rasterScale, pixelRatio: ratio, visible: onScreen,
        priority: pagePriority, bounds: { x: 0, y: 0, w: 1, h: 1 } });
      continue;
    }
    if (!onScreen) continue;
    const col0 = Math.max(0, Math.floor(view.x / TILE_SIZE) - 1);
    const row0 = Math.max(0, Math.floor(view.y / TILE_SIZE) - 1);
    const right = Math.min(width, (Math.ceil((view.x + view.w) / TILE_SIZE) + 1) * TILE_SIZE);
    const bottom = Math.min(height, (Math.ceil((view.y + view.h) / TILE_SIZE) + 1) * TILE_SIZE);
    for (let y = row0 * TILE_SIZE; y < bottom; y += TILE_SIZE) {
      for (let x = col0 * TILE_SIZE; x < right; x += TILE_SIZE) {
        const w = Math.min(TILE_SIZE, width - x);
        const h = Math.min(TILE_SIZE, height - y);
        const clip = { x, y, w, h };
        const distance = Math.hypot((x + w / 2 - view.x - view.w / 2) / view.w,
          (y + h / 2 - view.y - view.h / 2) / view.h);
        result.push({ key: key + "/" + x + "/" + y, pageNo, scale: rasterScale, pixelRatio: ratio,
          visible: intersects(clip, coverage), priority: pagePriority + distance, clip,
          bounds: { x: x / width, y: y / height, w: w / width, h: h / height } });
      }
    }
  }
  result.sort((a, b) => Number(b.visible) - Number(a.visible) || a.priority - b.priority);
  // Spend idle capacity on the next top-left viewport before drawing offscreen
  // margins of the current page. Use identical keys and exact device pixels.
  // At most four tiles (16 MiB) compete for the existing, unprotected LRU.
  const next = v.turnPage;
  if (v.turnPreviews && prefetch > 0 && v.mode === "single" && !v.gesture) {
    for (const p of v.turnPreviews.slice(0, BURST_PREVIEWS)) {
      const distance = Math.abs(p.pageNo-visible.first);
      const limit = BURST_PREVIEWS * (p.reserved ? PREVIEW_STRIDE : 1);
      if (distance < 1 || distance > limit) continue;
      const maxSide = Math.max(p.geometry.widthPt, p.geometry.heightPt);
      const scale = Math.min(rasterScale, 768 / (ratio * maxSide));
      result.push({ pageNo:p.pageNo, scale, key:[p.pageNo,scale,ratio].join("/"),
        pixelRatio:ratio, visible:false, preview:true, priority:distance, bounds:{ x:0,y:0,w:1,h:1 } });
    }
  }
  if (next && prefetch > 0 && v.mode === "single" && !v.gesture &&
      Math.abs(next.pageNo - visible.first) === 1) {
    const future = planTiles({ ...v, turnPage: undefined, currentPage: next.pageNo, pages: [next],
      scrollTop: 0, scrollLeft: 0 }, 0, 0, cachedScaleOf, rasterScale);
    const previews = result.filter(tile => tile.preview);
    const ahead = future.filter(tile => tile.visible && !previews.some(t => t.key === tile.key))
      .slice(0, 4 - previews.length).map(tile => ({ ...tile, visible: false }));
    const edge = result.findIndex(tile => !tile.visible);
    result.splice(edge < 0 ? result.length : edge, 0, ...ahead);
  }
  return result;
}
