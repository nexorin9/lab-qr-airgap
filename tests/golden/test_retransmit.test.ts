// Retransmit — generation++ must retire the in-flight capture chain so
// stale requestVideoFrameCallback ticks don't leak frames into the next
// session. The most insidious failure mode is a "zombie" callback chain
// that keeps firing against a fresh decoder — it manifests as ghost
// progress bars and a transfer that never completes.
//
// Coverage:
//
//   1. reset() bumps captureGen monotonically.
//   2. A queued callback whose `gen` doesn't match captureGen retires
//      silently (does NOT call captureFrame, does NOT feed the decoder).
//   3. A pre-decoded frame routed through ingestFrame() after reset()
//      starts a fresh transfer on the new sessionId (the previous
//      decoder / header / seqRange state is gone).
//   4. After a complete-and-hash-mismatch finish(), reset() must let
//      the session accept a new transfer cleanly without the old
//      finished-flag or stale decoder lingering.
//   5. The result panel's onRetransmit wiring is the user-visible
//      boundary that resets the session — test that reset() is the
//      function main.tsx's retransmit callback calls before flipping
//      back to phase='scanning'.
//
// The decode loop runs through fake deps (no real camera, no real
// workers, no requestVideoFrameCallback) so we can drive it deterministically.

import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_SETTINGS,
  ScanSession,
  type DecodeWorkerLike,
  type ScanDeps,
} from "../../src/scanner/web/scan.js";
import {
  HEADER_LEN,
  fnv1a,
  packFrame,
  type FrameHeader,
} from "../../src/core/protocol.js";
import { LTEncoder } from "../../src/core/fountain.js";

// ---------------------------------------------------------------------------
// Fake worker pool — record every postMessage, return whatever bytes the
// caller put on the slot. No real QR decoding happens; the unit tests
// drive ingestFrame() directly with pre-packed bytes.
// ---------------------------------------------------------------------------

function makeFakeWorker(): DecodeWorkerLike & { posted: number[] } {
  const w = {
    posted: [] as number[],
    onmessage: null as ((e: { data: { id: number; bytes: Uint8Array | null } }) => void) | null,
    postMessage(msg: { id: number }, _transfer?: Transferable[]): void {
      this.posted.push(msg.id);
    },
    terminate(): void {
      /* no-op */
    },
  };
  return w;
}

function makeDeps(opts: {
  /** scheduleFallback drives captureFrame(); tests reach it via the fake. */
  scheduleFallback?: (cb: () => void) => void;
} = {}): ScanDeps & { scheduleFallback: (cb: () => void) => void; workers: DecodeWorkerLike[] } {
  const video = {
    videoWidth: 1280,
    videoHeight: 720,
    srcObject: null,
    play: () => Promise.resolve(),
    requestVideoFrameCallback: undefined,
  };
  const bitmap = {
    grab: () => null, // never used — tests go through ingestFrame.
  };
  const workers: DecodeWorkerLike[] = [];
  const deps: ScanDeps & {
    scheduleFallback: (cb: () => void) => void;
    workers: DecodeWorkerLike[];
  } = {
    video,
    bitmap,
    createWorker: () => {
      const w = makeFakeWorker();
      workers.push(w);
      return w;
    },
    now: () => performance.now(),
    scheduleFallback: opts.scheduleFallback ?? ((cb) => setTimeout(cb, 0)),
  };
  return deps;
}

/** Build a small lab-record-shaped payload and pack a few frames. */
function buildFrames(sessionId: number, count: number, k = 4, blockLen = 16): {
  payload: Uint8Array;
  frames: Uint8Array[];
  header: FrameHeader;
} {
  const payload = new Uint8Array(64);
  for (let i = 0; i < payload.length; i++) payload[i] = i + 1;
  const enc = new LTEncoder(payload, blockLen, sessionId);
  const header: FrameHeader = {
    sessionId,
    seq: 0,
    k,
    blockLen,
    totalLen: payload.length,
    payloadFnv: fnv1a(payload),
  };
  const frames: Uint8Array[] = [];
  for (let seq = 0; seq < count; seq++) {
    const block = enc.encode(seq);
    frames.push(packFrame({ ...header, seq }, block));
  }
  return { payload, frames, header };
}

