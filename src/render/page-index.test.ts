import { describe, expect, it } from "vitest";
import { PageIndex, anchorAt, restoreAnchor } from "./page-index";

const standard = { widthPt: 842, heightPt: 595, rotation: 90 as const };
describe("sparse page geometry", () => {
  it("matches a linear reference at mixed sizes, corrections, gaps and exact boundaries", async () => {
    let seed = 32;
    const random = () => ((seed = (1664525 * seed + 1013904223) >>> 0) / 2 ** 32);
    let comparisons = 0;
    for (const count of [1, 2, 12, 300, 1200, 10000]) {
      const index = new PageIndex(count, standard, 1);
      const pages = Array.from({ length: count }, () => standard);
      for (let i = 0; i < count; i++) {
        const n = Math.floor(random() * count);
        pages[n] = { ...standard, heightPt: 150 + 1200 * random() };
        index.measure(n + 1, pages[n]!);
      }
      for (const zoom of [0.25, 0.93, 1, 1.5, 4]) {
        (await index.prepareScale(zoom, async () => {}))?.();
        let y = 0;
        const tops = pages.map(page => { const top = y; y += Math.round(page.heightPt * zoom) + 12; return top; });
        expect(index.totalHeight()).toBe(y - 12);
        for (let i = 0; i < 640; i++) {
          const n = Math.floor(count * random());
          const pos = i % 3 ? random() * (y + 100) - 50 : tops[n]!;
          let expected = count; while (expected > 1 && tops[expected - 1]! > pos) expected--;
          if (index.topOf(n + 1) !== tops[n] || index.pageAt(pos) !== expected) throw Error("geometry mismatch");
          comparisons++;
        }
      }
    }
    expect(comparisons).toBe(19200);
  });
  it("retains both coordinates across corrections, zoom, and gap anchoring", () => {
    const index = new PageIndex(1200, standard, 1);
    index.measure(900, standard);
    const before = index.box(900, 1, 700);
    const anchor = anchorAt(before, 72, before.top + 210, 215, 200);
    const gap = anchorAt(before, 0, before.top, 4, 600);
    expect(gap.v).toBe(1);
    expect(gap.y).toBe(595);
    index.measure(3, { ...standard, heightPt: 1000 });
    const after = index.box(900, 1.41, 700);
    const scroll = restoreAnchor(after, anchor);
    expect(Math.abs(after.top + after.height * anchor.v - Math.round(scroll.top) - anchor.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(after.left + after.width * anchor.u - Math.round(scroll.left) - anchor.x)).toBeLessThanOrEqual(1);
    expect(index.knownCount).toBe(2);
  });
  it("a superseded scale cannot replace the latest calculation", async () => {
    const index = new PageIndex(1200, standard, 1);
    const stale = await index.prepareScale(1.5, async () => {});
    (await index.prepareScale(2, async () => {}))?.();
    stale?.();
    expect(index.scale).toBe(2);
  });
});
