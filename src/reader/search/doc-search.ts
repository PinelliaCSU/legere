// M08 · 当前文献内搜索（docs/03 M08）。
//
// 与库级检索的区别：这里是**字面量子串匹配**（中文不分词），因为读者在找「页面上看到的字」；
// 分词匹配只适用于库级召回。

import { BoundedLru } from "../../render/lru";
import type { TextContentHandle } from "../../pdf-engine/types";

export interface DocSearchHit {
  pageNo: number;
  /// 页内字符区间（左闭右开，基于 TextContentHandle.text）。
  ranges: [number, number][];
  /// 命中上下文（用于结果列表一行展示）。
  snippet: string;
}

const SNIPPET_RADIUS = 18;

const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]$/u;
const softHyphen = "\u00ad";

// Every output UTF-16 unit points back to the original PDF.js text.
// A discretionary hyphen can match either a typed hyphen or no character.
function fold(input: string) {
  // Most normalized UTF-16 offsets equal the originals. Store only changes in the two deltas.
  const shifts: { at: number; startDelta: number; endDelta: number }[] = [];
  // No normalization offset can change on these runs. Handle ordinary
  // unbroken words in the engine while retaining the UTF-16 map for all
  // whitespace, discretionary breaks, surrogate pairs and case expansions.
  if (input.charCodeAt(0) >= 0x3400 && /^[\u3400-\u9fff]+$/u.test(input)) return { text: input, shifts };
  if (/^[\x21-\x7e\u3400-\u9fff]+$/u.test(input)) return { text: input.toLowerCase(), shifts };
  // Reading the end of a growing concatenated string at each wrap can
  // repeatedly flatten the entire page. Keep runs separate until the end.
  const parts: string[] = [];
  let length = 0;
  let startDelta = 0;
  let endDelta = 0;
  for (const token of input.matchAll(/[\x21-\x7e\u00ad\u2010\u3400-\u9fff]+|\s+|./gsu)) {
    const start = token.index;
    const raw = token[0];
    const end = start + raw.length;
    const code = raw.codePointAt(0)!;
    let value = raw;
    if (/^\s/u.test(raw)) {
      value = " ";
      if (/[\r\n]/.test(raw)) {
        const tail = parts.slice(-3).join("").slice(-3);
        const previous = tail.at(-1) ?? "";
        if (/[-‐]/u.test(previous) && /\p{L}$/u.test(tail.slice(0, -1)) && /^\p{L}/u.test(input.slice(end, end + 2))) {
          parts[parts.length - 1] = parts.at(-1)!.slice(0, -1) + softHyphen;
          continue;
        }
        if (previous === softHyphen || (cjk.test(tail) && cjk.test(String.fromCodePoint(input.codePointAt(end) ?? 0)))) {
          continue;
        }
      }
    } else {
      value = (code >= 0xff01 && code <= 0xff5e ? String.fromCodePoint(code - 0xfee0) : raw).toLowerCase();
    }
    // A simple run has one constant offset. Each unit of a surrogate pair
    // or case expansion must still map to the entire original character.
    const direct = code <= 0xffff && raw.length === value.length;
    for (let i = 0; i < (direct ? 1 : value.length); i++) {
      const at = length + i;
      const nextEnd = direct ? start - at : end - at - 1;
      if (start - at !== startDelta || nextEnd !== endDelta) {
        startDelta = start - at;
        endDelta = nextEnd;
        shifts.push({ at, startDelta, endDelta });
      }
    }
    parts.push(value);
    length += value.length;
  }
  return { text: parts.join(""), shifts };
}

type SearchText = ReturnType<typeof fold>;

export function createSearchTextCache() {
  return new BoundedLru<SearchText>(8 * 1024 * 1024);
}

function originalOffset(page: SearchText, at: number, end: boolean): number {
  let low = 0;
  let high = page.shifts.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (page.shifts[mid]!.at <= at) low = mid + 1;
    else high = mid;
  }
  const shift = page.shifts[low - 1];
  return end ? at + 1 + (shift?.endDelta ?? 0) : at + (shift?.startDelta ?? 0);
}

export function normalizeForKey(input: string): string {
  return fold(input).text.replaceAll(softHyphen, "");
}

export function findInPage(text: string, query: string): [number, number][] {
  const needle = normalizeForKey(query.trim());
  return needle ? matchPage(fold(text), needle) : [];
}

