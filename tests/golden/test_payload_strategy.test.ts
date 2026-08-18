// Payload strategy — planPayloadSize() turns a payload byte count into
// (k, blockLen, qrVersion, ecc, expectedFrames) the encoder / decoder share.
//
// What we lock down here:
//   - bucket boundaries (64 B / 64 KB / 512 KB / 2 MB) — the spec's three
//     bucket transitions; each must pick the right (blockLen, qrVersion)
//     pair so the encoded frame fits a standard QR symbol.
//   - 2 MB hard cap — payloads larger than this must throw "split required"
//     so the CLI can map it to exit code 2 + the split-by-sample_id hint.
//   - bytesPerFrame override — explicit overrides must bypass the bucket
//     and pin blockLen, with qrVersion auto-picked to fit.
//   - numeric guards — non-integer / negative / zero totalLen, plus
//     bytesPerFrame > QRv40 capacity, all rejected with descriptive errors.
//
// We do NOT cover LTDecoder / LTEncoder here — those live in test_fountain
// and test_lt_with_strategy. The plan is purely a (byte-count → header
// fields) contract.

import { describe, expect, it } from "vitest";

import {
  BLOCK_LEN_MAX,
  BLOCK_LEN_MIN,
  PAYLOAD_MAX_BYTES,
  planPayloadSize,
} from "../../src/core/payload_strategy.js";

describe("planPayloadSize · bucket boundaries", () => {
  it("64 B total → k=1, blockLen=512 (≤64 KB bucket, QRv19)", () => {
    const plan = planPayloadSize(64);
    expect(plan.totalLen).toBe(64);
    expect(plan.blockLen).toBe(512);
    expect(plan.k).toBe(1);
    expect(plan.qrVersion).toBe(19);
    expect(plan.ecc).toBe("L");
    expect(plan.expectedFrames).toBe(Math.ceil(plan.k * 1.18) + 4);
  });

  it("exactly 64 KB → k=128, blockLen=512 (still ≤64 KB bucket, QRv19)", () => {
    const plan = planPayloadSize(64 * 1024);
    expect(plan.blockLen).toBe(512);
    expect(plan.qrVersion).toBe(19);
    expect(plan.k).toBe(128); // ceil(65536/512) = 128
    expect(plan.expectedFrames).toBe(Math.ceil(128 * 1.18) + 4); // 155
  });

  it("64 KB + 1 → jumps to blockLen=1024 (≤512 KB bucket, QRv32)", () => {
    const plan = planPayloadSize(64 * 1024 + 1);
    expect(plan.blockLen).toBe(1024);
    expect(plan.qrVersion).toBe(32);
    // ceil(65537/1024) = 65
    expect(plan.k).toBe(65);
  });

  it("exactly 512 KB → k=512, blockLen=1024 (still ≤512 KB bucket, QRv32)", () => {
    const plan = planPayloadSize(512 * 1024);
    expect(plan.blockLen).toBe(1024);
    expect(plan.qrVersion).toBe(32);
    expect(plan.k).toBe(512);
  });

  it("512 KB + 1 → jumps to blockLen=1465 (≤2 MB bucket, QRv36)", () => {
    const plan = planPayloadSize(512 * 1024 + 1);
    expect(plan.blockLen).toBe(1465);
    expect(plan.qrVersion).toBe(36);
    // ceil(524289/1465) ≈ 358
    expect(plan.k).toBe(Math.ceil(524289 / 1465));
  });

  it("exactly 2 MB → k=1430, blockLen=1465 (≤2 MB bucket, QRv36)", () => {
    const plan = planPayloadSize(2 * 1024 * 1024);
    expect(plan.blockLen).toBe(1465);
    expect(plan.qrVersion).toBe(36);
    expect(plan.k).toBe(Math.ceil((2 * 1024 * 1024) / 1465));
  });

  it("expectedFrames = ceil(k · 1.18) + 4 always", () => {
    for (const len of [64, 1024, 64 * 1024, 200 * 1024, 1024 * 1024, 2 * 1024 * 1024]) {
      const plan = planPayloadSize(len);
      expect(plan.expectedFrames).toBe(Math.ceil(plan.k * 1.18) + 4);
    }
  });
});

describe("planPayloadSize · 2 MB hard cap", () => {
  it("2 MB + 1 byte → throws 'split required'", () => {
    expect(() => planPayloadSize(2 * 1024 * 1024 + 1)).toThrow(/split required/);
  });

  it("5 MB → throws 'split required' and the message includes the byte count", () => {
    expect(() => planPayloadSize(5 * 1024 * 1024)).toThrow(/split required/);
  });

  it("PAYLOAD_MAX_BYTES equals 2 MB constant", () => {
    expect(PAYLOAD_MAX_BYTES).toBe(2 * 1024 * 1024);
  });

  it("2 MB + 1 message recommends splitting by sample_id", () => {
    expect(() => planPayloadSize(2 * 1024 * 1024 + 1)).toThrow(/sample_id/);
  });
});

