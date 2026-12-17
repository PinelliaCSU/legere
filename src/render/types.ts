// Render Scheduler 类型（docs/05-api-contracts.md §7 的后半部分）。
// 与引擎类型分文件归属（契约 R18）：src/pdf-engine/types.ts 归 M05，本文件归 M06。

import type { TileBitmap } from "./tiles";
import type { DocumentHandle, PageGeometry, TextContentHandle } from "../pdf-engine/types";

export type PageState = "idle" | "queued" | "rendering" | "ready" | "error";

export interface PageRenderState {
  pageNo: number;
  state: PageState;
  canvas: HTMLCanvasElement | null;
  tiles: TileBitmap[];
  scale: number | null;
  error: { code: string; message: string } | null;
}

export type ReadMode = "continuous" | "single";

// Both turn strategies share the same three speculative raster positions.
export const BURST_PREVIEWS = 3;
export const PREVIEW_STRIDE = 6;
export type TurnPreview = WindowPage & { reserved?: true };

/** Only measured pages in the current layout window can reach the rasterizer. */
export interface WindowPage {
  pageNo: number;
  top: number;
  left: number;
  width: number;
  height: number;
  geometry: PageGeometry;
}

export type ViewportState = {
  pages: readonly WindowPage[];
  /** Measured neighbour in the last single-page step direction. Never a DOM slot. */
  turnPage?: WindowPage;
  /** During rapid stepping, a bounded pipeline of same-page preview rasters. */
  turnPreviews?: readonly TurnPreview[];
  /** Content coordinates, relative to .lg-pages, excluding the occluded top. */
  gesture?: boolean;
  onSettled?: (scale: number) => void;
  scale: number;
  scrollTop: number;
  scrollLeft?: number;
  pixelRatio?: number;
  viewportHeight: number;
  viewportWidth: number;
} & ({ mode: "continuous"; currentPage?: number } | { mode: "single"; currentPage: number });

export interface RenderBudget {
  maxConcurrent: number;
  cacheBytes: number;
  prefetchPages: number;
}

// 默认并发 3、位图预算 256 MiB。小页可预取相邻一页，压力下先让位给可见块。
export const DEFAULT_BUDGET: RenderBudget = {
  maxConcurrent: 3,
  cacheBytes: 268_435_456,
  prefetchPages: 1,
};

export interface RenderScheduler {
  setDocument(handle: DocumentHandle | null): void;
  setViewport(v: ViewportState): void;
  setBudget(b: Partial<RenderBudget>): void;
  getPageState(pageNo: number): PageRenderState | undefined;
  /** Has the planned preview finished and stayed resident? Does not touch its LRU age. */
  previewReady(pageNo: number): boolean;
  /// 单页失败后的显式重试（不做重试风暴：失败页默认不再自动入队）。
  retry(pageNo: number): void;
  subscribe(pageNo: number, cb: () => void): () => void;
  metrics(): { bitmapBytes: number; textBytes: number; textRunning: number; textQueued: number; inFlight: number; inFlightPixels: number; subscribers: number; protectedBytes: number; overBudget: boolean };
  dispose(): void;
  /// 取某页文本（v0.13 增补，docs/05 §7 修订）：渲染、文本层、文内搜索共用同一份
  /// 字节预算 LRU 与在途去重，调用方不得再自己走 getPage + getTextContent。
  getTextContent(pageNo: number, request?: TextRequest): Promise<TextContentHandle>;
  /// 批量预热文本（搜索扫描、空闲预取用）。并发受限，单页失败不抛出。
  prefetchText(pageNos: number[], opts?: TextPrefetchOptions): Promise<void>;
}

export interface TextRequest {
  /** Remove queued work or detach this consumer from an active shared extraction. */
  signal: AbortSignal;
  /** Page layers share normal capacity. Direct searches have a reserved slot. */
  layer?: boolean;
}

export interface TextPrefetchOptions {
  /// 并发上限，夹取到 [1, 4]。
  concurrency?: number;
  /// 返回 false 时尽快停下（切文档、关面板、用户继续滚动）。
  shouldContinue?: () => boolean;
}
