import { expect, it } from "vitest";
import { MAX_DOM_HEIGHT, ScrollWindow } from "./scroll-window";

it("projects every page including both endpoints into the DOM window and preserves local wheel movement", () => {
  const total = 12000 * (842 * 4 + 12) - 12;
  const view = 860;
  const range = new ScrollWindow();
  let physical = 0;
  for (let n = 0; n < 12000; ++n) {
    const top = n * 3380;
    const height = range.project(total, top, view);
    physical = top - range.offset;
    if (height > MAX_DOM_HEIGHT || physical < 0 || physical + view > height) throw Error("unreachable page " + n);
    range.positioned(physical);
    if (range.read(physical + 96, height - view, view) !== top + 96) throw Error("nonlocal scroll " + n);
  }
  expect(range.read(0, MAX_DOM_HEIGHT-view,view)).toBe(0);
  expect(range.read(MAX_DOM_HEIGHT-view, MAX_DOM_HEIGHT-view, view)).toBe(total-view);
  expect(range.read((MAX_DOM_HEIGHT-view)/2, MAX_DOM_HEIGHT-view,view)).toBe((total-view)/2);
  expect(range.project(983, 0, view)).toBe(983);
  expect(range.offset).toBe(0);
  expect(range.overflow).toBe(0);
});
