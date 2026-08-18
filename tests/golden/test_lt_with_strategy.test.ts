// LTDecoder / LTEncoder · strategy-driven robustness sweep.
//
// What we exercise:
//   The Task 16 plan picks (k=128, blockLen=1024) for payloads in the
//   64 KB–512 KB bucket — i.e. the QRv21 case. This test feeds a payload
//   sized so the plan lands exactly on k=128, drops 30% of frames, and
//   demands ≥95% peel completion across 100 randomised trials.
//
// Why a separate test from test_fountain.test.ts:
//   test_fountain sweeps a toy configuration (k=4, blockLen=16) — it's a
//   micro-benchmark for the LT core. test_lt_with_strategy targets the
//   plan's working point: realistic blockLen (1024) and a k large enough
//   that the robust-soliton distribution actually behaves like one. If
//   the strategy ever produces a (k, blockLen) pair that breaks 30% loss
//   recovery, this test catches it.

import { describe, expect, it } from "vitest";

import { fnv1a, splitmix32 } from "../../src/core/protocol.js";
import { LTDecoder, LTEncoder } from "../../src/core/fountain.js";
import { planPayloadSize } from "../../src/core/payload_strategy.js";

interface TrialConfig {
  readonly totalLen: number;
  readonly k: number;
  readonly blockLen: number;
  readonly sessionId: number;
  readonly dropRate: number;
  readonly trials: number;
  readonly qrVersion: number;
}

function nextPayload(rnd: () => number, totalLen: number): Uint8Array {
  const out = new Uint8Array(totalLen);
  for (let i = 0; i < totalLen; i++) out[i] = rnd() & 0xff;
  return out;
}

function runOne(cfg: TrialConfig, trialIndex: number): boolean {
  const masterSeed =
    (cfg.sessionId * 1_000_003) ^ (cfg.k * 17) ^ (cfg.blockLen * 31) ^ trialIndex;
  const master = splitmix32(masterSeed);
  const payload = nextPayload(master, cfg.totalLen);

  const totalFrames = Math.ceil(cfg.k * 1.18 * (1 / (1 - cfg.dropRate)) + cfg.k * 2);

  const enc = new LTEncoder(payload, cfg.blockLen, cfg.sessionId, cfg.k);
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
  if (assembled.length !== cfg.totalLen) return false;
  for (let i = 0; i < cfg.totalLen; i++) {
    if (assembled[i] !== payload[i]) return false;
  }
  if (fnv1a(assembled) !== fnv1a(payload)) return false;
  return true;
}

describe("LTEncoder with PayloadPlan(k=128, blockLen=1024)", () => {
  // Working point of the QRv32 bucket: 128 KB payload ÷ 1024 B/block = 128 blocks.
  // (The task spec mentioned QRv21 for this bucket but the qrcode library's
  // byte-mode capacity at v21 is only 664 bytes — too small for a 1044-byte
  // frame. Strategy uses v32 instead, which has L capacity 1338 bytes.)
  const cfg: TrialConfig = {
    totalLen: 128 * 1024,
    k: 128,
    blockLen: 1024,
    sessionId: 0xc01d,
    dropRate: 0.30,
    trials: 100,
    qrVersion: 32,
  };

  it("planPayloadSize picks exactly this (k, blockLen, qrVersion) pair", () => {
    const plan = planPayloadSize(cfg.totalLen);
    expect(plan.k).toBe(cfg.k);
    expect(plan.blockLen).toBe(cfg.blockLen);
    expect(plan.qrVersion).toBe(cfg.qrVersion);
  });

  it("30% drop × 100 trials → ≥95% peel completion (robust-soliton gate)", () => {
    let pass = 0;
    for (let i = 0; i < cfg.trials; i++) {
      if (runOne(cfg, i)) pass++;
    }
    const rate = pass / cfg.trials;
    expect(rate, `peel rate ${rate.toFixed(3)} below 95% threshold`).toBeGreaterThanOrEqual(0.95);
  }, 60_000);

  it("LTEncoder accepts plan-provided k (k != derived from payload+blockLen)", () => {
    // 8 KB payload / 1024 blockLen → derived k=8; we explicitly ask for k=128.
    // LTEncoder must honour the plan and pad the trailing 120 blocks with zeros.
    const payload = new Uint8Array(8 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff;
    const enc = new LTEncoder(payload, 1024, 0xbeef, 128);
    expect(enc.k).toBe(128);

    const dec = new LTDecoder(128, 1024, 0xbeef, 8 * 1024);
    const totalFrames = Math.ceil(128 * 1.18 * (1 / 0.7) + 128 * 2);
    for (let seq = 0; seq < totalFrames; seq++) {
      const block = enc.encode(seq);
      dec.addFrame(seq, block);
      if (dec.isComplete) break;
    }
    expect(dec.isComplete).toBe(true);
    const assembled = dec.assemble();
    expect(assembled).not.toBeNull();
    expect(assembled!.length).toBe(8 * 1024);
    for (let i = 0; i < payload.length; i++) {
      expect(assembled![i]).toBe(payload[i]);
    }
    expect(fnv1a(assembled!)).toBe(fnv1a(payload));
  }, 60_000);

  it("rejects plan k smaller than ceil(payload.length / blockLen)", () => {
    // 128 KB / 1024 = 128; asking for k=64 violates the coverage invariant.
    const payload = new Uint8Array(128 * 1024);
    expect(() => new LTEncoder(payload, 1024, 1, 64)).toThrow(/plan k=64 too small/);
  });

  it("rejects plan k > 16-bit frame-header field", () => {
    const payload = new Uint8Array(1024);
    expect(() => new LTEncoder(payload, 1024, 1, 0x10000)).toThrow(/exceeds 16-bit/);
  });

  it("rejects non-integer plan k", () => {
    const payload = new Uint8Array(1024);
    expect(() => new LTEncoder(payload, 1024, 1, 12.5)).toThrow(/positive integer/);
  });
});
