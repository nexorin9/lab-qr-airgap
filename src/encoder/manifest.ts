// Manifest writer + reader for the encode / scan side.
//
// When the encoder finishes a stream, it writes `manifest.json` next to the
// PNG frames so the scanner can validate critical parameters BEFORE peeling:
//   - sessionId  : u16 that every frame header in this directory must agree with
//   - k          : source-block count the LTDecoder was instantiated with
//   - blockLen   : padded block length (multiple of 4)
//   - totalLen   : canonical payload byte count
//   - payloadFnv : FNV-1a of the canonical bytes (cross-checks hash header)
//   - frameCount : how many frames we actually wrote (>= ceil(k · 1.18) + 4)
//   - qrVersion  : QR version used to render the frames
//   - ecc        : error-correction level (L/M/Q/H)
//   - fps        : emission cadence (informational)
//   - bytesPerFrame : blockLen the planner chose (informational)
//
// Why a manifest at all: a scanner that pulls 1000 frames off an unfamiliar
// USB stick has no way to tell whether the headers agree, whether the FNV in
// the last frame matches the FNV in the first frame, or whether the operator
// forgot to plug the LIS cable back in. The manifest is the cheap sanity
// step that catches operator error before peel begins.
//
// The file is intentionally small (~150 bytes) and JSON — easy for a human
// to inspect with `cat`, easy for the scanner CLI to parse without pulling
// in a YAML or CBOR library.

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Filename the encoder writes next to PNG frames. */
export const MANIFEST_FILENAME = "manifest.json";

/** Magic version field so future schema changes can be detected early. */
export const MANIFEST_SCHEMA_VERSION = 1 as const;

export type ManifestEcc = "L" | "M" | "Q" | "H";

export interface EncodeManifest {
  /** Schema version (currently 1). */
  schema: typeof MANIFEST_SCHEMA_VERSION;
  /** 16-bit session id the encoder used for every frame in this directory. */
  sessionId: number;
  /** Source-block count k the LT decoder should expect. */
  k: number;
  /** Padded block length (multiple of 4). */
  blockLen: number;
  /** Canonical payload byte count. */
  totalLen: number;
  /** FNV-1a of the canonical payload bytes. */
  payloadFnv: number;
  /** Number of PNG frames written to the directory. */
  frameCount: number;
  /** QR version used for the rendered frames. */
  qrVersion: number;
  /** Error-correction level (L/M/Q/H). */
  ecc: ManifestEcc;
  /** Emission cadence (informational; scanner does not pace by it). */
  fps: number;
  /** Effective bytesPerFrame used (= blockLen). */
  bytesPerFrame: number;
  /** ISO-8601 timestamp the manifest was written. */
  writtenAt: string;
}

/** Inputs we need to build a manifest. Required fields match PayloadPlan. */
export interface ManifestInput {
  sessionId: number;
  k: number;
  blockLen: number;
  totalLen: number;
  payloadFnv: number;
  frameCount: number;
  qrVersion: number;
  ecc: ManifestEcc;
  fps: number;
  bytesPerFrame: number;
}

/** Build the in-memory manifest. Pure function — no I/O. */
export function buildManifest(input: ManifestInput): EncodeManifest {
  if (!Number.isInteger(input.sessionId) || input.sessionId < 0 || input.sessionId > 0xffff) {
    throw new Error(`manifest: sessionId out of u16 range: ${input.sessionId}`);
  }
  if (!Number.isInteger(input.k) || input.k < 1) {
    throw new Error(`manifest: k must be a positive integer (got ${input.k})`);
  }
  if (!Number.isInteger(input.blockLen) || input.blockLen < 1) {
    throw new Error(`manifest: blockLen must be a positive integer (got ${input.blockLen})`);
  }
  if (!Number.isInteger(input.totalLen) || input.totalLen < 1) {
    throw new Error(`manifest: totalLen must be a positive integer (got ${input.totalLen})`);
  }
  if (!Number.isInteger(input.payloadFnv) || input.payloadFnv < 0) {
    throw new Error(`manifest: payloadFnv must be a non-negative u32 (got ${input.payloadFnv})`);
  }
  if (!Number.isInteger(input.frameCount) || input.frameCount < 1) {
    throw new Error(`manifest: frameCount must be a positive integer (got ${input.frameCount})`);
  }
  if (!Number.isInteger(input.qrVersion) || input.qrVersion < 1 || input.qrVersion > 40) {
    throw new Error(`manifest: qrVersion out of range (1..40): ${input.qrVersion}`);
  }
  if (!["L", "M", "Q", "H"].includes(input.ecc)) {
    throw new Error(`manifest: ecc must be L/M/Q/H (got ${input.ecc})`);
  }
  return {
    schema: MANIFEST_SCHEMA_VERSION,
    sessionId: input.sessionId,
    k: input.k,
    blockLen: input.blockLen,
    totalLen: input.totalLen,
    payloadFnv: input.payloadFnv,
    frameCount: input.frameCount,
    qrVersion: input.qrVersion,
    ecc: input.ecc,
    fps: input.fps,
    bytesPerFrame: input.bytesPerFrame,
    writtenAt: new Date().toISOString(),
  };
}

/** Write a manifest.json into `dir`. Overwrites any existing file. */
export async function writeManifest(dir: string, manifest: EncodeManifest): Promise<string> {
  const path = join(dir, MANIFEST_FILENAME);
  // Compact JSON: no whitespace, deterministic key order = manifest field
  // declaration order. Scanners that hash the manifest for tamper-detection
  // should still re-parse and re-stringify with canonicalize(), but for a
  // debug file this is more than sufficient.
  const json = JSON.stringify(manifest, null, 2);
  await writeFile(path, json, "utf8");
  return path;
}

/** Read a manifest.json from `dir`. Throws if missing or malformed. */
export async function readManifest(dir: string): Promise<EncodeManifest> {
  const path = join(dir, MANIFEST_FILENAME);
  const raw = await readFile(path, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`manifest: ${path} is not valid JSON: ${(e as Error).message}`);
  }
  return validateManifest(parsed);
}

/** Strict shape check — throw with a useful message on missing/wrong fields. */
export function validateManifest(value: unknown): EncodeManifest {
  if (!value || typeof value !== "object") {
    throw new Error("manifest: expected a JSON object");
  }
  const v = value as Record<string, unknown>;
  if (v.schema !== MANIFEST_SCHEMA_VERSION) {
    throw new Error(`manifest: schema mismatch (expected ${MANIFEST_SCHEMA_VERSION}, got ${v.schema})`);
  }
  const required = [
    "sessionId",
    "k",
    "blockLen",
    "totalLen",
    "payloadFnv",
    "frameCount",
    "qrVersion",
    "ecc",
    "fps",
    "bytesPerFrame",
  ];
  for (const key of required) {
    if (!(key in v)) {
      throw new Error(`manifest: missing field '${key}'`);
    }
  }
  // Re-run through buildManifest() to enforce the same numeric bounds.
  return buildManifest({
    sessionId: Number(v.sessionId),
    k: Number(v.k),
    blockLen: Number(v.blockLen),
    totalLen: Number(v.totalLen),
    payloadFnv: Number(v.payloadFnv),
    frameCount: Number(v.frameCount),
    qrVersion: Number(v.qrVersion),
    ecc: v.ecc as ManifestEcc,
    fps: Number(v.fps),
    bytesPerFrame: Number(v.bytesPerFrame),
  });
}