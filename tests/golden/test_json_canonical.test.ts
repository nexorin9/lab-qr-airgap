// Focused canonicalization tests — the contract that keeps FNV-1a byte-
// identical between sender and receiver across V8 and JavaScriptCore.
//
// These tests live apart from test_schema.test.ts so that a future change
// to schema shapes (e.g. adding a new optional field) doesn't accidentally
// relax the canonicalization contract — key order, integer collapse, NFC,
// and NaN/Infinity refusal are exactly the things that have historically
// drifted between JSON.stringify implementations.

import { describe, it, expect } from "vitest";

import type { LabItem, LabRecord } from "../../src/core/schema.js";
import { canonicalize } from "../../src/core/json_compact.js";
import { fnv1a } from "../../src/core/protocol.js";

function recordFixture(): LabRecord {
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

function bytesToString(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

describe("json_compact · key insertion order independence", () => {
  it("collapses reverse-order keys to canonical byte sequence", () => {
    const r = recordFixture();
    // Construct the same record with keys in every possible permutation
    // that doesn't reorder nested items.
    const permuted: LabRecord = {
      device_sn: r.device_sn,
      sample_id: r.sample_id,
      items: r.items,
      patient_id: r.patient_id,
      test_time: r.test_time,
    };
    expect(bytesToString(canonicalize(r))).toBe(bytesToString(canonicalize(permuted)));
  });

  it("preserves item order inside items[] (no array reordering)", () => {
    const a: LabRecord = {
      ...recordFixture(),
      items: [
        { code: "A", value: 1, unit: "u" },
        { code: "B", value: 2, unit: "u" },
        { code: "C", value: 3, unit: "u" },
      ],
    };
    const b: LabRecord = {
      ...recordFixture(),
      items: [
        { code: "C", value: 3, unit: "u" },
        { code: "A", value: 1, unit: "u" },
        { code: "B", value: 2, unit: "u" },
      ],
    };
    expect(canonicalize(a)).not.toEqual(canonicalize(b));
  });

  it("writes keys in schema-declared order regardless of insertion order", () => {
    const text = bytesToString(canonicalize(recordFixture()));
    const sampleIdx = text.indexOf('"sample_id"');
    const patientIdx = text.indexOf('"patient_id"');
    const timeIdx = text.indexOf('"test_time"');
    const deviceIdx = text.indexOf('"device_sn"');
    const itemsIdx = text.indexOf('"items"');
    expect(sampleIdx).toBeGreaterThan(-1);
    expect(sampleIdx).toBeLessThan(patientIdx);
    expect(patientIdx).toBeLessThan(timeIdx);
    expect(timeIdx).toBeLessThan(deviceIdx);
    expect(deviceIdx).toBeLessThan(itemsIdx);
  });
});

describe("json_compact · numeric formatting", () => {
  it("collapses 1.0 to '1'", () => {
    const r: LabRecord = {
      ...recordFixture(),
      items: [{ code: "GLU", value: 1.0, unit: "mmol/L" }],
    };
    const text = bytesToString(canonicalize(r));
    expect(text).toContain('"value":1');
    expect(text).not.toContain('"value":1.0');
  });

  it("collapses 250.0 to '250'", () => {
    const r: LabRecord = {
      ...recordFixture(),
      items: [{ code: "WBC", value: 250.0, unit: "x" }],
    };
    const text = bytesToString(canonicalize(r));
    expect(text).toContain('"value":250');
    expect(text).not.toContain('"value":250.');
  });

  it("treats -0 and 0 identically", () => {
    const a: LabRecord = {
      ...recordFixture(),
      items: [{ code: "X", value: 0, unit: "u" }],
    };
    const b: LabRecord = {
      ...recordFixture(),
      items: [{ code: "X", value: -0, unit: "u" }],
    };
    expect(canonicalize(a)).toEqual(canonicalize(b));
  });

  it("preserves fractional digits after the decimal point", () => {
    const r: LabRecord = {
      ...recordFixture(),
      items: [{ code: "GLU", value: 5.55, unit: "mmol/L" }],
    };
    const text = bytesToString(canonicalize(r));
    expect(text).toContain('"value":5.55');
  });

  it("strips trailing zeros from non-integer decimals", () => {
    const r: LabRecord = {
      ...recordFixture(),
      items: [{ code: "GLU", value: 5.10, unit: "mmol/L" }],
    };
    const text = bytesToString(canonicalize(r));
    expect(text).toContain('"value":5.1');
  });
});

describe("json_compact · UTF-8 NFC normalization", () => {
  it("normalizes NFC so accented patient_id hashes identically", () => {
    // Construct NFC and NFD explicitly via codepoint escapes — the source
    // editor may auto-normalize a literal "é", which would mask the test.
    const nfc = "é"; // U+00E9, 1 codepoint, length 1
    const nfd = "é"; // U+0065 U+0301, 2 codepoints, length 2
    expect(nfc.length).toBe(1);
    expect(nfd.length).toBe(2);
    expect(nfc.normalize("NFC")).toBe(nfd.normalize("NFC"));
    const a: LabRecord = { ...recordFixture(), patient_id: "P" + nfc };
    const b: LabRecord = { ...recordFixture(), patient_id: "P" + nfd };
    const bytesA = canonicalize(a);
    const bytesB = canonicalize(b);
    expect(bytesA).toEqual(bytesB);
    expect(fnv1a(bytesA)).toBe(fnv1a(bytesB));
  });

  it("emits UTF-8 bytes for CJK characters without escape sequences", () => {
    const r: LabRecord = { ...recordFixture(), patient_id: "患者甲" };
    const bytes = canonicalize(r);
    const text = bytesToString(bytes);
    expect(text).toContain("患者甲");
    // No \uXXXX escapes — canonicalize must use real UTF-8 bytes.
    expect(text).not.toMatch(/\\u[0-9a-f]{4}/i);
  });

  it("emits raw UTF-8 bytes for the é character (no escape)", () => {
    const r: LabRecord = { ...recordFixture(), patient_id: "é" };
    const text = bytesToString(canonicalize(r));
    expect(text).toContain("é");
    expect(text).not.toMatch(/\\u00e9/i);
  });
});

describe("json_compact · NaN / Infinity refusal", () => {
  it("rejects NaN in items[].value", () => {
    const r: LabRecord = {
      ...recordFixture(),
      items: [{ code: "X", value: Number.NaN, unit: "u" }],
    };
    expect(() => canonicalize(r)).toThrow(/NaN|Infinity/);
  });

  it("rejects +Infinity in items[].value", () => {
    const r: LabRecord = {
      ...recordFixture(),
      items: [{ code: "X", value: Number.POSITIVE_INFINITY, unit: "u" }],
    };
    expect(() => canonicalize(r)).toThrow(/NaN|Infinity/);
  });

  it("rejects -Infinity in items[].value", () => {
    const r: LabRecord = {
      ...recordFixture(),
      items: [{ code: "X", value: Number.NEGATIVE_INFINITY, unit: "u" }],
    };
    expect(() => canonicalize(r)).toThrow(/NaN|Infinity/);
  });

  it("rejects NaN in ref_low", () => {
    const r: LabRecord = {
      ...recordFixture(),
      items: [{ code: "X", value: 1, unit: "u", ref_low: Number.NaN }],
    };
    expect(() => canonicalize(r)).toThrow(/NaN|Infinity/);
  });
});

describe("json_compact · required-field guard", () => {
  it("throws when sample_id is missing", () => {
    const r = { ...recordFixture(), sample_id: undefined } as unknown as LabRecord;
    expect(() => canonicalize(r)).toThrow(/missing required field/);
  });

  it("throws when items[] is missing", () => {
    const r = { ...recordFixture(), items: undefined } as unknown as LabRecord;
    expect(() => canonicalize(r)).toThrow(/missing required field/);
  });
});

describe("json_compact · byte stability against JSON.parse round-trip", () => {
  it("FNV-1a over canonical bytes survives JSON.parse(JSON.stringify(...))", () => {
    const r = recordFixture();
    const h1 = fnv1a(canonicalize(r));
    const copy = JSON.parse(JSON.stringify(r)) as LabRecord;
    const h2 = fnv1a(canonicalize(copy));
    expect(h1).toBe(h2);
  });

  it("items[] with shuffled key order inside an item still hash identically", () => {
    const item: LabItem = {
      flag: "normal",
      ref_high: 10,
      ref_low: 4,
      unit: "10^9/L",
      value: 6.8,
      code: "WBC",
    };
    const r1: LabRecord = { ...recordFixture(), items: [item] };
    const r2: LabRecord = {
      ...recordFixture(),
      items: [{ code: "WBC", value: 6.8, unit: "10^9/L", ref_low: 4, ref_high: 10, flag: "normal" }],
    };
    expect(canonicalize(r1)).toEqual(canonicalize(r2));
  });
});