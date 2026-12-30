import { describe, expect, it } from "vitest";

import { displayTitle } from "./title-clean";

describe("书名与文件名一致", () => {
  it.each([
    ["哲学研究.pdf", "哲学研究"],
    ["01_导论.PDF", "01_导论"],
    ["第2卷_讲义（高清版）(1).Pdf", "第2卷_讲义（高清版）(1)"],
    ["2024.  综述.pdf", "2024.  综述"],
    ["1984.pdf", "1984"],
    ["𠀀_Δと本 [copy].pdf", "𠀀_Δと本 [copy]"],
    ["archive.org.pdf", "archive.org"],
    ["讲义.pdf.pdf", "讲义.pdf"],
    ["v1.2 综述", "v1.2 综述"],
    ["文档.docx", "文档.docx"],
    ["学习笔记.TXT", "学习笔记"],
    ["笔记.pdf.txt", "笔记.pdf"],
    [".txt", ".txt"],
    ["README.MD", "README"],
    ["notes.pdf.md", "notes.pdf"],
    [".md", ".md"],
    [".pdf", ".pdf"],
    ["", "未命名文献"],
  ])("仅隐藏最后一个支持的扩展名 %s", (file, title) => {
    expect(displayTitle(file)).toBe(title);
  });
});
