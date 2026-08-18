// LT fountain robustness — the receiver must rebuild a payload even when
// a meaningful fraction of frames is lost to camera motion, glare, or
// QR refresh jitter. Drop rates 0/10/20/30% × 100 trials; ≥95% peel
// completion required. Per-trial seeds make failures reproducible.
//
// Test config rationale:
//   - totalLen=64, k=4, blockLen=16 → small, fast, deterministic; the LT
//     robust-soliton distribution only behaves predictably here.
//   - blockLen is forced to 4-byte aligned (encoder invariant); 16 is
//     the working minimum for k=4 source-block decoding experiments.

import { describe, expect, it } from "vitest";
import { fnv1a, splitmix32 } from "../../src/core/protocol.js";
import { LTDecoder, LTEncoder } from "../../src/core/fountain.js";

interface TrialConfig {
  readonly totalLen: number;
  readonly k: number;
  readonly blockLen: number;
  readonly sessionId: number;
  readonly dropRate: number;
  readonly trials: number;
}

function nextPayload(rnd: () => number, totalLen: number): Uint8Array {
  const out = new Uint8Array(totalLen);
  for (let i = 0; i < totalLen; i++) out[i] = rnd() & 0xff;
  return out;
}

function runOne(cfg: TrialConfig, trialIndex: number): boolean {
  // Per-trial master seed: stable across CI runs and locally.
  const masterSeed =
    (cfg.sessionId * 1_000_003) ^ (cfg.k * 17) ^ (cfg.blockLen * 31) ^ trialIndex;
  const master = splitmix32(masterSeed);
  const payload = nextPayload(master, cfg.totalLen);

  // Drain budget: ceil(k · 1.18 / (1 - dropRate)) + slack.
  const totalFrames = Math.ceil(
    cfg.k * 1.18 * (1 / (1 - cfg.dropRate)) + cfg.k * 2,
  );

  const enc = new LTEncoder(payload, cfg.blockLen, cfg.sessionId);
  const dec = new LTDecoder(cfg.k, cfg.blockLen, cfg.sessionId, cfg.totalLen);

  for (let seq = 0; seq < totalFrames; seq++) {
    if (master() < cfg.dropRate * 2 ** 32) continue;
    const block = enc.encode(seq);
    dec.addFrame(seq, block);
    if (dec.isComplete) break;
  }

  if (!dec.isComplete) return false;
  const assembled = dec.assemble();
  if (assembled === null) return false;
  for (let i = 0; i < cfg.totalLen; i++) {
    if (assembled[i] !== payload[i]) return false;
  }
  if (fnv1a(assembled) !== fnv1a(payload)) return false;
  return true;
}

function sweep(
  label: string,
  dropRate: number,
): { pass: number; total: number; rate: number } {
  const cfg: TrialConfig = {
    totalLen: 64,
    k: 4,
    blockLen: 16,
    sessionId: 1,
    dropRate,
    trials: 100,
  };
  let pass = 0;
  for (let i = 0; i < cfg.trials; i++) if (runOne(cfg, i)) pass++;
  return { pass, total: cfg.trials, rate: pass / cfg.trials };
}

describe("LTDecoder / LTEncoder robustness sweeps", () => {
  // 95% threshold is the production acceptance bar; below that we
  // suspect either a deterministic seed-drift bug or a missing robustness
  // fix in the cascade.
  it("drop=0%:  ≥95% peel completion across 100 trials", () => {
    const r = sweep("0%", 0);
    // 0% drops must always pass — production code path with no losses.
    expect(r.rate).toBe(1);
  });

  it("drop=10%: ≥95% peel completion across 100 trials", () => {
    const r = sweep("10%", 0.10);
    expect(r.rate).toBeGreaterThanOrEqual(0.95);
  });

  it("drop=20%: ≥95% peel completion across 100 trials", () => {
    const r = sweep("20%", 0.20);
    expect(r.rate).toBeGreaterThanOrEqual(0.95);
  });

  it("drop=30%: ≥95% peel completion across 100 trials", () => {
    const r = sweep("30%", 0.30);
    expect(r.rate).toBeGreaterThanOrEqual(0.95);
  });
});
