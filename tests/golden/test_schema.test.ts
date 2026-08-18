// Schema / validate / canonical tests — guard the contract that the LT
// encoder and the receiving SPA both depend on:
//   - validateLabRecord accepts well-formed records and rejects malformed
//     ones with a precise `missing[]` path list.
//   - canonicalize produces byte-identical output for records that differ
//     only in key insertion order, number formatting, or NFD-style accents.
//   - NaN / Infinity / null in numeric slots are refused, not silently
//     coerced to "null" by JSON.stringify.

import { describe, it, expect } from "vitest";

import type { LabRecord } from "../../src/core/schema.js";
import { validateLabRecord } from "../../src/core/validate.js";
import { canonicalize } from "../../src/core/json_compact.js";
import { fnv1a } from "../../src/core/protocol.js";

function goodRecord(): LabRecord {
  return {
    sample_id: "LAB2024081500123",
    patient_id: "P12345678",
    test_time: "2026-08-18T14:30:00Z",
    device_sn: "BC-6800-A07",
    items: [
      { code: "WBC", value: 6.8, unit: "10^9/L", ref_low: 4, ref_high: 10, flag: "normal" },
      { code: "HGB", value: 135, unit: "g/L", ref_low: 120, ref_high: 160, flag: "normal" },
      { code: "PLT", value: 250, unit: "10^9/L", ref_low: 100, ref_high: 300, flag: "normal" },
    ],
  };
}

describe("schema · validateLabRecord — happy path", () => {
  it("accepts a well-formed LabRecord and narrows its type", () => {
    const r = validateLabRecord(goodRecord());
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.record.sample_id).toBe("LAB2024081500123");
      expect(r.record.items).toHaveLength(3);
      expect(r.record.items[0]!.code).toBe("WBC");
    }
  });

  it("accepts items[] with optional fields omitted", () => {
    const sparse: LabRecord = {
      sample_id: "LAB001",
      patient_id: "P1",
      test_time: "2026-01-01T00:00:00Z",
      device_sn: "DEV",
      items: [{ code: "GLU", value: 5.5, unit: "mmol/L" }],
    };
    const r = validateLabRecord(sparse);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.record.items[0]!.flag).toBeUndefined();
      expect(r.record.items[0]!.ref_low).toBeUndefined();
    }
  });
});

describe("schema · validateLabRecord — missing fields", () => {
  it("reports sample_id when missing", () => {
    const r = validateLabRecord({ ...goodRecord(), sample_id: undefined });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.missing).toContain("sample_id");
  });

  it("reports patient_id when missing", () => {
    const r = validateLabRecord({ ...goodRecord(), patient_id: undefined });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.missing).toContain("patient_id");
  });

  it("reports test_time when missing", () => {
    const r = validateLabRecord({ ...goodRecord(), test_time: undefined });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.missing).toContain("test_time");
  });

  it("reports device_sn when missing", () => {
    const r = validateLabRecord({ ...goodRecord(), device_sn: undefined });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.missing).toContain("device_sn");
  });

  it("reports items when missing", () => {
    const r = validateLabRecord({ ...goodRecord(), items: undefined });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.missing).toContain("items");
  });

  it("reports items as empty array", () => {
    const r = validateLabRecord({ ...goodRecord(), items: [] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.missing.some((m) => m.startsWith("items"))).toBe(true);
  });

  it("rejects non-object root", () => {
    const r1 = validateLabRecord(null);
    const r2 = validateLabRecord([]);
    const r3 = validateLabRecord("string");
    expect(r1.ok).toBe(false);
    expect(r2.ok).toBe(false);
    expect(r3.ok).toBe(false);
  });

  it("reports empty strings as missing", () => {
    const r = validateLabRecord({ ...goodRecord(), sample_id: "" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.missing.some((m) => m.startsWith("sample_id"))).toBe(true);
  });

  it("reports items[].value as non-numeric", () => {
    const bad = goodRecord();
    bad.items[0]!.value = "abc" as unknown as number;
    const r = validateLabRecord(bad);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.missing.some((m) => m.startsWith("items[0].value"))).toBe(true);
    }
  });

  it("reports NaN value", () => {
    const bad = goodRecord();
    bad.items[0]!.value = Number.NaN;
    const r = validateLabRecord(bad);
    expect(r.ok).toBe(false);
  });

  it("reports Infinity value", () => {
    const bad = goodRecord();
    bad.items[0]!.value = Number.POSITIVE_INFINITY;
    const r = validateLabRecord(bad);
    expect(r.ok).toBe(false);
  });

  it("reports invalid flag enum", () => {
    const bad = goodRecord();
    bad.items[0]!.flag = "very_high" as unknown as "normal";
    const r = validateLabRecord(bad);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.missing.some((m) => m.startsWith("items[0].flag"))).toBe(true);
    }
  });
});

