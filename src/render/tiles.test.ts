import { describe, expect, it } from "vitest";
import { planTiles } from "./tiles";
import type { ViewportState } from "./types";

describe("viewport tiles", () => {
  const box = { pageNo: 1, width: 50000, height: 30000, top: 0, left: 0, geometry: {widthPt: 12500, heightPt: 7500, rotation: 0 as const} };
  const viewport: ViewportState = { mode: "single", currentPage: 1, scale: 4, pixelRatio: 2,
    scrollTop: 15000, scrollLeft: 30000, viewportWidth: 1200, viewportHeight: 800, pages: [box] };
  it("covers a panned HiDPI viewport, rendering visible tiles first", () => {
    const plan = planTiles(viewport, 1, 0);
    expect(plan.length).toBeLessThanOrEqual(30);
    const visible = plan.filter(t => t.visible);
    expect(plan.slice(0, visible.length)).toEqual(visible);
    for (const x of [60000, 62399]) for (const y of [30000, 31599]) {
      expect(visible.some(t => t.clip && x >= t.clip.x && x < t.clip.x + t.clip.w &&
        y >= t.clip.y && y < t.clip.y + t.clip.h)).toBe(true);
    }
    expect(plan.every(t => t.clip!.w <= 1024 && t.clip!.h <= 1024)).toBe(true);
  });

  it("predicts only the next measured single-page viewport, after current visible tiles", () => {
    const next = { ...box, pageNo: 2 };
    const frame = { ...viewport, turnPage: next };
    const plan = planTiles(frame, 1, 0);
    const predicted = plan.filter(t => t.pageNo === 2);
    const onTurn = planTiles({ ...viewport, currentPage: 2, scrollLeft: 0, scrollTop: 0, pages: [next] }, 1, 0);
    expect(predicted.length).toBeGreaterThan(0);
    expect(predicted.length).toBeLessThanOrEqual(4);
    expect(predicted.every(t => !t.visible && onTurn.some(v => v.visible && v.key === t.key))).toBe(true);
    expect(plan.findIndex(t => t.pageNo === 2)).toBe(plan.filter(t => t.visible).length);
    for (const skipped of [planTiles(frame, 0, 0), planTiles({ ...frame, gesture: true }, 1, 0),
      planTiles({ ...frame, turnPage: { ...next, pageNo: 3 } }, 2, 0)]) {
      expect(skipped.every(t => t.pageNo === 1)).toBe(true);
    }
  });
  it("shares the four raster budget between a repeat preview and the exact next viewport", () => {
    const previews = [2,3,4].map(pageNo => ({ ...box, pageNo }));
    const frame = { ...viewport, turnPage: previews[0]!, turnPreviews: previews };
    const plan = planTiles(frame, 1, 0);
    const hints = plan.filter(t => t.pageNo !== 1);
    expect(hints).toHaveLength(4);
    expect(new Set(hints.map(t => t.key)).size).toBe(4);
    expect(hints.filter(t => t.preview).map(t => t.pageNo)).toEqual([2,3,4]);
    expect(hints.find(t => !t.preview)).toMatchObject({ pageNo: 2, scale: viewport.scale });
    expect(hints.every(t => !t.visible)).toBe(true);
  });

  it("prepares bounded full-page previews only for the measured neighbours of a fast turn", () => {
    const previews = [2,3,4,5,6].map(pageNo => ({ ...box, pageNo }));
    const plan = planTiles({ ...viewport, turnPreviews: previews }, 1, 0);
    const hints = plan.filter(t => !t.visible && t.pageNo !== 1);
    expect(hints.map(t => t.pageNo)).toEqual([2,3,4]);
    expect(hints.every(t => !t.clip && t.bounds.w === 1 && t.bounds.h === 1 &&
      Math.ceil(t.scale * t.pixelRatio * box.geometry.widthPt) <= 768)).toBe(true);
    expect(plan.filter(t => t.visible)).toEqual(planTiles(viewport, 0, 0).filter(t => t.visible));
  });

  it("limits a reservation to eighteen pages, with the same three rasters and visible tiles", () => {
    const turnPreviews = [7,13,19,25].map(pageNo => ({ ...box, pageNo, reserved:true as const }));
    const frame = { ...viewport, turnPreviews };
    const hints = (v: ViewportState, prefetch = 1) =>
      planTiles(v,prefetch,0).filter(t => t.preview).map(t => t.pageNo);
    expect(hints(frame)).toEqual([7,13,19]);
    expect(hints({ ...viewport, turnPreviews: [turnPreviews[3]!, { ...box, pageNo: 7 }] })).toEqual([]);
    expect(hints({ ...frame, gesture:true })).toEqual([]);
    expect(hints(frame,0)).toEqual([]);
    expect(planTiles(frame,1,0).filter(t=>t.visible)).toEqual(planTiles(viewport,1,0).filter(t=>t.visible));
  });
});
