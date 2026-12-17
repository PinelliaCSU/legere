import { expect, it, vi } from "vitest";
import { pdfEngine, PdfEngineError } from "./index";

const mock = vi.hoisted(() => ({ evaluating: vi.fn(), openDocument: vi.fn() }));
vi.mock("./engine", () => {
  mock.evaluating();
  return { pdfEngine: { openDocument: mock.openDocument } };
});

it("loads the parser on demand and checks cancellation on both sides of import", async () => {
  const request = { url: "sample", docId: 12 };
  const before = new AbortController();
  before.abort();
  await expect(pdfEngine.openDocument({ ...request, signal: before.signal }))
    .rejects.toEqual(expect.objectContaining({ code: "E_CANCELED" }));
  expect(mock.evaluating).not.toHaveBeenCalled();
  const during = new AbortController();
  const interrupted = pdfEngine.openDocument({ ...request, signal: during.signal });
  during.abort();
  await expect(interrupted).rejects.toBeInstanceOf(PdfEngineError);
  await expect(interrupted).rejects.toMatchObject({ code: "E_CANCELED" });
  expect(mock.openDocument).not.toHaveBeenCalled();
  const doc = { docId: 12 };
  mock.openDocument.mockResolvedValue(doc);
  expect(await pdfEngine.openDocument(request)).toBe(doc);
  expect(mock.openDocument).toHaveBeenCalledExactlyOnceWith(request);
  expect(mock.evaluating).toHaveBeenCalledTimes(1);
});
