import { describe, expect, it } from "vitest";

import { createSearchTextCache, findInPage, normalizeForKey, resultExcerpt, scanFromOrigin, searchPages, snippetAt, snippetPreview, stepOccurrence } from "./doc-search";
import { buildTextContent } from "../../pdf-engine/text-content";
import type { TextItem } from "../../pdf-engine/types";

const item = (str: string): TextItem => ({ str, x: 0, y: 0, width: 10, height: 10, fontSize: 12 });

describe("resultExcerpt", () => {
  it("使用原文字形和选中处的区间，保留跨行命中", () => {
    const text = "理论与理\n论";
    expect(resultExcerpt(text, 3, 6)).toEqual({ before: "理论与", match: "理 论", after: "" });
    expect(resultExcerpt("re\u00adader", 0, 7).match).toBe("reader");
  });

  it("截取上下文时保留完整的扩展汉字", () => {
    const text = "首𠀀" + "前".repeat(13) + "理" + "后".repeat(27) + "𠀀末";
    const parts = resultExcerpt(text, 16, 17);
    expect(parts.before).toBe("…𠀀" + "前".repeat(13));
    expect(parts.after).toBe("后".repeat(27) + "𠀀…");
    expect(parts.match).toBe("理");
  });

  it("限制超长命中的展示长度", () => {
    const text = "文".repeat(39) + "𠀀结尾";
    const parts = resultExcerpt(text, 0, text.length);
    expect(parts.match).toBe("文".repeat(39));
    expect(parts.after).toBe("…");
  });
});

describe("normalizeForKey", () => {
  it("全角转半角且等长", () => {
    const input = "ＡＢＣ１２３";
    expect(normalizeForKey(input).length).toBe(input.length);
    expect(normalizeForKey(input)).toBe("abc123");
  });

  it("大小写折叠", () => {
    expect(normalizeForKey("Legere")).toBe("legere");
  });
});

describe("findInPage", () => {
  it("中文子串命中（不分词）", () => {
    const ranges = findInPage("中文分词的效果很好", "分词的效");
    expect(ranges).toEqual([[2, 6]]);
  });

  it("英文大小写不敏感", () => {
    expect(findInPage("Legere sample page", "SAMPLE")).toEqual([[7, 13]]);
  });

  it("多次出现都返回", () => {
    expect(findInPage("aa bb aa", "aa").length).toBe(2);
  });

  it("空查询返回空", () => {
    expect(findInPage("abc", "   ")).toEqual([]);
  });

  it("跨行命中（文本里含换行）", () => {
    const text = "第一行结尾\n第二行开头";
    const ranges = findInPage(text, "结尾\n第二");
    expect(ranges.length).toBe(1);
  });
});

describe("searchPages + snippet", () => {
  it("按页返回命中并带上下文", () => {
    const p1 = buildTextContent([item("Legere sample page")], [false]);
    const p2 = buildTextContent([item("another document")], [false]);
    const hits = searchPages([
      { pageNo: 1, content: p1 },
      { pageNo: 2, content: p2 },
    ], "legere");
    expect(hits.length).toBe(1);
    expect(hits[0]?.pageNo).toBe(1);
    expect(hits[0]?.snippet).toContain("Legere");
  });

  it("长文本上下文带省略号", () => {
    const long = "字".repeat(50) + "目标" + "字".repeat(50);
    const snip = snippetAt(long, 50, 52);
    expect(snip.startsWith("…") && snip.endsWith("…")).toBe(true);
    expect(snip.length).toBeLessThan(60);
  });

  it("摘要边缘保留完整的补充平面字符和 UTF-16 命中位置", () => {
    const sample = "𠀀" + "甲".repeat(17) + "X" + "乙".repeat(17) + "😀";
    expect(findInPage(sample, "X")).toEqual([[19, 20]]);
    expect(snippetAt(sample, 19, 20)).toBe(sample);
    expect(snippetAt("前" + sample + "后", 20, 21)).toBe("…" + sample + "…");
  });

  it("列表预览在字符中间遇到长度上限时向前收一位", () => {
    expect(snippetPreview("文".repeat(39) + "𠀀后")).toBe("文".repeat(39));
    expect(snippetPreview("文".repeat(38) + "𠀀后")).toBe("文".repeat(38) + "𠀀");
    expect(snippetPreview("短文")).toBe("短文");
  });
});

