import { expect, it, vi } from "vitest";
import type { TextContentHandle } from "../pdf-engine/types";
import { rectsForRanges } from "./highlight";

// The public engine also initializes the PDF.js worker. Geometry is pure.
vi.mock("../pdf-engine", () => import("../pdf-engine/text-content"));

const content: TextContentHandle = {
  text: "a🙂b\nCD\nEF",
  itemStarts: [0, 5, 8],
  items: [
    { str: "a🙂b", width: 24, x: 20, y: 160, height: 12, fontSize: 12 },
    { str: "CD", width: 8, x: 80, y: 120, height: 10, fontSize: 10, angle: Math.PI / 2 },
    { str: "EF", width: 1, x: 80, y: 120, height: 0, fontSize: 0 },
  ],
};

it("keeps the original UTF-16 range, wrapped geometry and order of repeated matches", () => {
  const rects = rectsForRanges(content, [[1, 6], [1, 3], [1, 3]], 1.5, 200);
  expect(rects).toEqual([
    { angle: 0, left: 39, top: 42, width: 27, height: 18 },
    { angle: Math.PI / 2, left: 120, top: 105, width: 6, height: 15 },
    { angle: 0, left: 39, top: 42, width: 18, height: 18 },
    { angle: 0, left: 39, top: 42, width: 18, height: 18 },
  ]);
});

it("skips inserted newlines and uses the baseline for partial rotated highlights", () => {
  expect(rectsForRanges(content, [[4, 5], [6, 7], [7, 8], [9, 10]], 2, 200)).toEqual([
    { angle: Math.PI / 2, left: 160, top: 148, width: 8, height: 20 },
    { angle: 0, left: 161, top: 160, width: 2, height: 2 },
  ]);
});
