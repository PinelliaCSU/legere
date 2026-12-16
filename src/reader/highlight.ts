// 高亮层（D21）：普通命中 = --lg-hit-bg；当前命中 = --lg-hit-active-bg + 1px 描边。
// 只画框，不放文本（否则会被复制进选择内容，M08 Prompt 第 24 条）。

import type { TextContentHandle } from "../pdf-engine/types";
import { itemsInRange } from "../pdf-engine";

export interface HighlightRect {
  left: number;
  top: number;
  width: number;
  height: number;
  angle?: number;
}

/// 把字符区间换算成页面内的矩形（可能多个：跨行/跨 item）。
export function rectsForRanges(
  content: TextContentHandle,
  ranges: [number, number][],
  scale: number,
  pageHeightPt: number,
): HighlightRect[] {
  const rects: HighlightRect[] = [];
  for (const [start, end] of ranges) {
    for (const part of itemsInRange(content, start, end)) {
      const { item, from, to } = part;
      const charWidth = item.str.length > 0 ? item.width / item.str.length : 0;
      const angle = item.angle ?? 0;
      rects.push({
        angle,
        left: (item.x + Math.cos(angle) * from * charWidth) * scale,
        top: (pageHeightPt - item.y - item.height + Math.sin(angle) * from * charWidth) * scale,
        width: Math.max((to - from) * charWidth, 1) * scale,
        height: Math.max(item.height, 1) * scale,
      });
    }
  }
  return rects;
}

/// Build once per result page. A wrapped match can own several rectangles.
/// Enter updates the old and new occurrence without rebuilding other boxes.
export function mountHighlights(
  host: HTMLElement,
  content: TextContentHandle,
  ranges: [number, number][],
  scale: number,
  pageHeightPt: number,
) {
  const layer = document.createElement("div");
  layer.className = "lg-highlight-layer";
  layer.setAttribute("aria-hidden", "true");
  layer.style.position = "absolute";
  layer.style.inset = "0";
  layer.style.pointerEvents = "none";

  const groups = ranges.map(range => {
    const boxes: HTMLDivElement[] = [];
    for (const rect of rectsForRanges(content, [range], scale, pageHeightPt)) {
      const box = document.createElement("div");
      box.style.position = "absolute";
      box.style.left = `${rect.left}px`;
      box.style.top = `${rect.top}px`;
      box.style.width = `${rect.width}px`;
      box.style.height = `${rect.height}px`;
      box.style.transformOrigin = "left bottom";
      if (rect.angle) box.style.transform = "rotate(" + rect.angle + "rad)";
      boxes.push(box);
      layer.appendChild(box);
    }
    return boxes;
  });

  host.appendChild(layer);
  let active = -1;
  return {
    activate(index: number) {
      if (active !== index) {
        for (const box of groups[active] ?? []) delete box.dataset.activeHit;
        for (const box of groups[index] ?? []) box.dataset.activeHit = "";
        active = index;
      }
      return groups[index]?.map(box => box.getBoundingClientRect()) ?? [];
    },
    destroy() { layer.remove(); },
  };
}
