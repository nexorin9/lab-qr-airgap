// redact.ts 边界场景。脱敏失败 = 暴露明文 = 安全事件；这里守住所有
// 「不应该发生但实际会发生」的输入。

import { describe, expect, it } from "vitest";

import {
  redactSampleId,
  redactPatientId,
  redactTestTime,
  redactDeviceSn,
} from "../../src/core/redact.js";

describe("长度不足的样本号", () => {
  it("6 字符：边界，依然前 4 + *** + 后 2", () => {
    expect(redactSampleId("AB1234")).toBe("AB12***34");
  });

  it("5 字符：整串 ***，不暴露前缀", () => {
    expect(redactSampleId("AB123")).toBe("*****");
  });

  it("1 字符：依然整串 ***", () => {
    expect(redactSampleId("A")).toBe("*");
  });

  it("空字符串：整串 ***", () => {
    expect(redactSampleId("")).toBe("***");
  });

  it("undefined / null 兜底 ***", () => {
    expect(redactSampleId(undefined as unknown as string)).toBe("***");
    expect(redactSampleId(null as unknown as string)).toBe("***");
  });
});

describe("长度不足的患者标识", () => {
  it("4 字符：整串 ****", () => {
    expect(redactPatientId("P123")).toBe("****");
  });

  it("3 字符：整串 ***（长度兜底）", () => {
    expect(redactPatientId("P12")).toBe("***");
  });

  it("空字符串：****", () => {
    expect(redactPatientId("")).toBe("****");
  });
});

describe("非 ASCII 与 Unicode", () => {
  it("非 ASCII 字符仍按 code-unit 索引处理（不抛错、不 NaN）", () => {
    const id = "检验2026张三李四";
    const out = redactSampleId(id);
    expect(out).toContain("***");
    expect(out.startsWith("检验")).toBe(true);
    expect(out.endsWith("李四")).toBe(true);
    expect(out.length).toBeGreaterThanOrEqual(4 + 3 + 2);
  });

  it("emoji 字符同样按 code-unit 处理，不抛错", () => {
    const id = "ABCDEFGHIJ😀"; // emoji 占 2 个 UTF-16 code units
    const out = redactSampleId(id);
    expect(out.startsWith("ABCD")).toBe(true);
    expect(out).toContain("***");
  });
});

describe("时间格式异常", () => {
  it("空字符串：****", () => {
    expect(redactTestTime("")).toBe("****");
  });

  it("非 ISO 字符串：****（避免泄露奇怪原始串）", () => {
    expect(redactTestTime("昨天下午")).toBe("****");
    expect(redactTestTime("not-a-date")).toBe("****");
  });

  it("undefined 兜底 ****", () => {
    expect(redactTestTime(undefined as unknown as string)).toBe("****");
  });

  it("非 ISO 但已是 YYYY-MM-DD HH:mm:ss 格式：截到分钟", () => {
    expect(redactTestTime("2026-08-18 14:30:45")).toBe("2026-08-18 14:30");
  });
});

describe("设备序列号", () => {
  it("空字符串：****", () => {
    expect(redactDeviceSn("")).toBe("****");
  });

  it("undefined 兜底 ****", () => {
    expect(redactDeviceSn(undefined as unknown as string)).toBe("****");
  });
});

describe("纯函数与可重复性", () => {
  it("同一输入反复调用结果一致（无副作用）", () => {
    const id = "LAB2024081500123";
    const a = redactSampleId(id);
    const b = redactSampleId(id);
    const c = redactSampleId(id);
    expect(a).toBe(b);
    expect(b).toBe(c);
    expect(a).toBe("LAB2***23");
  });
});