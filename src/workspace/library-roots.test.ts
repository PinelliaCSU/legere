import { describe, expect, it } from "vitest";

import {
  documentLocation, normalizeRootName, normalizeRootPathInput, rootLabel, rootNameError, rootRemoveBody, rootReplaceBody,
} from "./library-roots";

describe("文献库显示名（R22：只改名字）", () => {
  it("trim 后为空视为没填", () => {
    expect(normalizeRootName("   ")).toBeNull();
    expect(normalizeRootName("  我的库 ")).toBe("我的库");
  });

  it("空名与超长名被拦下，正常名通过", () => {
    expect(rootNameError("   ")).toBe("文献库名称不能为空");
    expect(rootNameError("a".repeat(121))).toContain("过长");
    expect(rootNameError("  正常名字 ")).toBeNull();
  });

  it("显示名为空时回退到路径末段（库根可能被手工改坏）", () => {
    expect(rootLabel({ displayName: "书库", path: "D:/Papers" })).toBe("书库");
    expect(rootLabel({ displayName: "   ", path: "D:/Papers/" })).toBe("Papers");
    expect(rootLabel({ displayName: "", path: "C:\\Books\\" })).toBe("Books");
  });
});

describe("文献库替换（R23：换文件夹，旧文献消失）", () => {
  it("路径只做 trim，绝对化交给后端 ensure_root_dir", () => {
    expect(normalizeRootPathInput("   ")).toBeNull();
    expect(normalizeRootPathInput("  D:\\Papers  ")).toBe("D:\\Papers");
  });

  it("确认正文必须说清三件事：旧记录删除、磁盘文件不动、会自动扫描", () => {
    const text = rootReplaceBody("我的库");
    expect(text).toContain("我的库");
    expect(text).toContain("文献记录会被全部删除");
    expect(text).toContain("磁盘上的原文件不会被删除");
    expect(text).toContain("自动扫描");
    expect(text).toContain("选择原文件夹会保留现有记录");
  });

  it("替换和移除都明确说明书签和进度会被删除，磁盘文件保留", () => {
    for (const text of [rootReplaceBody("我的库"), rootRemoveBody("我的库")]) {
      expect(text).toContain("我的库");
      expect(text).toContain("删除");
      expect(text).toContain("书签和阅读进度");
      expect(text).toContain("磁盘上的原文件不会被删除");
    }
    expect(rootRemoveBody("我的库")).toContain("重新添加文件夹无法恢复");
  });

  it("跨库同名同路径的结果能通过库路径区分，等待根目录时可通过编号区分", () => {
    const roots = new Map([
      [1, { displayName: "资料", path: "D:/Papers/" }],
      [2, { displayName: "资料", path: "E:/Papers" }],
    ]);
    const relPath = "History/record.pdf";
    expect(documentLocation(roots, { libraryRootId: 1, relPath })).toBe("资料 · D:/Papers/History/record.pdf");
    expect(documentLocation(roots, { libraryRootId: 2, relPath })).toBe("资料 · E:/Papers/History/record.pdf");
    expect(documentLocation(roots, { libraryRootId: 3, relPath })).toBe("文献库 #3 · History/record.pdf");
  });
});
