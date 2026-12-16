import { it, expect } from "vitest";
import { previousCoverage } from "./coverage";
import type { TileBitmap } from "./tiles";

function bitmap(x: number, y: number, w: number, h: number, scale = 1): TileBitmap {
  return { scale, key: [x,y,w,h].join("/"), pageNo:1, pixelRatio:1, priority:0,
    bounds:{ x,y,w,h }, visible:true, canvas:{} as HTMLCanvasElement };
}

it("keeps only the first backing needed for each fragmented rectangle", () => {
  for (const count of [2, 31, 32, 33, 63, 64, 65, 255, 512]) {
    const strips: TileBitmap[] = [];
    const unit = .5 / count;
    for (let i=0; i<count; ++i) strips.push(bitmap(2*i*unit,0,unit,1));
    for (let i=0; i<count; ++i) strips.push(bitmap(0,2*i*unit,1,unit));
    const full = bitmap(0,0,1,1);
    const exact = bitmap(0,0,1,1,2);
    const cover = previousCoverage([exact,...strips,...strips,full,full], [exact]);
    expect(cover).toEqual([...strips,full]);
    expect(previousCoverage(cover,[])).toEqual([]);
  }
});

it("equals an independent integer pixel oracle for randomized partial old levels and DPR changes", () => {
  let seed = 15;
  const random = (size:number) => { seed = (Math.imul(1664525,seed)+1013904223)>>>0; return seed % size; };
  for (let trial=0; trial<50; ++trial) {
    const side = 36;
    const tile = (scale: number) => {
      const x = random(side), y = random(side);
      return bitmap(x,y,1+random(side-x),1+random(side-y),scale);
    };
    const old = Array.from({length:180}, () => ({ ...tile(1+random(3)), pixelRatio:1+random(2) }));
    const targets = Array.from({length:48}, () => tile(2));
    const inside = ({bounds:b}:TileBitmap, x:number, y:number) =>
      x >= b.x && x < b.x+b.w && y >= b.y && y < b.y+b.h;
    const expected = new Set<TileBitmap>();
    for (let y=0; y<side; ++y) for (let x=0; x<side; ++x) {
      if (!targets.some(t => inside(t,x,y))) continue;
      const first = old.find(t => (t.scale !== 2 || t.pixelRatio !== 1) && inside(t,x,y));
      if (first) expected.add(first);
    }
    expect(previousCoverage(old, targets)).toEqual(old.filter(t => expected.has(t)));
  }
});
