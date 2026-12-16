// Adapters for the original v1.2 assertion vectors. Exercise the actual
// sparse index and anchor mapping. No array builders in the runtime.
import type { PageGeometry } from "../pdf-engine/types";
import { READER_PADDING } from "./layout";
import { PageIndex, anchorAt, restoreAnchor } from "./page-index";

function measured(geos: PageGeometry[], scale: number) {
  const index = new PageIndex(geos.length, geos[0]!, scale);
  geos.forEach((geo,i) => index.measure(i+1,geo));
  return index;
}

export function computePageBoxes(geos: PageGeometry[], scale: number) {
  const index = measured(geos, scale);
  return Object.assign(geos.map((_,i) => index.box(i+1)), { index });
}

type Rows = ReturnType<typeof computePageBoxes>;
export function totalContentHeight(rows: Rows) {
  return rows.index.totalHeight() + 2 * READER_PADDING;
}
export function computeVisibleRange(rows: Rows | [], top: number, height: number) {
  if (!("index" in rows)) return { first:1, last:0 };
  return rows.index.visible(top - READER_PADDING, height);
}
export function anchorScrollTop(rows: Rows, page: number, v: number, scale: number, geos: PageGeometry[]) {
  const before = rows[page-1]!;
  const point = anchorAt(before,0,before.top,0,v*before.height);
  return restoreAnchor(measured(geos,scale).box(page),point).top + READER_PADDING;
}
export function currentPageAt(rows: Rows, top: number, height: number) {
  return rows.index.pageAt(top + height/2);
}
