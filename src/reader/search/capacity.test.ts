import { expect, it } from "vitest";
import { createSearchTextCache, scanFromOrigin } from "./doc-search";

const body = "黑格尔导论与精神现象学的文本理解".repeat(220).slice(0,3000);

it.each([[1300, 0], [1500, 132]] as const)("keeps the 8 MiB budget across rotating %i-page scans", async (count, second) => {
  const cache = createSearchTextCache();
  for (const [index, query] of ["未命中甲", "未命中乙", "未命中甲"].entries()) {
    let reads = 0;
    const read = async () => { reads++; return { text: body, items: [], itemStarts: [] }; };
    const hits = scanFromOrigin(count, { pageNo: index === 2 ? 900 : 1, topY: Infinity }, query, read, () => false, cache);
    expect((await hits.next()).done).toBe(true);
    expect(reads).toBe(index === 0 ? count : second);
    expect(cache.used).toBe((count - second) * 6128);
    expect(cache.used).toBeLessThanOrEqual(8 * 1024 ** 2);
  }
});

it("finds a match on a page larger than the whole cache, and does not cache a cancelled read", async () => {
  const cache = createSearchTextCache();
  const text = "甲".repeat(4 * 1024 ** 2) + "乙";
  const run = scanFromOrigin(1, {pageNo: 1, topY: Infinity}, "甲乙",
    async () => ({ text, items: [], itemStarts: [] }), () => false, cache);
  const hit = await run.next();
  expect(hit.value?.page.ranges).toEqual([[text.length-2,text.length]]);
  expect(cache.used).toBe(0);
  let stopped = false;
  const after = scanFromOrigin(1, {pageNo: 1, topY: Infinity}, "甲",
    async () => { stopped = true; return { text: body, items: [], itemStarts: [] }; }, () => stopped, cache);
  expect((await after.next()).done).toBe(true);
  expect(cache.used).toBe(0);
});
