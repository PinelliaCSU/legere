import { describe, expect, it } from "vitest";

import { planTurn } from "./turns";

describe("single page turn prediction", () => {
  const bytes = 528 * 1024 ** 2;
  const previous = { ...planTurn(undefined, 900, 901, 100, 1200, bytes)!, misses: 2 };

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