function matchPage(page: SearchText, needle: string): [number, number][] {
  if (!needle || needle.length > page.text.length) return [];
  const ranges: [number, number][] = [];
  const emit = (first: number, last: number) => {
    ranges.push([originalOffset(page, first, false), originalOffset(page, last, true)]);
  };
  let next = page.text.indexOf(softHyphen);
  const dash = next < 0 ? -1 : needle.search(/[-‐]/);
  if (dash >= 0) {
    // Before the first possible dash there is no discretionary break to
    // skip, so only the preceding 'dash' units can still start a match.
    const first = Math.max(0, page.text.search(/[-‐\u00ad]/) - dash);
    if (page.text.length - first >= needle.length) matchTypedHyphens(page.text, needle, first, emit);
    return ranges;
  }
  // No typed dash: omit discretionary breaks and advance the source cursor
  // only on hits. Neither the joined string nor a second offset map is cached.
  if (needle.length === 1) next = -1;
  const text = next < 0 ? page.text : page.text.replaceAll(softHyphen, "");
  let skipped = 0;
  const restore = (at: number) => {
    while (next >= 0 && next <= at + skipped) {
      skipped++;
      next = page.text.indexOf(softHyphen, next + 1);
    }
    return at + skipped;
  };
  for (let from = 0; from < text.length;) {
    const start = text.indexOf(needle, from);
    if (start < 0) break;
    from = start + needle.length;
    emit(restore(start), restore(from - 1));
  }
  return ranges;
}

// Shift-And with a special transition for a discretionary break. Bit j
// means a prefix of j UTF-16 units is active. A soft hyphen advances a
// prefix expecting either dash, otherwise it keeps that prefix in place.
// This preserves greedy dash consumption without restarting at every overlap.
function matchTypedHyphens(text: string, needle: string, first: number, emit: (first: number, last: number) => void) {
  // A long phrase can span many 32-bit blocks. After removing all dashes
  // its remaining characters must be contiguous, and the earliest such
  // offset cannot exceed the source offset of any real match.
  if (needle.length >= 32) {
    const lower = text.replace(/[-‐\u00ad]/g, "").indexOf(needle.replace(/[-‐]/g, ""));
    if (lower < 0) return;
    first = Math.max(first, lower);
  }
  const masks = Array.from({ length: (needle.length >>> 5) + 1 }, () => new Map<string, number>());
  let literals = 0, leading = 0;
  for (let j = 0; j < needle.length; j++) {
    const c = needle[j]!, mask = masks[j >>> 5]!, bit = 1 << (j & 31);
    mask.set(c, (mask.get(c) ?? 0) | bit);
    if (c === "-" || c === "‐") {
      mask.set(softHyphen, (mask.get(softHyphen) ?? 0) | bit);
      if (!literals) leading++;
    } else literals++;
  }
  const states = new Uint32Array(masks.length);
  const active = (j: number) => states[j >>> 5]! & (1 << (j & 31));
  // Every match consumes exactly 'literals' non-dash units. Remember their
  // candidate starts, including the earliest valid run of leading dashes.
  const starts = new Uint32Array(literals);
  let slot = 0, head = -1, high = 0;
  states[0] = 1;
  for (let i = first; i < text.length; i++) {
    const c = text[i]!, soft = c === softHyphen;
    let carry = 1;
    for (let b = 0; b <= high; b++) {
      const state = states[b]!;
      const advance = state & (masks[b]!.get(c) ?? 0);
      states[b] = (advance << 1) | carry | (soft ? state ^ advance : 0);
      carry = advance >>> 31;
    }
    if (carry) states[++high] = carry;
    while (high && !states[high]) high--;
    if (soft || c === "-" || c === "‐") {
      if (leading && (!soft || head < 0)) head = active(leading) ? i + 1 - leading : -1;
    } else if (literals) {
      starts[slot] = leading ? head : i;
      slot = (slot + 1) % literals;
      head = -1;
    }
    if (active(needle.length)) {
      emit(literals ? starts[slot]! : i + 1 - needle.length, i);
      states.fill(0);
      states[0] = 1;
      high = 0;
      head = -1;
    }
  }
}

// Match offsets are UTF-16 positions. Keep them unchanged and adjust just
// the display boundaries when a cut would split a surrogate pair.
function splitsPair(text: string, at: number): boolean {
  const left = text.charCodeAt(at - 1);
  const right = text.charCodeAt(at);
  return left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff;
}

export function snippetPreview(text: string): string {
  const limit = 40;
  if (text.length <= limit) return text;
  return text.slice(0, splitsPair(text, limit) ? limit - 1 : limit);
}

// Use the offsets in the original PDF text. Searching the excerpt a second
// time would lose matches spanning lines, ligatures or discretionary hyphens.
export function resultExcerpt(text: string, start: number, end: number) {
  let from = Math.max(0, start - 14);
  let to = Math.min(text.length, end + 28);
  if (splitsPair(text, from)) from--;
  if (splitsPair(text, to)) to++;
  const clean = (part: string) => part.replaceAll("\u00ad", "").replace(/\s+/g, " ");
  const match = snippetPreview(text.slice(start, end));
  return {
    before: (from ? "…" : "") + clean(text.slice(from, start)),
    match: clean(match),
    after: match.length < end - start ? "…" : clean(text.slice(end, to)) + (to < text.length ? "…" : ""),
  };
}

