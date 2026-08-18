// Decode worker — one bitmap in, protocol frame bytes out.
//
// Decoding is the expensive half of the receive loop (QR locate + Reed-Solomon)
// and it must stay off the main thread: a stalled main thread stops
// requestVideoFrameCallback, which stops capture, which drops frames the
// sender will never resend (one-way channel, no back-channel).
//
// The pool in scan.ts tracks which worker is busy and simply skips capture
// while all are occupied — dropping a frame costs time, never correctness,
// because the fountain stream is endless.

/// <reference lib="webworker" />

import { decodeQrBytes } from "./decoder.js";

export interface DecodeRequest {
  /** Monotonic frame id; -1 is a warm-up ping that must not be decoded. */
  id: number;
  /** Transferred RGBA buffer from canvas getImageData(). */
  buf: ArrayBuffer;
  w: number;
  h: number;
}

export interface DecodeResponse {
  id: number;
  bytes: Uint8Array | null;
}

const ctx = self as unknown as DedicatedWorkerGlobalScope;

ctx.onmessage = (e: MessageEvent<DecodeRequest>) => {
  const { id, buf, w, h } = e.data;

  // Warm-up ping: JIT the decode path and page in the worker before the first
  // real frame, without touching the frame counter on the main thread.
  if (id === -1) {
    ctx.postMessage({ id: -1, bytes: null } satisfies DecodeResponse);
    return;
  }

  let bytes: Uint8Array | null = null;
  try {
    bytes = decodeQrBytes(new Uint8ClampedArray(buf), w, h);
  } catch {
    // A malformed bitmap must never kill the worker — the slot has to return
    // to the pool or the pool silently shrinks to zero and capture dies.
    bytes = null;
  }

  ctx.postMessage({ id, bytes } satisfies DecodeResponse);
};