describe("PDF line wrapping", () => {
  it.each([
    ["甲乙  \r\n 丙丁", "乙丙", "乙  \r\n 丙"],
    ["two \n words", "two words", "two \n words"],
    ["multi-\ncolumn inter-\nnational", "multi-column international", "multi-\ncolumn inter-\nnational"],
    ["Ａ ﬁ inter\u00adnational", "international", "inter\u00adnational"],
    ["😀İＡＢＣ", "abc", "ＡＢＣ"],
  ])("maps %s back to the original UTF-16 range", (text, query, expected) => {
    expect(findInPage(text, query).map(([a, b]) => text.slice(a, b))).toEqual([expected]);
  });

  it("preserves ordinary hyphens, word boundaries and every occurrence", () => {
    expect(findInPage("well-known", "wellknown")).toEqual([]);
    expect(findInPage("two\nwords", "twowords")).toEqual([]);
    expect(findInPage("同".repeat(201), "同")).toHaveLength(201);
  });

  it.each([
    ["\u00adab\u00ad\u00adcd\u00ad", "abcd", [[1, 7]]],
    ["\u00adab\u00ad\u00adcd\u00ad", "ab‐cd", [[1, 7]]],
    ["\u00adab\u00ad\u00adcd\u00ad", "-ab-", [[0, 4]]],
    ["\u00ad\u00ad-ab", "-ab", [[2, 5]]],
    ["\u00ad\u00ad-ab", "--ab", [[1, 5]]],
    ["\u00ad\u00ad-ab", "---ab", [[0, 5]]],
    ["a\u00ad-b", "a-b", []], // The typed dash consumes the soft one first.
    ["a\u00ad-b", "a--b", [[0, 4]]],
    ["a‐b a-b a\u00adb", "a-b", [[4, 7], [8, 11]]],
    ["a‐b a-b a\u00adb", "a‐b", [[0, 3], [8, 11]]],
    ["😀İＡ－\r\n Ｂ ‐\nＣ", "a-b", [[3, 9]]],
    ["😀İＡ－\r\n Ｂ ‐\nＣ", "i\u0307ab", [[2, 9]]],
    ["😀𐐀-\n𐐀", "𐐨‐𐐨", [[2, 8]]],
    ["ΣΣ‐\nΣΣ", "σσσσ", [[0, 6]]], // Lowercase per code point, no final sigma.
    ["\u00ad\u00ad\u00ad\u00ad", "‐-", [[0, 2], [2, 4]]],
  ])("preserves exact source offsets for %s and %s", (text, query, ranges) => {
    expect(findInPage(text, query)).toEqual(ranges);
  });

  it("agrees with direct leftmost matching across discretionary and literal hyphens", () => {
    const soft = "\u00ad";
    // Independent reference operates directly on already folded UTF-16 units.
    function reference(text: string, query: string) {
      const ranges = [];
      for (let start = 0; start < text.length;) {
        let at = start, matched = 0;
        while (matched < query.length && at < text.length) {
          const c = text[at]!, expected = query[matched]!;
          if (c === expected || (c === soft && "-‐".includes(expected))) matched++;
          else if (c !== soft || !matched) break;
          at++;
        }
        if (matched === query.length) {
          ranges.push([start, at]);
          start = at;
        } else start++;
      }
      return ranges;
    }
    let seed = 1717;
    const random = (n: number) => (seed = Math.imul(seed, 1664525) + 1013904223 >>> 0) % n;
    const word = (n: number, chars: string) => Array.from({ length: n }, () => chars[random(chars.length)]).join("");
    for (const length of [1, 2, 3, 5, 31, 32, 33, 63, 64, 65, 127, 128, 129, 512]) {
      for (let trial = 0; trial < 40; trial++) {
        const query = word(length, trial % 3 ? "aaaab-‐" : "-‐");
        const hit = query.replace(/[-‐]/g, c => random(2) ? soft : c);
        const body = word(60, "aaab-‐" + soft);
        const text = soft + body + hit + soft + hit + body + query;
        expect(findInPage(text, query)).toEqual(reference(text, query));
      }
    }
  });
});

describe("occurrence navigation", () => {
  const page = buildTextContent([700, 400, 100].map(y => ({ ...item("hit"), y })), [true, true, false]);
  it("publishes the nearest match before reading the next page, then wraps", async () => {
    const reads: number[] = [];
    const stream = scanFromOrigin(3, { pageNo: 2, topY: 450 }, "hit", async n => {
      reads.push(n);
      return page;
    }, () => false);
    const first = await stream.next();
    expect(first.value?.firstAhead).toBe(1);
    expect(reads).toEqual([2]);
    const pages = [first.value!.page];
    for await (const result of stream) pages.push(result.page);
    expect(reads).toEqual([2, 3, 1]);
    expect(stepOccurrence(pages, { pageNo: 2, rangeIndex: 1 }, 1)).toEqual({ pageNo: 2, rangeIndex: 2 });
    expect(stepOccurrence(pages, { pageNo: 3, rangeIndex: 2 }, 1)).toEqual({ pageNo: 1, rangeIndex: 0 });
    expect(stepOccurrence(pages, { pageNo: 2, rangeIndex: 0 }, -1)).toEqual({ pageNo: 1, rangeIndex: 2 });
  });

  it("defers hits above the viewport and discards a cancelled pending read", async () => {
    let cancelled = false;
    const stream = scanFromOrigin(2, { pageNo: 2, topY: 0 }, "hit", async n => {
      if (n === 1) cancelled = true;
      return page;
    }, () => cancelled);
    expect((await stream.next()).value?.firstAhead).toBe(-1);
    expect((await stream.next()).done).toBe(true);
  });
});