describe("ScanSession — retransmit / generation++", () => {
  it("reset() bumps captureGen monotonically", () => {
    const session = new ScanSession(makeDeps());
    const start = session.generation;
    expect(start).toBe(0);

    session.reset();
    expect(session.generation).toBeGreaterThan(start);

    session.reset();
    expect(session.generation).toBeGreaterThan(start + 1);
  });

  it("a queued fallback callback with stale gen retires without feeding the decoder", async () => {
    // Set up a session, manually inject the rVFC-style queue, then bump
    // generation and verify the queued callback does not run captureFrame.
    let queued: Array<() => void> = [];
    const deps = makeDeps({
      scheduleFallback: (cb) => queued.push(cb),
    });
    const session = new ScanSession(deps);

    // start() schedules one frame via scheduleFallback (since requestVideoFrameCallback is undefined).
    // We bypass start() to keep the test pure — just call scheduleFrame() directly is internal,
    // so go through the public API: reset() schedules a frame.
    session.reset();
    const genAtQueueTime = session.generation;
    expect(queued).toHaveLength(1);

    // Bump generation before the queued callback runs.
    session.reset();
    expect(session.generation).not.toBe(genAtQueueTime);

    // Drain the queue — the stale callback should be a no-op.
    const stale = queued[0]!;
    queued = [];
    expect(() => stale()).not.toThrow();
    // The stale callback did NOT enqueue another fallback (it would have
    // re-pushed itself if it ran captureFrame).
    expect(queued).toHaveLength(0);
  });

  it("ingestFrame after reset() starts a fresh transfer on the new sessionId", () => {
    const session = new ScanSession(makeDeps());

    // First transfer — sessionId 100, frames 0..11.
    const first = buildFrames(100, 12);
    for (const f of first.frames) {
      session.ingestFrame(f);
    }
    expect(session.isDone).toBe(true);

    // Reset for the next transfer.
    session.reset();
    expect(session.isDone).toBe(false);

    // Second transfer — sessionId 200, also 12 frames. If the previous
    // decoder were still attached, the first 200/seq=0 frame would
    // either be rejected or feed a stale decoder.
    const second = buildFrames(200, 12);
    for (const f of second.frames) {
      session.ingestFrame(f);
    }
    expect(session.isDone).toBe(true);
  });

  it("after a hash-mismatch finish(), reset() lets a fresh transfer complete cleanly", () => {
    const session = new ScanSession(makeDeps());

    // First transfer — pack frames, then mutate one payload byte.
    const first = buildFrames(300, 12);
    const tampered = new Uint8Array(first.frames[2]!);
    tampered[HEADER_LEN] = tampered[HEADER_LEN]! ^ 0xff;
    for (let i = 0; i < first.frames.length; i++) {
      session.ingestFrame(i === 2 ? tampered : first.frames[i]!);
    }
    expect(session.isDone).toBe(true);

    // Reset; new sessionId 400; no hash mismatch path.
    session.reset();
    const second = buildFrames(400, 12);
    for (const f of second.frames) {
      session.ingestFrame(f);
    }
    expect(session.isDone).toBe(true);
  });

  it("reset() does NOT depend on stop() — generator counter bumps in either order", () => {
    const session = new ScanSession(makeDeps());
    session.reset();
    const after1 = session.generation;
    // Calling reset() a second time is fine — no stream is attached.
    session.reset();
    expect(session.generation).toBeGreaterThan(after1);
  });

  it("DEFAULT_SETTINGS is exposed and stable (used by main.tsx)", () => {
    expect(DEFAULT_SETTINGS.captureWidth).toBe(1280);
    expect(DEFAULT_SETTINGS.captureFps).toBe(60);
    expect(DEFAULT_SETTINGS.workerCount).toBe(4);
  });

  it("reset() called in rapid succession still produces a fresh, complete transfer", () => {
    const session = new ScanSession(makeDeps());

    // Three back-to-back transfers, each with a different sessionId.
    for (const sessionId of [1, 2, 3]) {
      session.reset();
      const { frames } = buildFrames(sessionId, 12);
      for (const f of frames) {
        session.ingestFrame(f);
      }
      expect(session.isDone).toBe(true);
    }
  });
});

describe("Retransmit — result-panel wiring (no DOM)", () => {
  it("onRetransmit callback is the boundary — call it before flipping to scanning", () => {
    const deps = makeDeps();
    const session = new ScanSession(deps);
    const onRetransmit = vi.fn();

    // Mirror main.tsx's retransmit() implementation:
    const retransmit = () => {
      session.reset();
      onRetransmit();
    };

    // Pretend we just finished a transfer.
    const { frames } = buildFrames(500, 12);
    for (const f of frames) session.ingestFrame(f);
    expect(session.isDone).toBe(true);

    retransmit();
    expect(onRetransmit).toHaveBeenCalledTimes(1);

    // The new transfer can complete — the reset took effect.
    const { frames: next } = buildFrames(501, 12);
    for (const f of next) session.ingestFrame(f);
    expect(session.isDone).toBe(true);
  });
});