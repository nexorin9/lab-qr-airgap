// Lab record schema — TypeScript types for the JSON payload carried across
// the one-way optical channel. The shape mirrors `spec.md` →
// `## 最小数据格式与字段要求`: every top-level field is required for a
// record to enter the LIS write queue; items[] carries per-analyte results.
//
// Why types-first (not JSON Schema / ajv): we want zero runtime deps and the
// validation logic is short enough that hand-rolled guards in
// ./validate.ts stay readable. The canonical key order in `./json_compact.ts`
// matches the declaration order below — that is the contract that keeps
// FNV-1a byte-identical between sender and receiver.

/** Per-analyte flag — UI maps these to color; LIS importer maps to codes. */
export type TestFlag =
  | "normal"
  | "low"
  | "high"
  | "critical_low"
  | "critical_high"
  | "abnormal";

/** Reference range is optional but, when present, both bounds are numbers. */
export interface LabItem {
  code: string;
  value: number;
  unit: string;
  ref_low?: number;
  ref_high?: number;
  flag?: TestFlag;
}

/** One structured lab record — the only top-level type carried over QR. */
export interface LabRecord {
  sample_id: string;
  patient_id: string;
  test_time: string;
  device_sn: string;
  items: LabItem[];
}

/** Canonical field order — used by json_compact.ts for byte-stable hashing. */
export const LAB_RECORD_KEY_ORDER: readonly (keyof LabRecord)[] = [
  "sample_id",
  "patient_id",
  "test_time",
  "device_sn",
  "items",
] as const;

/** Canonical key order for items[]. ref_low/ref_high/flag omitted when absent. */
export const LAB_ITEM_KEY_ORDER: readonly (keyof LabItem)[] = [
  "code",
  "value",
  "unit",
  "ref_low",
  "ref_high",
  "flag",
] as const;

/** Acceptable TestFlag values — used by validateLabRecord. */
export const TEST_FLAGS: readonly TestFlag[] = [
  "normal",
  "low",
  "high",
  "critical_low",
  "critical_high",
  "abnormal",
] as const;
