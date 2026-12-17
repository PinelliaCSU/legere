import { describe, expect, it } from "vitest";
import { pauseControl, statusText } from "./IndexStatus";

describe("工作区状态栏", () => {
  const error = "添加失败：E_INVALID_ARG — 路径重叠";

  it("仅工作锁所有者能暂停和恢复，旧确认不会覆盖其他窗口的状态", () => {
    for (const owner of [undefined, "starting", "external"] as const) {
      const control = pauseControl(owner, true);
      expect(control.disabled).toBe(true);
      expect(control.label).not.toBe("恢复索引");
    }
    expect(pauseControl("external", false).label).toContain("其他窗口");
    expect(pauseControl("local", false)).toMatchObject({ disabled: false, label: "暂停索引" });
    expect(pauseControl("local", true)).toMatchObject({ disabled: false, label: "恢复索引" });
  });

  it("暂停与后续索引进度不能覆盖前台错误", () => {
    const message = { error };
    for (const progress of ["索引已暂停 1929/2004", "索引 1930/2004"]) {
      const text = statusText(message, "", progress);
      expect(text).toContain(error);
      expect(text).toContain(progress);
    }
    expect(statusText(message, "", "")).toBe(error);
  });

  it("执行中的命令优先，正常状态沿用索引进度或完成提示", () => {
    expect(statusText({ error }, "扫描中…", "索引 1/2")).toBe("扫描中…");
    expect(statusText("就绪", "", "索引 1/2")).toBe("索引 1/2");
    expect(statusText("已加入 2 本", "", "")).toBe("已加入 2 本");
  });
});
