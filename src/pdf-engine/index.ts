// L3/L4 唯一允许的 import 入口：只导出契约类型与引擎工厂。
// 任何 pdfjs-dist 的具体类型都不得从本文件泄漏出去（docs/02 §2）。

import type { PdfEngine } from "./types";
import { PdfEngineError } from "./error-map";

export { PdfEngineError };

// Do not parse PDF.js while visiting the shelf, settings or library. The
// browser shares one module load across calls. A closed session must not
// claim a new worker when an earlier import finally becomes ready.
export const pdfEngine: PdfEngine = {
  async openDocument(source) {
    if (source.signal?.aborted) throw new PdfEngineError("E_CANCELED");
    const engine = await import("./engine");
    if (source.signal?.aborted) throw new PdfEngineError("E_CANCELED");
    return engine.pdfEngine.openDocument(source);
  },
};

export { buildTextContent, getItemRanges, itemsInRange, toTextItem } from "./text-content";
export type {
  DocumentHandle,
  OutlineNode,
  PageGeometry,
  PageHandle,
  PdfEngine,
  PdfMetadata,
  RenderRequest,
  RenderTaskHandle,
  TextContentHandle,
  TextItem,
} from "./types";