describe("schema · canonicalize — byte stability", () => {
  it("produces stable bytes regardless of key insertion order", () => {
    const a = goodRecord();
    const b: LabRecord = {
      device_sn: a.device_sn,
      items: a.items,
      test_time: a.test_time,
      sample_id: a.sample_id,
      patient_id: a.patient_id,
    };
    expect(canonicalize(a)).toEqual(canonicalize(b));
  });

  it("strips trailing zeros from integer-valued decimals", () => {
    const a: LabRecord = { ...goodRecord(), items: [{ code: "GLU", value: 5.0, unit: "mmol/L" }] };
    const b: LabRecord = { ...goodRecord(), items: [{ code: "GLU", value: 5, unit: "mmol/L" }] };
    const bytesA = canonicalize(a);
    const bytesB = canonicalize(b);
    expect(bytesA).toEqual(bytesB);
    expect(new TextDecoder().decode(bytesA)).toContain('"value":5');
  });

  it("normalizes NFC so accented names hash identically", () => {
    // 'é' precomposed (U+00E9, 1 codepoint, length 1) and
    // 'é' decomposed (U+0065 U+0301, 2 codepoints, length 2)
    const nfc = "é";
    const nfd = "é";
    expect(nfc.length).toBe(1);
    expect(nfd.length).toBe(2);
    expect(nfc).not.toBe(nfd);
    expect(nfc.normalize("NFC")).toBe(nfd.normalize("NFC"));
    const a: LabRecord = {
      ...goodRecord(),
      patient_id: "P" + nfc,
    };
    const b: LabRecord = {
      ...goodRecord(),
      patient_id: "P" + nfd,
    };
    expect(canonicalize(a)).toEqual(canonicalize(b));
  });

  it("FNV-1a over canonical bytes is stable across constructions", () => {
    const a = goodRecord();
    const b: LabRecord = JSON.parse(JSON.stringify(a));
    expect(fnv1a(canonicalize(a))).toBe(fnv1a(canonicalize(b)));
  });

  it("omits optional item fields when undefined", () => {
    const sparse: LabRecord = {
      sample_id: "S1",
      patient_id: "P1",
      test_time: "2026-01-01T00:00:00Z",
      device_sn: "D1",
      items: [{ code: "X", value: 1, unit: "u" }],
    };
    const text = new TextDecoder().decode(canonicalize(sparse));
    expect(text).not.toContain("ref_low");
    expect(text).not.toContain("ref_high");
    expect(text).not.toContain("flag");
  });

  it("rejects NaN in numeric slots during canonicalize", () => {
    const bad: LabRecord = {
      ...goodRecord(),
      items: [{ code: "X", value: Number.NaN, unit: "u" }],
    };
    expect(() => canonicalize(bad)).toThrow(/NaN|Infinity/);
  });

  it("rejects Infinity in numeric slots during canonicalize", () => {
    const bad: LabRecord = {
      ...goodRecord(),
      items: [{ code: "X", value: Number.POSITIVE_INFINITY, unit: "u" }],
    };
    expect(() => canonicalize(bad)).toThrow(/NaN|Infinity/);
  });

  it("rejects records missing required top-level fields", () => {
    const incomplete = { sample_id: "S1" } as unknown as LabRecord;
    expect(() => canonicalize(incomplete)).toThrow(/missing required field/);
  });

  it("omits item-level null ref_low/ref_high (does not emit them)", () => {
    const record: LabRecord = {
      sample_id: "S1",
      patient_id: "P1",
      test_time: "2026-01-01T00:00:00Z",
      device_sn: "D1",
      items: [{ code: "X", value: 1, unit: "u", ref_low: null as unknown as number, ref_high: null as unknown as number }],
    };
    // canonicalize itself should still produce valid output; null is treated
    // as absent (no key emitted) so FNV-1a is stable with or without explicit null.
    const text = new TextDecoder().decode(canonicalize(record));
    expect(text).not.toContain("ref_low");
    expect(text).not.toContain("ref_high");
  });
});