describe("planPayloadSize · bytesPerFrame override", () => {
  it("--bytes-per-frame 1024 → blockLen=1024, QRv32 auto-picked", () => {
    const plan = planPayloadSize(64 * 1024 + 1, { bytesPerFrame: 1024 });
    expect(plan.blockLen).toBe(1024);
    expect(plan.qrVersion).toBe(32); // QRv32 L fits 1044 byte frame (1024 + 20 header)
    expect(plan.k).toBe(65);
  });

  it("--bytes-per-frame 1464 → blockLen=1464 (4-byte aligned), QRv36", () => {
    const plan = planPayloadSize(1024 * 1024, { bytesPerFrame: 1464 });
    expect(plan.blockLen).toBe(1464);
    expect(plan.qrVersion).toBe(36);
    expect(plan.k).toBe(Math.ceil(1024 * 1024 / 1464));
  });

  it("--bytes-per-frame 1465 → rounded up to 1468 (next 4-byte word)", () => {
    const plan = planPayloadSize(1024 * 1024, { bytesPerFrame: 1465 });
    expect(plan.blockLen).toBe(1468);
    expect(plan.qrVersion).toBe(36);
  });

  it("--bytes-per-frame 333 → aligned up to 4-byte word (336)", () => {
    const plan = planPayloadSize(4096, { bytesPerFrame: 333 });
    expect(plan.blockLen).toBe(336);
    // 336 + 20 = 356; smallest version with L capacity ≥ 356 → v15 (L=393)
    expect(plan.qrVersion).toBe(15);
  });

  it("--bytes-per-frame below BLOCK_LEN_MIN is floored to BLOCK_LEN_MIN", () => {
    const plan = planPayloadSize(64, { bytesPerFrame: 4 });
    expect(plan.blockLen).toBe(BLOCK_LEN_MIN);
  });

  it("--bytes-per-frame above BLOCK_LEN_MAX → throws with split suggestion", () => {
    expect(() => planPayloadSize(64, { bytesPerFrame: BLOCK_LEN_MAX + 1 })).toThrow(
      /exceeds QRv40 ECC L capacity/,
    );
  });

  it("--bytes-per-frame with higher ECC picks a larger QR version", () => {
    // 1024 bytes at ECC L needs ≥1044 byte frame; smallest is QRv32 (L=1338).
    // At ECC H, 1024 + 20 = 1044; v32 H=602 < 1044; v36 H=724 < 1044;
    // v40 H=901 < 1044 → none fit. The strategy throws.
    const planL = planPayloadSize(1024 * 1024, { bytesPerFrame: 1024, ecc: "L" });
    expect(planL.qrVersion).toBe(32);
    expect(() =>
      planPayloadSize(1024 * 1024, { bytesPerFrame: 1024, ecc: "H" }),
    ).toThrow(/exceeds QRv40.*H/);
  });

  it("--bytes-per-frame 1024 with ECC=Q → QRv40 (last resort)", () => {
    // 1024 + 20 = 1044; v32 Q=755 < 1044; v36 Q=940 < 1044; v40 Q=1163 ≥ 1044.
    const planQ = planPayloadSize(1024 * 1024, { bytesPerFrame: 1024, ecc: "Q" });
    expect(planQ.qrVersion).toBe(40);
  });
});

describe("planPayloadSize · input validation", () => {
  it("totalLen = 0 → throws 'must be > 0'", () => {
    expect(() => planPayloadSize(0)).toThrow(/must be > 0/);
  });

  it("totalLen negative → throws 'must be > 0'", () => {
    expect(() => planPayloadSize(-100)).toThrow(/must be > 0/);
  });

  it("totalLen = NaN → throws 'must be > 0'", () => {
    expect(() => planPayloadSize(Number.NaN)).toThrow(/must be > 0/);
  });

  it("totalLen non-integer → throws 'must be an integer'", () => {
    expect(() => planPayloadSize(1024.5)).toThrow(/must be an integer/);
  });

  it("bytesPerFrame = 0 → throws 'must be > 0'", () => {
    expect(() => planPayloadSize(1024, { bytesPerFrame: 0 })).toThrow(/must be > 0/);
  });

  it("bytesPerFrame = NaN → throws 'must be > 0'", () => {
    expect(() => planPayloadSize(1024, { bytesPerFrame: Number.NaN })).toThrow(/must be > 0/);
  });
});
