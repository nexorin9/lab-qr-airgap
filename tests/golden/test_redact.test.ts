// redact.ts 基础脱敏行为。spec.md「安全与合规边界」要求
// 复核面板不得在 Web SPA 暴露患者身份明文。下列断言即业务口径。

import { describe, expect, it } from "vitest";

import {
  redactSampleId,
  redactPatientId,
  redactTestTime,
  redactDeviceSn,
} from "../../src/core/redact.js";

describe("redactSampleId", () => {
  it("前 4 + *** + 后 2：保留仪器序号与流水尾段", () => {
    expect(redactSampleId("LAB2024081500123")).toBe("LAB2***23");
  });

  it("9 位样本：仍然前 4 + *** + 后 2", () => {
    expect(redactSampleId("HX2608009")).toBe("HX26***09");
  });

  it("正好 7 字符：依然按规则脱敏", () => {
    expect(redactSampleId("1234567")).toBe("1234***67");
  });
});

describe("redactPatientId", () => {
  it("8 位患者：**** + 末 4", () => {
    expect(redactPatientId("P12345678")).toBe("****5678");
  });

  it("10 位病案号：**** + 末 4", () => {
    expect(redactPatientId("BA0000123456")).toBe("****3456");
  });
});

describe("redactTestTime", () => {
  it("标准 ISO-8601：YYYY-MM-DD HH:mm", () => {
    expect(redactTestTime("2026-08-18T14:30:00Z")).toBe("2026-08-18 14:30");
  });

  it("带时区偏移的 ISO-8601 同样只取日期与小时", () => {
    expect(redactTestTime("2026-08-18T14:30:45+08:00")).toBe("2026-08-18 14:30");
  });

  it("秒位非零：仍然截断到分钟", () => {
    expect(redactTestTime("2025-12-31T23:59:59Z")).toBe("2025-12-31 23:59");
  });
});

describe("redactDeviceSn", () => {
  it("设备序列号保留完整", () => {
    expect(redactDeviceSn("ROCHE-COBAS-c701-SN12345")).toBe(
      "ROCHE-COBAS-c701-SN12345",
    );
  });
});