/// 取命中附近的一行上下文。
export function snippetAt(text: string, start: number, end: number): string {
  let from = Math.max(0, start - SNIPPET_RADIUS);
  let to = Math.min(text.length, end + SNIPPET_RADIUS);
  if (splitsPair(text, from)) from--;
  if (splitsPair(text, to)) to++;
  const head = from > 0 ? "…" : "";
  const tail = to < text.length ? "…" : "";
  return head + text.slice(from, to).replace(/[\r\n]+/g, " ") + tail;
}

/// 逐页搜索（页数上限由调用方控制，避免一次性扫完超大文档）。
export function searchPages(
  pages: { pageNo: number; content: TextContentHandle }[],
  query: string,
): DocSearchHit[] {
  const hits: DocSearchHit[] = [];
  for (const page of pages) {
    const ranges = findInPage(page.content.text, query);
    if (ranges.length === 0) continue;
    const first = ranges[0];
    hits.push({
      pageNo: page.pageNo,
      ranges,
      snippet: first === undefined ? "" : snippetAt(page.content.text, first[0], first[1]),
    });
  }
  return hits;
}

export interface SearchCursor {
  pageNo: number;
  rangeIndex: number;
}

// Both the in-progress scan and the completed list are in circular document order.
export function stepOccurrence(
  pages: readonly { pageNo: number; ranges: { length: number } }[], cursor: SearchCursor, delta: 1 | -1,
): SearchCursor {
  const pageIndex = pages.findIndex((page) => page.pageNo === cursor.pageNo);
  const page = pages[pageIndex]!;
  const index = cursor.rangeIndex + delta;
  if (index >= 0 && index < page.ranges.length) return { pageNo: page.pageNo, rangeIndex: index };
  const next = pages[(pageIndex + delta + pages.length) % pages.length]!;
  return { pageNo: next.pageNo, rangeIndex: delta === 1 ? 0 : next.ranges.length - 1 };
}

export interface SearchOrigin {
  pageNo: number;
  // PDF text coordinates run upwards. A baseline below this edge is visible or ahead.
  topY: number;
}

export async function* scanFromOrigin(
  pageCount: number,
  origin: SearchOrigin,
  query: string,
  read: (pageNo: number) => Promise<TextContentHandle>,
  cancelled: () => boolean,
  cache?: ReturnType<typeof createSearchTextCache>,
  snippetLimit = Infinity,
) {
  const needle = normalizeForKey(query.trim());
  if (!needle) return;
  let yieldedAt = performance.now();
  let hitPages = 0;
  for (let offset = 0; offset < pageCount && !cancelled(); offset++) {
    // Cached reads resolve in microtasks. Give painting and cancellation a turn, even on misses.
    if (performance.now() - yieldedAt >= 16) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (cancelled()) return;
      yieldedAt = performance.now();
    }
    const pageNo = (origin.pageNo - 1 + offset) % pageCount + 1;
    let indexed = cache?.get(pageNo);
    let content: TextContentHandle | undefined;
    if (!indexed) {
      content = await read(pageNo);
      if (cancelled()) return;
      indexed = fold(content.text);
      const bytes = 128 + indexed.text.length * 2 + indexed.shifts.length * 64;
      // A circular scan touches every page once. Admitting every miss into a full
      // LRU evicts pages just before the next scan reaches them. Keep a stable
      // subset for this document. Oversized pages and overflow still get matched.
      if (cache && cache.used + bytes <= cache.budgetBytes) {
        cache.set(pageNo, indexed, bytes);
      }
    }
    const ranges = matchPage(indexed, needle);
    if (!ranges[0]) continue;
    // The result strip shows only the first few hits. Cached matches beyond
    // it still participate in navigation, without rereading their PDF text.
    const showSnippet = hitPages++ < snippetLimit;
    if (showSnippet || offset === 0) content ??= await read(pageNo);
    if (cancelled()) return;
    const page = { pageNo, ranges, snippet: showSnippet ? snippetAt(content!.text, ...ranges[0]) : "" };

    let firstAhead = 0;
    if (offset === 0) {
      const { items, itemStarts } = content!;
      let item = 0;
      firstAhead = page.ranges.findIndex(([, end]) => {
        while (item + 1 < items.length && itemStarts[item + 1]! < end) item++;
        return (items[item]?.y ?? 0) <= origin.topY;
      });
    }
    yield { page, firstAhead };
  }
}
