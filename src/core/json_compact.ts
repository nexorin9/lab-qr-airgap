// Canonical JSON serialization — fixed key order, no whitespace, integer
// numbers without decimal point, NFC-normalized strings, no NaN / Infinity.
// This is what gets handed to the LT encoder for FNV-1a hashing, so the
// same record on sender and receiver MUST produce byte-identical output.
//
// Why not JSON.stringify:
//   - object key order is insertion order in V8/JSC, but our records arrive
//     from JSON.parse where the user controls the order. Pinning it here
//     removes that foot-gun.
//   - JSON.stringify(1.0) === "1" — fine. But JSON.stringify(NaN) === "null"
//     silently corrupts data; we throw instead.
//   - "é" can be encoded as NFC (1 codepoint, 2 bytes) or NFD (2 codepoints,
//     3 bytes); TextEncoder does NOT normalize. We apply String.prototype.
//     normalize("NFC") so accented patient names hash consistently.

import type { LabItem, LabRecord } from "./schema.js";
import {
  LAB_ITEM_KEY_ORDER,
  LAB_RECORD_KEY_ORDER,
  TEST_FLAGS,
} from "./schema.js";

const NFC = (s: string): string => s.normalize("NFC");

function isFiniteNumberOrThrow(v: unknown, path: string): number {
  if (typeof v !== "number") {
    throw new Error(`json_compact: ${path} expected number, got ${typeof v}`);
  }
  if (!Number.isFinite(v)) {
    throw new Error(`json_compact: ${path} is ${v}; NaN/Infinity are not allowed`);
  }
  return v;
}

function encodeNumber(n: number): string {
  if (!Number.isFinite(n)) {
    throw new Error(`json_compact: refusing to encode non-finite number ${n}`);
  }
  if (Number.isInteger(n)) {
    // -0 → "0" so the wire form is stable across sign-of-zero edge cases.
    return Object.is(n, -0) ? "0" : String(n);
  }
  // Strip trailing zeros after the decimal point so 1.10 → "1.1".
  let s = String(n);
  if (s.includes("e") || s.includes("E")) {
    // Avoid surprises from exponential notation in tightly-tested paths.
    // Use toFixed with enough precision then trim trailing zeros.
    s = n.toFixed(20).replace(/0+$/, "").replace(/\.$/, "");
  }
  if (s.includes(".") && s.endsWith("0")) {
    s = s.replace(/0+$/, "").replace(/\.$/, "");
  }
  return s;
}

function encodeString(s: string): string {
  return JSON.stringify(NFC(s));
}

function encodeItem(it: LabItem): string {
  const parts: string[] = [];
  for (const k of LAB_ITEM_KEY_ORDER) {
    const v = (it as unknown as Record<string, unknown>)[k as string];
    if (v === undefined) continue;
    switch (k) {
      case "code":
      case "unit":
        parts.push(`${JSON.stringify(k)}:${encodeString(v as string)}`);
        break;
      case "value":
        parts.push(`${JSON.stringify(k)}:${encodeNumber(isFiniteNumberOrThrow(v, `items[].${k}`))}`);
        break;
      case "ref_low":
      case "ref_high":
        if (v === null) continue;
        parts.push(
          `${JSON.stringify(k)}:${encodeNumber(isFiniteNumberOrThrow(v, `items[].${k}`))}`,
        );
        break;
      case "flag":
        if (typeof v !== "string" || !TEST_FLAGS.includes(v as LabItem["flag"] & string)) {
          throw new Error(
            `json_compact: items[].flag invalid: ${String(v)}`,
          );
        }
        parts.push(`${JSON.stringify(k)}:${JSON.stringify(v)}`);
        break;
    }
  }
  return `{${parts.join(",")}}`;
}

/** Serialize a LabRecord to a canonical UTF-8 byte sequence. */
export function canonicalize(record: LabRecord): Uint8Array {
  const parts: string[] = [];
  for (const k of LAB_RECORD_KEY_ORDER) {
    const v = (record as unknown as Record<string, unknown>)[k as string];
    if (v === undefined) {
      throw new Error(`json_compact: missing required field ${String(k)}`);
    }
    switch (k) {
      case "sample_id":
      case "patient_id":
      case "test_time":
      case "device_sn":
        if (typeof v !== "string") {
          throw new Error(`json_compact: ${String(k)} expected string`);
        }
        parts.push(`${JSON.stringify(k)}:${encodeString(v)}`);
        break;
      case "items":
        if (!Array.isArray(v)) {
          throw new Error(`json_compact: items expected array`);
        }
        parts.push(`${JSON.stringify("items")}:[${(v as LabItem[]).map(encodeItem).join(",")}]`);
        break;
    }
  }
  const text = `{${parts.join(",")}}`;
  return new TextEncoder().encode(text);
}
