// LT fountain extreme loss — at 90% drop rate, the receiver CANNOT
// rebuild the payload from the budget we give it. The decoder must
// surface this LOUDLY, never silently produce a half-correct or wrong
// payload that downstream code would happily write to LIS.
//
// "Silent success" guard: if the decoder ever reports isComplete=true
// after a 90% drop sweep, the production code path (scan.ts / scan-cli)
// would call assemble() and write garbage into the patient record.
// This test pins that failure as a loud, named error rather than a
// passing assertion with bad data.
//
// Test outline (50 trials at 90% drop):
//   1. Stream a budget of 200 frames through the decoder with 90%
//      drops simulated.
//   2. Assert isComplete is FALSE (or, if the decoder ever reports
//      true, the assembled payload must NOT match the input — catch
//      silent success).
//   3. Assert assemble() returns NULL (not a wrong-payload Uint8Array).
//   4. Wrap assemble() in a production-style guard that throws an
//      explicit "expected frames not collected" error if the budget is
//      exhausted without isComplete flipping true.

import { describe, expect, it } from "vitest";
import { splitmix32 } from "../../src/core/protocol.js";
import { LTDecoder, LTEncoder } from "../../src/core/fountain.js";

interface TrialConfig {
  readonly totalLen: number;
  readonly k: number;
  readonly blockLen: number;
  readonly sessionId: number;
  readonly dropRate: number;
  readonly budget: number;
}

/** Production guard: the wrapper that scan.ts / scan-cli should call.
 *  Throws an explicit named error rather than returning a partial
 *  payload that would be written to LIS. */
function collectOrThrow(
  enc: LTEncoder,
  dec: LTDecoder,
  budget: number,
  dropRnd: () => number,
): Uint8Array {
  for (let seq = 0; seq < budget; seq++) {
    // splitmix32 returns u32; normalize to [0,1) before thresholding.
    if (dropRnd() / 2 ** 32 < 0.9) continue;
    const block = enc.encode(seq);
    dec.addFrame(seq, block);
    if (dec.isComplete) break;
  }
  if (!dec.isComplete) {
    throw new Error(
      `expected frames not collected: solved ${dec.solvedCount}/${dec.k}, ` +
        `framesNew=${dec.framesNew}, framesDup=${dec.framesDup}`,
    );
  }
  const out = dec.assemble();
  if (out === null) {
    // Should be unreachable once isComplete is true, but guard anyway.
    throw new Error(
      `expected frames not collected: isComplete=true but assemble()=null`,
    );
  }
  return out;
}

describe("LTDecoder extreme loss — 90% drop rate must fail loudly", () => {
  // Single-cell deep sweep: k=128, blockLen=64, 90% drop, 50 trials.
  // Budget=500 yields ~50 frames received, well below k*1.18 ≈ 151
  // — peel is mathematically impossible, so EVERY trial must throw.
  const cfg: TrialConfig = {
    totalLen: 128 * 64,
    k: 128,
    blockLen: 64,
    sessionId: 1,
    dropRate: 0.9,
    budget: 500,
  };

  it("never silently succeeds over 50 trials at 90% drop", () => {
    let silentSuccesses = 0;
    let explicitFailures = 0;
    const observedSolves: number[] = [];

    for (let trial = 0; trial < 50; trial++) {
      // Per-trial seed: stable across CI/local runs.
      const seed = (cfg.sessionId * 1_000_003) ^ (cfg.k * 17) ^ trial;
      const masterRnd = splitmix32(seed);
      const payload = new Uint8Array(cfg.totalLen);
      for (let i = 0; i < cfg.totalLen; i++) payload[i] = masterRnd() & 0xff;
      const dropRnd = splitmix32(seed ^ 0x55555555);

      const enc = new LTEncoder(payload, cfg.blockLen, cfg.sessionId);
      const dec = new LTDecoder(cfg.k, cfg.blockLen, cfg.sessionId, cfg.totalLen);

      let threw = false;
      try {
        collectOrThrow(enc, dec, cfg.budget, dropRnd);
      } catch (e) {
        threw = true;
        // Error message MUST name the failure mode.
        expect((e as Error).message).toMatch(/expected frames not collected/);
      }

      if (threw) explicitFailures++;
      else silentSuccesses++;

      observedSolves.push(dec.solvedCount);
    }

    // At 90% drop rate, EVERY trial must throw. Zero silent successes
    // tolerated — a single one means the decoder could silently emit
    // garbage to LIS under realistic glare.
    expect(silentSuccesses).toBe(0);
    expect(explicitFailures).toBe(50);
  });

  it("assemble() returns null (never a wrong-payload Uint8Array) when incomplete", () => {
    const enc = new LTEncoder(new Uint8Array(64), 16, 1);
    const dec = new LTDecoder(4, 16, 1, 64);

    // Feed 5 frames with 90% drop — guaranteed not enough to peel k=4.
    // splitmix32 returns u32; normalize to [0,1) before thresholding.
    const rnd = splitmix32(42);
    for (let seq = 0; seq < 5; seq++) {
      if (rnd() / 2 ** 32 < 0.9) continue;
      const block = enc.encode(seq);
      dec.addFrame(seq, block);
    }
    expect(dec.isComplete).toBe(false);
    const out = dec.assemble();
    expect(out).toBeNull();
  });

  it("isComplete=false after exhausting a generous budget at 90% drop", () => {
    // 90% drop with budget=500 frames (effective ~50 frames received);
    // k=128 means we need ~150+ independent frames to peel. Always
    // incomplete.
    const payload = new Uint8Array(128 * 64);
    const enc = new LTEncoder(payload, 64, 7);
    const dec = new LTDecoder(128, 64, 7, payload.length);

    const rnd = splitmix32(0xdeadbeef);
    let received = 0;
    for (let seq = 0; seq < 500; seq++) {
      // splitmix32 returns u32; normalize to [0,1) before thresholding.
      if (rnd() / 2 ** 32 < 0.9) continue;
      const block = enc.encode(seq);
      dec.addFrame(seq, block);
      received++;
      if (dec.isComplete) break;
    }
    expect(dec.isComplete).toBe(false);
    expect(received).toBeGreaterThanOrEqual(30); // sanity: we did receive some
    expect(dec.solvedCount).toBeLessThan(128); // never solved everything
  });
});
