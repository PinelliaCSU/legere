import { describe, expect, it } from "vitest";

import { planTurn } from "./turns";

describe("single page turn prediction", () => {
  const bytes = 528 * 1024 ** 2;
  const previous = { ...planTurn(undefined, 900, 901, 100, 1200, bytes)!, misses: 2 };

  it("warms the fourth measured page only for a sustained, byte-dense turn", () => {
    for (const size of [undefined, 32 * 1024 ** 2, 1200 * 128 * 1024 - 1]) {
      expect(planTurn(previous, 901, 902, 108, 1200, size))
        .toMatchObject({ next: 903, previews: true, exact: false, warm: undefined });
      expect(planTurn(previous, 901, 902, 133, 1200, size)?.previews).toBe(false);
    }
    expect(planTurn(previous, 901, 902, 108, 1200, bytes))
      .toMatchObject({ next: 903, previews: true, exact: false, warm: 906 });
    expect(planTurn({ ...previous, next: 900 }, 901, 900, 109, 1200, bytes)?.warm).toBe(896);
  });

  it("retains exact next-page work at repeat speed and resets after pauses or reversals", () => {
    expect(planTurn({ ...previous, misses: 1 }, 901, 902, 133, 1200, bytes))
      .toMatchObject({ previews: false, exact: true, warm: undefined });
    expect(planTurn(previous, 901, 902, 133, 1200, bytes))
      .toMatchObject({ previews: true, exact: true, warm: 906 });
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
