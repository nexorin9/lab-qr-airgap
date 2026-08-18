// Payload cache facade.
//
// The actual cache lives inside src/encoder/stream.ts (payloadCache Map +
// CacheEntry { payload, payloadFnv, plan, ts }). This facade re-exports
// the public surface so callers — e.g. the stream_server, future CLI
// flow preview handlers — can talk to it without importing stream.ts
// (which transitively pulls in LT encoder + planPayloadSize, neither of
// which a pure cache consumer needs).
//
// send/main.ts's `payloadCache` is keyed by the input file URL; we use
// the same convention so the encode CLI's "restart stream without
// re-reading the file" path works on both PNG and stream:web modes.

import {
  preparePayload,
  _peekCache,
  _resetStreamState,
} from "./stream.js";

export interface CachedPayload {
  payload: Uint8Array;
  payloadFnv: number;
  plan: { k: number; blockLen: number; qrVersion: number; ecc: "L" | "M" | "Q" | "H"; expectedFrames: number };
  ts: number;
}

/** Build (or fetch) a cache entry for the given input. */
export function getOrBuild(
  input: unknown,
  cacheKey: string,
  planOpts: { bytesPerFrame?: number; ecc?: "L" | "M" | "Q" | "H" } = {},
): CachedPayload {
  return preparePayload(input, cacheKey, planOpts) as unknown as CachedPayload;
}

/** Inspect the cache without rebuilding. */
export function peek(cacheKey: string): CachedPayload | undefined {
  return _peekCache(cacheKey) as unknown as CachedPayload | undefined;
}

/** Test helper. */
export function _resetForTests(): void {
  _resetStreamState();
}