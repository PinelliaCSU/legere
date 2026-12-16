import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { lastOffset, Pagination } from "./Pagination";

function render(total: number, offset: number, compact = false): string {
  return renderToStaticMarkup(<Pagination label="文献分页" total={total} offset={offset}
    limit={100} onPage={() => undefined} compact={compact} />);
}

describe("目录与文献分页", () => {
  it("不丢最后一本，整页倍数没有额外空白页", () => {
    expect([0, 100, 101, 2000, 2001].map(total => lastOffset(total, 100))).toEqual([0, 0, 100, 1900, 2000]);
    expect(render(100, 0)).toBe("");
    expect(render(2001, 2000)).toContain("21 / 21");
    expect(render(2001, 2000)).toMatch(/aria-label="末页" disabled/);
  });
  it("目录的紧凑布局仍允许来回检索", () => {
    const html = render(201, 100, true);
    expect(html).toContain("2 / 3");
    expect(html).toContain("上一页");
    expect(html).toContain("下一页");
    expect(html).not.toContain("disabled");
  });
});
