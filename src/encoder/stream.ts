// QR-stream orchestration: glue LT encoder + frame packer + QR canvas /
// PNG writer into a single async iterator the CLI / browser can drive.
//
// Design choices:
//   - `startStream()` returns an AsyncIterable<Frame>, so a caller can pull
//     frames at whatever cadence they want (PNG writer paces itself; the
//     browser render loop pushes via WebSocket).
//   - A monotonically increasing `generation` counter is bumped every time
//     startStream() runs. Old consumers that still hold the previous
//     AsyncIterable can compare generation values and exit their loops —
//     this is how we keep web camera capture loops from going zombie when
//     the operator restarts the encoder.
//   - `payloadCache` keeps the canonicalised payload bytes in memory after
//     the first encoding pass so we don't have to re-read + re-validate +
//     re-canonicalise the file every time the operator presses "retry".

import { fnv1a, packFrame, type FrameHeader } from "../core/protocol.js";
import { LTEncoder } from "../core/fountain.js";
import { validateLabRecord } from "../core/validate.js";
import { planPayloadSize, type PayloadPlan } from "../core/payload_strategy.js";
import type { LabRecord } from "../core/schema.js";

export interface Frame {
  seq: number;
  sessionId: number;
  bytes: Uint8Array; // packed frame = HEADER_LEN + blockLen bytes
  header: FrameHeader;
}

export interface StreamOpts {
  /** Output frame cadence. Default 24. */
  fps?: number;
  /** QR payload bytes per frame. Default: chosen by planPayloadSize bucket
   *  strategy (512 / 1024 / 1465 based on payload size). Pass an explicit
   *  value to override the bucket for a single stream. */
  bytesPerFrame?: number;
  /** Override session ID (otherwise random per stream). */
  sessionId?: number;
  /** Start sequence number. Default 0. */
  startSeq?: number;
  /** When to stop generating frames. Default = plan.expectedFrames (=
   *  ceil(k · 1.18) + 4). The receiver needs ~K·1.18 distinct frames for
   *  high-probability peel completion. */
  stopAfterFrames?: number;
}

/** Cache entry — keyed by source string (file path) or by record identity. */
interface CacheEntry {
  payload: Uint8Array;
  payloadFnv: number;
  plan: PayloadPlan;
  ts: number;
}

const payloadCache = new Map<string, CacheEntry>();
let generationCounter = 0;

/** Bump and return the new generation. The CLI / web UI use this to detect
 *  stale captures and bail out cleanly. */
export function bumpGeneration(): number {
  generationCounter += 1;
  return generationCounter;
}

/** The current generation. Read-only from outside. */
export function currentGeneration(): number {
  return generationCounter;
}

/** Reset cache + generation — used by tests. */
export function _resetStreamState(): void {
  payloadCache.clear();
  generationCounter = 0;
}

/** Look up a cached payload entry. Mostly useful for tests. */
export function _peekCache(key: string): CacheEntry | undefined {
  return payloadCache.get(key);
}

/** Validate + canonicalise a LabRecord (or JSON-encoded one). Returns the
 *  bytes + payload plan that go into LT encoding. Throws on validation
 *  failure — callers catch and surface as CLI exit code 2. */
export function preparePayload(
  input: unknown,
  cacheKey?: string,
  planOpts: { bytesPerFrame?: number; ecc?: "L" | "M" | "Q" | "H" } = {},
): CacheEntry {
  // Cache hit only when the caller did NOT override the bucket strategy —
  // a re-plan with the same (totalLen, planOpts) would yield an identical
  // plan, but we sidestep the question entirely by skipping the cache for
  // any non-empty planOpts.
  const hasOverride = planOpts.bytesPerFrame !== undefined || planOpts.ecc !== undefined;
  if (cacheKey && !hasOverride) {
    const hit = payloadCache.get(cacheKey);
    if (hit) return hit;
  }
  const result = validateLabRecord(input);
  if (!result.ok) {
    const e = new Error(`schema validation failed: ${result.missing.join("; ")}`);
    (e as Error & { code?: string }).code = "SCHEMA_VALIDATION_FAILED";
    throw e;
  }
  const record: LabRecord = result.record;
  // Reuse the canonical bytes validate() already produced. Computing
  // canonicalize(record) here would double the work and — worse — could
  // diverge if a future change altered one path but not the other.
  const payload = result.bytes;
  const payloadFnv = fnv1a(payload);
  // Plan from the canonical byte count. Split-required (>2 MB) and other
  // strategy errors propagate up — the CLI maps them to exit code 2.
  const plan = planPayloadSize(payload.length, planOpts);
  const entry: CacheEntry = { payload, payloadFnv, plan, ts: Date.now() };
  if (cacheKey && !hasOverride) payloadCache.set(cacheKey, entry);
  return entry;
}

/** Drive the LT encoder and yield packed frames as an AsyncIterable.
 *  Generation is bumped BEFORE iteration starts, so consumers that hold
 *  the iterator can check `currentGeneration()` and bail out if the
 *  operator restarted. */
export async function* startStream(
  input: unknown,
  cacheKey: string | undefined,
  opts: StreamOpts = {},
): AsyncGenerator<Frame> {
  const gen = bumpGeneration();
  const entry = preparePayload(input, cacheKey, {
    bytesPerFrame: opts.bytesPerFrame,
    ecc: undefined,
  });

  const { plan, payload, payloadFnv } = entry;
  const sessionId = (opts.sessionId ?? ((Math.random() * 0xffff) | 0)) & 0xffff;

  // The plan is the single source of truth for (k, blockLen, qrVersion).
  // Pass plan.k so the LTEncoder uses the bucket-strategy block count
  // rather than recomputing it from payload+blockLen.
  const enc = new LTEncoder(payload, plan.blockLen, sessionId, plan.k);

  // Decide how many frames to emit. Default comes from the plan's
  // expectedFrames (= ceil(k·1.18) + 4); an explicit opts.stopAfterFrames
  // overrides for tests / streaming mode.
  const stopAfter = opts.stopAfterFrames ?? plan.expectedFrames;

  for (let seq = opts.startSeq ?? 0; seq < stopAfter; seq++) {
    const block = enc.encode(seq);
    const header: FrameHeader = {
      sessionId,
      seq,
      k: enc.k,
      blockLen: plan.blockLen,
      totalLen: payload.length,
      payloadFnv,
    };
    const packed = packFrame(header, block);
    // Cadence — PNG writer paces itself too, but yielding with a delay keeps
    // terminal preview modes sane.
    if (opts.fps && opts.fps > 0 && seq > (opts.startSeq ?? 0)) {
      const periodMs = Math.max(1, Math.round(1000 / opts.fps));
      await new Promise((r) => setTimeout(r, periodMs));
    }
    yield { seq, sessionId, bytes: packed, header };
    // Race guard: if a newer generation started, stop emitting.
    if (currentGeneration() !== gen) return;
  }
}

/** Read a finished stream synchronously into an array (test/dev helper). */
export async function drainStream(
  input: unknown,
  cacheKey: string | undefined,
  opts: StreamOpts = {},
): Promise<Frame[]> {
  const out: Frame[] = [];
  for await (const frame of startStream(input, cacheKey, opts)) {
    out.push(frame);
  }
  return out;
}