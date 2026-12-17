// 普通命中为透明底色，当前命中另带 1px 描边。高亮层不含文本，
// 复制、选择与搜索坐标始终使用原文的 UTF-16 偏移。
import type { TextContentHandle } from "../pdf-engine/types";
import { itemsInRange } from "../pdf-engine";
import { visitRanges, type PackedRanges } from "./search/packed-hits";

export interface HighlightRect {
  left: number;
  top: number;
  width: number;
  height: number;
  angle?: number;
}

function visitRects(
  content: TextContentHandle, start: number, end: number, scale: number, pageHeightPt: number,
  visit: (rect: HighlightRect) => void,
) {
  for (const { item, from, to } of itemsInRange(content, start, end)) {
    const charWidth = item.str.length > 0 ? item.width / item.str.length : 0;
    const angle = item.angle ?? 0;
    visit({
      angle,
      left: (item.x + Math.cos(angle) * from * charWidth) * scale,
      top: (pageHeightPt - item.y - item.height + Math.sin(angle) * from * charWidth) * scale,
      width: Math.max((to - from) * charWidth, 1) * scale,
      height: Math.max(item.height, 1) * scale,
    });
  }
}

export function rectsForRanges(
  content: TextContentHandle,
  ranges: [number, number][],
  scale: number,
  pageHeightPt: number,
): HighlightRect[] {
  const rects: HighlightRect[] = [];
  for (const [start, end] of ranges) {
    visitRects(content, start, end, scale, pageHeightPt, rect => rects.push(rect));
  }
  return rects;
}

function makeBox(rect: HighlightRect): HTMLDivElement {
  const box = document.createElement("div");
  box.style.position = "absolute";
  box.style.left = rect.left + "px";
  box.style.top = rect.top + "px";
  box.style.width = rect.width + "px";
  box.style.height = rect.height + "px";
  box.style.transformOrigin = "left bottom";
  if (rect.angle) box.style.transform = "rotate(" + rect.angle + "rad)";
  return box;
}

// Small pages retain each box across cursor changes. Keep supporting
// callers that pass uncompressed start/end pairs.
function ordinary(
  layer: HTMLElement, content: TextContentHandle, ranges: PackedRanges | [number, number][],
  scale: number, pageHeightPt: number,
) {
  const groups: HTMLDivElement[][] = [];
  const add = (start: number, end: number) => {
    const boxes: HTMLDivElement[] = [];
    visitRects(content, start, end, scale, pageHeightPt, rect => {
      const box = makeBox(rect);
      boxes.push(box);
      layer.appendChild(box);
    });
    groups.push(boxes);
  };
  if (Array.isArray(ranges)) {
    for (const [start, end] of ranges) add(start, end);
  } else {
    visitRanges(ranges, 0, ranges.length, 0, add);
  }

  let active = -1;
  return (index: number) => {
    if (active !== index) {
      for (const box of groups[active] ?? []) delete box.dataset.activeHit;
      for (const box of groups[index] ?? []) box.dataset.activeHit = "";
      active = index;
    }
    return groups[index]?.map(box => box.getBoundingClientRect()) ?? [];
  };
}

const DENSE_MIN = 1024;
const BLOCK = 128;
const SVG = "http://www.w3.org/2000/svg";

function passiveLayer() {
  const svg = document.createElementNS(SVG, "svg");
  svg.style.position = "absolute";
  svg.style.inset = "0";
  svg.style.width = svg.style.height = "100%";
  svg.style.overflow = "visible";
  return svg;
}