it("reuses normalized text while retaining exact UTF-16 ranges for multiline highlights", async () => {
  const pages = [
    buildTextContent([item("😀İ Ａ inter-"), item("national"), item("中文"), item("术语")], [true, true, true, false]),
    buildTextContent([item("other page")], [false]),
  ];
  const cache = createSearchTextCache();
  const reads: number[] = [];
  for (const [query, original] of [["international", "inter-\nnational"], ["中文术语", "中文\n术语"]]) {
    reads.length = 0;
    const hits = [];
    for await (const { page } of scanFromOrigin(2, { pageNo: 1, topY: Infinity }, query!, async n => {
      reads.push(n);
      return pages[n - 1]!;
    }, () => false, cache)) hits.push(page);
    expect(hits).toHaveLength(1);
    const range = hits[0]!.ranges[0]!;
    expect(pages[0]!.text.slice(...range)).toBe(original);
    if (query === "中文术语") expect(reads).toEqual([1]);
  }
});

it("limits only snippets, preserving every rotated hit, occurrence and original UTF-16 offset", async () => {
  const pages = Array.from({ length: 104 }, (_, i) => buildTextContent(
    i % 4 === 0 ? [item("miss")] : [
      { ...item("😀A-\nB"), y: 600 }, { ...item("a\u00adb"), y: 100 },
    ], [true, false]));
  const cache = createSearchTextCache();
  async function scan(limit?: number) {
    const reads: number[] = [];
    const hits = [];
    for await (const hit of scanFromOrigin(pages.length, { pageNo: 94, topY: 200 }, "a-b", async n => {
      reads.push(n);
      return pages[n - 1]!;
    }, () => false, cache, limit)) hits.push(hit);
    return { reads, hits };
  }
  const cold = await scan(60);
  expect(cold.reads).toHaveLength(104);
  const used = cache.used;
  expect(cache.size).toBe(104);
  const full = await scan();
  const order = Array.from({ length: 104 }, (_, i) => (93 + i) % 104 + 1).filter(n => n % 4 !== 1);
  expect(full.reads).toEqual(order);
  expect(full.hits.map(hit => hit.page.pageNo)).toEqual(order);
  expect(full.hits[0]!.firstAhead).toBe(1);
  for (const { page } of full.hits) {
    expect(page.ranges).toEqual([[2, 6], [7, 10]]);
    expect(page.snippet).toBe("😀A- B a\u00adb");
  }
  for (const limit of [0, 1, 60, 78]) {
    const warm = await scan(limit);
    expect(warm.reads).toEqual(order.slice(0, Math.max(1, limit)));
    expect(warm.hits).toEqual(full.hits.map((hit, i) => i < limit ? hit : {
      ...hit, page: { ...hit.page, snippet: "" },
    }));
    if (limit === 60) expect(warm.hits).toEqual(cold.hits);
    expect(cache.used).toBe(used);
  }
});

it("still reads uncached pages beyond the snippet limit and never admits overflow pages", async () => {
  const cache = createSearchTextCache();
  cache.budgetBytes = 134; // Exactly one three-unit page with no offset changes.
  const reads: number[] = [];
  const read = async (n: number) => {
    reads.push(n);
    return buildTextContent([item(n === 1 ? "xyz" : "a\u00adb")], [false]);
  };
  const scan = (pageNo: number) => scanFromOrigin(4, { pageNo, topY: Infinity }, "ab", read, () => false, cache, 0);
  for await (const _ of scan(2)) { /* Admit only the starting page. */ }
  expect(reads).toEqual([2, 3, 4, 1]);
  reads.length = 0;
  const hits = [];
  for await (const { page } of scan(1)) hits.push(page);
  expect(reads).toEqual([1, 3, 4]);
  expect(hits).toEqual([2, 3, 4].map(pageNo => ({ pageNo, ranges: [[0, 3]], snippet: "" })));
  expect(cache.keys()).toEqual([2]);
  expect(cache.used).toBe(134);
});
