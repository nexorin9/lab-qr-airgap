// Lab record validator — runs on the encoder side before QR frames go out
// and again on the decoder side after peel + hash pass. Missing or
// ill-typed fields surface as a `missing[]` list so the receiver can build
// a human-readable "退回" message and the operator can decide whether to
// retransmit.
//
// Design choices:
//   - We never throw for normal validation failures — we return
//     `{ ok: false, missing: [...] }` so CLI can map to exit code 2 and
//     the SPA can render the list inline.
//   - We DO throw for malformed envelopes (e.g. items not an array) — those
//     are programmer errors in upstream JSON parsing, not user-facing.
//   - Top-level required fields are declared in a single array so adding
//     a new mandatory field is a one-line edit.
//   - On success we ALSO hand back the canonical bytes — Task 17 wires
//     the encoder side to use `result.bytes` directly so the bytes that
//     hash through FNV-1a and feed into LTEncoder are exactly the ones
//     validation just produced. No second canonicalize call.

import type { LabItem, LabRecord, TestFlag } from "./schema.js";
import { TEST_FLAGS } from "./schema.js";
import { canonicalize } from "./json_compact.js";

export interface ValidationOk {
  ok: true;
  record: LabRecord;
  /**
   * Canonical UTF-8 bytes for this record. Identical to `canonicalize(record)`;
   * computed here so callers can avoid a second pass and have a single
   * source of truth for "the bytes that hash and feed LT".
   */
  bytes: Uint8Array;
}

export interface ValidationErr {
  ok: false;
  missing: string[];
}

export type ValidationResult = ValidationOk | ValidationErr;

const REQUIRED_TOP: readonly (keyof LabRecord)[] = [
  "sample_id",
  "patient_id",
  "test_time",
  "device_sn",
  "items",
] as const;

const REQUIRED_ITEM: readonly (keyof LabItem)[] = [
  "code",
  "value",
  "unit",
] as const;

function isPlainObject(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

function isFiniteNumber(x: unknown): x is number {
  return typeof x === "number" && Number.isFinite(x);
}

/** Validate a LabRecord-shaped value. Returns ok + the narrowed record, or
 * a non-empty list of human-readable missing-field paths. */
export function validateLabRecord(input: unknown): ValidationResult {
  const missing: string[] = [];

  if (!isPlainObject(input)) {
    return { ok: false, missing: ["<root>: expected JSON object"] };
  }
  const root = input as Record<string, unknown>;

  for (const f of REQUIRED_TOP) {
    if (root[f] === undefined || root[f] === null) {
      missing.push(f);
    }
  }
  // soft-validate types so we can give precise error paths
  if (root.sample_id !== undefined && typeof root.sample_id !== "string") {
    missing.push("sample_id: expected non-empty string");
  } else if (typeof root.sample_id === "string" && root.sample_id.length === 0) {
    missing.push("sample_id: empty string");
  }
  if (root.patient_id !== undefined && typeof root.patient_id !== "string") {
    missing.push("patient_id: expected non-empty string");
  } else if (typeof root.patient_id === "string" && root.patient_id.length === 0) {
    missing.push("patient_id: empty string");
  }
  if (root.test_time !== undefined && typeof root.test_time !== "string") {
    missing.push("test_time: expected ISO-8601 string");
  } else if (typeof root.test_time === "string" && root.test_time.length === 0) {
    missing.push("test_time: empty string");
  }
  if (root.device_sn !== undefined && typeof root.device_sn !== "string") {
    missing.push("device_sn: expected non-empty string");
  } else if (typeof root.device_sn === "string" && root.device_sn.length === 0) {
    missing.push("device_sn: empty string");
  }
  if (!Array.isArray(root.items)) {
    missing.push("items: expected array");
    return { ok: false, missing };
  }
  if (root.items.length === 0) {
    missing.push("items: empty array (at least one analyte required)");
    return { ok: false, missing };
  }

  const items: LabItem[] = [];
  root.items.forEach((it, idx) => {
    if (!isPlainObject(it)) {
      missing.push(`items[${idx}]: expected object`);
      return;
    }
    for (const f of REQUIRED_ITEM) {
      if (it[f] === undefined || it[f] === null) {
        missing.push(`items[${idx}].${f}: missing`);
      }
    }
    if (typeof it.code !== "string" || it.code.length === 0) {
      missing.push(`items[${idx}].code: expected non-empty string`);
    }
    if (!isFiniteNumber(it.value)) {
      missing.push(`items[${idx}].value: expected finite number`);
    }
    if (typeof it.unit !== "string" || it.unit.length === 0) {
      missing.push(`items[${idx}].unit: expected non-empty string`);
    }
    if (it.ref_low !== undefined && it.ref_low !== null && !isFiniteNumber(it.ref_low)) {
      missing.push(`items[${idx}].ref_low: expected finite number`);
    }
    if (it.ref_high !== undefined && it.ref_high !== null && !isFiniteNumber(it.ref_high)) {
      missing.push(`items[${idx}].ref_high: expected finite number`);
    }
    if (it.flag !== undefined && it.flag !== null) {
      if (typeof it.flag !== "string" || !TEST_FLAGS.includes(it.flag as TestFlag)) {
        missing.push(
          `items[${idx}].flag: expected one of ${TEST_FLAGS.join("|")}`,
        );
      }
    }
    if (missing.length === 0 || !missing.some((m) => m.startsWith(`items[${idx}]`))) {
      // narrow type for the happy path only
      const typed: LabItem = {
        code: it.code as string,
        value: it.value as number,
        unit: it.unit as string,
      };
      if (isFiniteNumber(it.ref_low)) typed.ref_low = it.ref_low;
      if (isFiniteNumber(it.ref_high)) typed.ref_high = it.ref_high;
      if (typeof it.flag === "string" && TEST_FLAGS.includes(it.flag as TestFlag)) {
        typed.flag = it.flag as TestFlag;
      }
      items.push(typed);
    }
  });

  if (missing.length > 0) return { ok: false, missing };

  const record: LabRecord = {
    sample_id: root.sample_id as string,
    patient_id: root.patient_id as string,
    test_time: root.test_time as string,
    device_sn: root.device_sn as string,
    items,
  };
  // Compute canonical bytes ONCE here so the encoder and the receiver both
  // see the same byte sequence that was hashed by the sender. A second
  // canonicalize() call elsewhere would be wasted CPU and a divergence risk.
  let bytes: Uint8Array;
  try {
    bytes = canonicalize(record);
  } catch (e) {
    // canonicalize() throws on NaN / Infinity. validate() already screened
    // them, but a value that slipped past one of the guards (e.g. NaN
    // masquerading as a string-keyed object) surfaces here. We surface it
    // as a missing[] entry so the caller's CLI / SPA can render the cause
    // rather than crashing on an Error.
    return {
      ok: false,
      missing: [
        `canonicalize: ${(e as Error).message}`,
      ],
    };
  }
  return { ok: true, record, bytes };
}