// A path paints its entire area just once. Only group rectangles that
// advance left-to-right within a row, or start below every previous box.
// Separate paths retain the original alpha at overlaps. Rotated text and
// the active occurrence keep their CSS boxes in the original paint order.
function drawBlock(
  content: TextContentHandle, ranges: PackedRanges, first: number, previous: number,
  scale: number, pageHeightPt: number, active = -1,
) {
  const nodes: Element[] = [];
  const boxes: HTMLDivElement[] = [];
  let svg: SVGSVGElement | undefined;
  let path = "", top = 0, right = 0, bottom = -Infinity;
  function flush() {
    if (!path) return;
    if (!svg) {
      svg = passiveLayer();
      nodes.push(svg);
    }
    const shape = document.createElementNS(SVG, "path");
    shape.setAttribute("d", path);
    svg.appendChild(shape);
    path = "";
    bottom = -Infinity;
  }
  const last = visitRanges(ranges, first, first + BLOCK, previous, (start, end, index) => {
    visitRects(content, start, end, scale, pageHeightPt, rect => {
      if (index === active || rect.angle) {
        flush();
        svg = undefined;
        const box = makeBox(rect);
        if (index === active) {
          box.dataset.activeHit = "";
          boxes.push(box);
        }
        nodes.push(box);
        return;
      }
      // Compare at SVG's coordinate precision. Adjacent glyphs may differ
      // by a double-precision rounding error after width / length.
      if (rect.top < bottom && (rect.top !== top || Math.fround(rect.left) < Math.fround(right))) flush();
      top = rect.top;
      right = rect.left + rect.width;
      const edge = rect.top + rect.height;
      bottom = Math.max(bottom, edge);
      path += "M" + rect.left + " " + top + "H" + right + "V" + edge + "H" + rect.left + "Z";
    });
  });
  flush();
  return { nodes, boxes, last };
}

function replaceNodes(before: Element[], after: Element[]) {
  // A range consisting entirely of virtual line breaks may have no ink.
  // Never spread an unbounded number of fragments into a DOM call.
  const first = before[0];
  if (!first) return;
  for (const node of after) first.before(node);
  for (const node of before) node.remove();
}

function dense(
  layer: HTMLElement, content: TextContentHandle, ranges: PackedRanges,
  scale: number, pageHeightPt: number,
) {
  const blocks: { previous: number; nodes: Element[] }[] = [];
  let previous = 0;
  for (let first = 0; first < ranges.length; first += BLOCK) {
    const { nodes, last } = drawBlock(content, ranges, first, previous, scale, pageHeightPt);
    blocks.push({ previous, nodes });
    for (const node of nodes) layer.appendChild(node);
    previous = last;
  }

  // Keep exactly one passive block detached while its selected version is
  // visible. Crossing a boundary restores it without rebuilding the page.
  let focus: { index: number; block: number; nodes: Element[]; boxes: HTMLDivElement[] } | undefined;
  return (index: number) => {
    if (focus?.index !== index) {
      const block = Math.floor(index / BLOCK);
      if (focus && focus.block !== block) {
        replaceNodes(focus.nodes, blocks[focus.block]!.nodes);
        focus = undefined;
      }
      const current = blocks[block];
      if (current) {
        const { nodes, boxes } = drawBlock(content, ranges, block * BLOCK, current.previous, scale, pageHeightPt, index);
        replaceNodes(focus?.nodes ?? current.nodes, nodes);
        focus = { index, block, nodes, boxes };
      }
    }
    return focus?.boxes.map(box => box.getBoundingClientRect()) ?? [];
  };
}

export function mountHighlights(
  host: HTMLElement,
  content: TextContentHandle,
  ranges: PackedRanges | [number, number][],
  scale: number,
  pageHeightPt: number,
) {
  const layer = document.createElement("div");
  layer.className = "lg-highlight-layer";
  layer.setAttribute("aria-hidden", "true");
  layer.style.position = "absolute";
  layer.style.inset = "0";
  layer.style.pointerEvents = "none";

  const activate = !Array.isArray(ranges) && ranges.length >= DENSE_MIN
    ? dense(layer, content, ranges, scale, pageHeightPt)
    : ordinary(layer, content, ranges, scale, pageHeightPt);
  host.appendChild(layer);
  return { activate, destroy() { layer.remove(); } };
}
