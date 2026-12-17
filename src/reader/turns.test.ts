import { describe, expect, it } from "vitest";

import { needsTurnPreviews, planTurn, planTurnWarmup } from "./turns";

describe("single page turn prediction", () => {
  const bytes = 528 * 1024 ** 2;
  const previous = { ...planTurn(undefined, 900, 901, 100, 1200, bytes)!, misses: 2 };

  function stalled(to: number, step = 1, source = bytes) {
    let turn = planTurn(undefined, to - step * 9, to - step * 8, 0, 1200, source)!;
    turn.misses = 2;
    for (let i = 1; i <= 8; ++i) {
      const next = to - step * (8 - i);
      turn = planTurn(turn, next - step, next, i * 8, 1200, source, false)!;
      if (i < 8) expect(turn.reserve).toBeUndefined();
    }
    return turn;
  }

  it("favours exact repeat tiles until a blank departure while preserving burst and fixed targets", () => {
    const steady = planTurn(previous, 901, 902, 133, 1200, bytes)!;
    expect(steady).toMatchObject({ exact: true, previews: true, empty: 0 });
    expect(needsTurnPreviews(steady)).toBe(false);
    expect(planTurnWarmup(steady, 1200, bytes)).toEqual({ probe: 906, page: 906 });
    expect(needsTurnPreviews(planTurn(previous, 901, 902, 133, 1200, bytes, false)!)).toBe(true);
    const caughtUp = stalled(600);
    expect(needsTurnPreviews(planTurn(caughtUp, 600, 601, caughtUp.at + 33, 1200, bytes)!)).toBe(true);
    const burst = planTurn(previous, 901, 902, 108, 1200, bytes)!;
    expect(needsTurnPreviews(burst)).toBe(true);
    expect(planTurnWarmup(burst, 1200, bytes)).toEqual({ probe: 906, page: 908 });
  });

  it("warms just the adjacent in-range page on a first dense miss in either direction", () => {
    for (const [from, to, next] of [[1198, 1199, 1200], [3, 2, 1]] as const) {
      const initial = planTurn(undefined, from, to, 0, 1200, bytes)!;
      expect(planTurnWarmup(initial, 1200, bytes)).toBeUndefined();
      const miss = { ...initial, misses: 1 };
      expect(planTurnWarmup(miss, 1200, bytes)).toEqual({ probe: next, page: next });
      expect(planTurnWarmup(miss, 1200, 32 * 1024 ** 2)).toBeUndefined();
      expect(planTurnWarmup(miss, 1200, 1200 * 128 * 1024 - 1)).toBeUndefined();
      expect(planTurn(miss, to, next, 32, 1200, bytes)).toBeUndefined();
    }
  });

  it("keeps three fixed targets across frame jitter without sacrificing current or repeat accuracy", () => {
    for (const step of [-1, 1]) {
      let turn = stalled(600, step);
      for (let i = 0; i < 64; ++i) {
        const first = (Math.floor(i / 6) + 1) * 6;
        expect(turn.reserve).toEqual([first, first+6, first+12].map(n => 600 + n * step));
        expect(turn.empty).toBe(8);
        const from = 600 + i * step;
        const elapsed = i % 5 === 0 ? 33 : 8;
        turn = planTurn(turn, from, from + step, turn.at + elapsed, 1200, bytes, false)!;
        expect(turn.exact).toBe(elapsed >= 20);
      }
    }
  });

  it("admits no distant targets for ordinary books, reversals, seeks or a 50 ms pause", () => {
    expect(stalled(600,1,32 * 1024 ** 2).reserve).toBeUndefined();
    const turn = stalled(600);
    expect(planTurn(turn,600,599,72,1200,bytes,false)?.reserve).toBeUndefined();
    expect(planTurn(turn,600,651,72,1200,bytes,false)).toBeUndefined();
    expect(planTurn(turn,600,601,114,1200,bytes,false)).toMatchObject({ empty:0, previews:false });
    const withImage = planTurn({ ...previous, empty:7 },901,902,108,1200,bytes,true)!;
    expect(withImage.empty).toBe(0);
    expect(withImage.reserve).toBeUndefined();
  });

  it("drains remaining targets at both book edges even after the warm request is out of bounds", () => {
    for (const step of [-1, 1]) {
      const start = step === 1 ? 1187 : 14;
      let turn = stalled(start, step);
      for (let i = 0; i < 12; ++i) {
        const from = start + step * i;
        expect(turn.reserve).toEqual([6,12].filter(n => n>i).map(n => start+n*step));
        turn = planTurn(turn, from, from+step, turn.at+8, 1200, bytes, false)!;
      }
      expect(turn.reserve).toBeUndefined();
    }
  });

  it("returns capacity to neighbours as soon as the far preview is ready two strides early", () => {
    let turn = stalled(600);
    for (let i = 1; i <= 18; ++i) {
      turn = planTurn(turn,599+i,600+i,turn.at+8,1200,bytes,i > 1,i === 1)!;
      const pending = [606,612,618].filter(n => n > 600+i);
      expect(turn.reserve ?? []).toEqual(pending);
    }
    expect(turn.reserve).toBeUndefined();
    expect(turn.draining).toBeUndefined();
  });

  it("moves the single resource request ahead of the fourth geometry probe during a burst", () => {
    for (const size of [undefined, 32 * 1024 ** 2, 1200 * 128 * 1024 - 1]) {
      expect(planTurn(previous, 901, 902, 108, 1200, size))
        .toMatchObject({ next: 903, previews: true, exact: false, warm: undefined });
      expect(planTurn(previous, 901, 902, 133, 1200, size)?.previews).toBe(false);
    }
    expect(planTurn(previous, 901, 902, 108, 1200, bytes))
      .toMatchObject({ next: 903, previews: true, exact: false, warm: { probe: 906, page: 908 } });
    expect(planTurn({ ...previous, next: 900 }, 901, 900, 109, 1200, bytes)?.warm)
      .toEqual({ probe: 896, page: 894 });
  });

  it("does not overrun the book when geometry fits but the burst resource is outside", () => {
    for (const [from,to] of [[1194,1195],[7,6]] as const) {
      const prior = { ...previous, next: to };
      expect(planTurn(prior, from, to, 108, 1200, bytes)?.warm).toBeUndefined();
      expect(planTurn(prior, from, to, 133, 1200, bytes)?.warm?.page).toBe(to + 4 * (to - from));
    }
  });

  it("retains exact next-page work at repeat speed and resets after pauses or reversals", () => {
    expect(planTurn({ ...previous, misses: 1 }, 901, 902, 133, 1200, bytes))
      .toMatchObject({ previews: false, exact: true, warm: undefined });
    expect(planTurn(previous, 901, 902, 133, 1200, bytes))
      .toMatchObject({ previews: true, exact: true, warm: { probe: 906, page: 906 } });
    for (const plan of [planTurn(previous, 901, 902, 150, 1200, bytes),
      planTurn(previous, 901, 900, 108, 1200, bytes)]) {
      expect(plan).toMatchObject({ previews: false, exact: true, misses: 0, warm: undefined });
    }
  });

  it("never follows a seek, a duplicate step, or a resource outside the book", () => {
    for (const [a,b] of [[901,901],[901,1000],[2,1],[1199,1200]] as const) {
      expect(planTurn(previous,a,b,108,1200,bytes)).toBeUndefined();
    }
    expect(planTurn({ ...previous, next: 1198 },1197,1198,108,1200,bytes))
      .toMatchObject({ next: 1199, previews: true, warm: undefined });
  });
});
