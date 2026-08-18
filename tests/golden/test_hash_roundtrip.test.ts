// End-to-end canonical-bytes round-trip — guard the contract that the
// receiver's re-canonicalized payload is byte-identical to what the sender
// hashed. We drive the LT encoder → packed frames → LT decoder path with
// the canonical bytes as input; whatever the receiver then sees in the
// assembled buffer must equal the original canonical bytes. Anything else
// is silent data drift and FNV-1a will not save us (a future broken
// serializer could change the bytes while keeping the hash the same —
// that's the failure mode Task 17 step 5 wants us to defend against).

import { describe, it, expect } from "vitest";

import { LTDecoder, LTEncoder } from "../../src/core/fountain.js";
import { fnv1a, packFrame, parseFrame } from "../../src/core/protocol.js";
import { canonicalize } from "../../src/core/json_compact.js";
import { validateLabRecord } from "../../src/core/validate.js";
import { planPayloadSize } from "../../src/core/payload_strategy.js";
import type { LabRecord } from "../../src/core/schema.js";

function fixture(): LabRecord {
  return {
    sample_id: "LAB2024081500123",
    patient_id: "P12345678",
    test_time: "2026-08-18T14:30:00Z",
    device_sn: "BC-6800-A07",
    items: [
      { code: "WBC", value: 6.8, unit: "10^9/L", ref_low: 4, ref_high: 10, flag: "normal" },
      { code: "HGB", value: 135, unit: "g/L", ref_low: 120, ref_high: 160, flag: "normal" },
      { code: "PLT", value: 250, unit: "10^9/L", ref_low: 100, ref_high: 300, flag: "normal" },
    ],
  };
}

/** Send-side helper: canonical bytes → packed frames. */
function encode(record: LabRecord, sessionId: number) {
  const validated = validateLabRecord(record);
  expect(validated.ok).toBe(true);
  if (!validated.ok) throw new Error("fixture must validate");
  const canonical = validated.bytes;
  const plan = planPayloadSize(canonical.length);
  const enc = new LTEncoder(canonical, plan.blockLen, sessionId, plan.k);
  const frames: { bytes: Uint8Array }[] = [];
  const total = plan.expectedFrames;
  for (let seq = 0; seq < total; seq++) {
    const block = enc.encode(seq);
    const packed = packFrame(
      {
        sessionId,
        seq,
        k: enc.k,
        blockLen: plan.blockLen,
        totalLen: canonical.length,
        payloadFnv: fnv1a(canonical),
      },
      block,
    );
    frames.push({ bytes: packed });
  }
  return { canonical, frames, plan };
}

/** Receive-side helper: feed frames → assembled payload + round-trip verify. */
function decode(frames: { bytes: Uint8Array }[], sessionId: number, totalLen: number) {
  const decoded: { header: ReturnType<typeof parseFrame>; block: Uint8Array }[] = [];
  let k = 0;
  let blockLen = 0;
  for (const f of frames) {
    const parsed = parseFrame(f.bytes);
    if (!parsed) continue;
    k = parsed.header.k;
    blockLen = parsed.header.blockLen;
    decoded.push({ header: parsed, block: parsed.block });
  }
  const decoder = new LTDecoder(k, blockLen, sessionId, totalLen);
  for (const { header, block } of decoded) {
    decoder.addFrame(header!.seq, block);
  }
  return decoder;
}

describe("hash roundtrip · encoder → decoder path", () => {
  it("canonical bytes survive LT encode/decode byte-for-byte", () => {
    const sessionId = 0x1234;
    const { canonical, frames } = encode(fixture(), sessionId);
    const decoder = decode(frames, sessionId, canonical.length);
    expect(decoder.isComplete).toBe(true);
    const assembled = decoder.assemble();
    expect(assembled).not.toBeNull();
    expect(assembled!.length).toBe(canonical.length);
    // Byte-for-byte equality — no JSON.parse in between.
    for (let i = 0; i < canonical.length; i++) {
      expect(assembled![i]).toBe(canonical[i]);
    }
    expect(fnv1a(assembled!)).toBe(fnv1a(canonical));
  });

  it("re-canonicalize on the receiver side is byte-identical to sender", () => {
    const sessionId = 0x5678;
    const { canonical, frames } = encode(fixture(), sessionId);
    const decoder = decode(frames, sessionId, canonical.length);
    const assembled = decoder.assemble()!;

    // Mirror what scanner/cli.ts and scanner/web/scan.ts now do: parse
    // → validate → canonicalize, and compare to the wire bytes.
    const text = new TextDecoder("utf-8", { fatal: true }).decode(assembled);
    const parsed = JSON.parse(text) as unknown;
    const revalidated = validateLabRecord(parsed);
    expect(revalidated.ok).toBe(true);
    if (!revalidated.ok) throw new Error("round-trip must validate");
    expect(revalidated.bytes.length).toBe(canonical.length);
    for (let i = 0; i < canonical.length; i++) {
      expect(revalidated.bytes[i]).toBe(canonical[i]);
    }
    expect(fnv1a(revalidated.bytes)).toBe(fnv1a(canonical));
  });

  it("key-order differences at the source do not propagate to FNV-1a", () => {
    const r = fixture();
    const shuffled: LabRecord = {
      device_sn: r.device_sn,
      sample_id: r.sample_id,
      items: r.items,
      patient_id: r.patient_id,
      test_time: r.test_time,
    };
    expect(canonicalize(r)).toEqual(canonicalize(shuffled));

    const sessionId = 0x9abc;
    const a = encode(r, sessionId);
    const b = encode(shuffled, sessionId);
    // Both produce wire bytes with the same FNV-1a and same payload bytes —
    // because canonicalize collapses key order, then planPayloadSize produces
    // identical (k, blockLen, qrVersion), then LT encoding is deterministic.
    expect(a.canonical).toEqual(b.canonical);
    expect(a.frames.length).toBe(b.frames.length);
  });

  it("NFC vs NFD inputs converge on identical canonical bytes", () => {
    const nfc = "é"; // U+00E9
    const nfd = "é"; // U+0065 U+0301
    const baseA: LabRecord = { ...fixture(), patient_id: "P" + nfc };
    const baseB: LabRecord = { ...fixture(), patient_id: "P" + nfd };
    const bytesA = canonicalize(baseA);
    const bytesB = canonicalize(baseB);
    expect(bytesA).toEqual(bytesB);
    expect(fnv1a(bytesA)).toBe(fnv1a(bytesB));

    // Round-trip the converged bytes through LT.
    const sessionId = 0xdef0;
    const encA = new LTEncoder(bytesA, planPayloadSize(bytesA.length).blockLen, sessionId);
    const plan = planPayloadSize(bytesA.length);
    const dec = new LTDecoder(plan.k, plan.blockLen, sessionId, bytesA.length);
    for (let seq = 0; seq < plan.expectedFrames; seq++) {
      const parsed = parseFrame(
        packFrame(
          {
            sessionId,
            seq,
            k: plan.k,
            blockLen: plan.blockLen,
            totalLen: bytesA.length,
            payloadFnv: fnv1a(bytesA),
          },
          encA.encode(seq),
        ),
      );
      if (parsed) dec.addFrame(parsed.header.seq, parsed.block);
    }
    const recovered = dec.assemble();
    expect(recovered).not.toBeNull();
    expect(recovered!.length).toBe(bytesA.length);
    for (let i = 0; i < bytesA.length; i++) {
      expect(recovered![i]).toBe(bytesA[i]);
    }
  });

  it("round-trip with 30% frame loss still preserves canonical bytes", () => {
    const sessionId = 0x1111;
    const { canonical, frames } = encode(fixture(), sessionId);
    // Deterministically drop ~30% of frames using a simple LCG seeded with
    // sessionId so failures are reproducible.
    let state = (sessionId * 0x9e3779b9) >>> 0;
    const rng = () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
    };
    const kept: { bytes: Uint8Array }[] = [];
    for (const f of frames) {
      if (rng() > 0.3) kept.push(f);
    }
    expect(kept.length).toBeLessThan(frames.length);

    const decoded: { header: ReturnType<typeof parseFrame>; block: Uint8Array }[] = [];
    let k = 0;
    let blockLen = 0;
    for (const f of kept) {
      const parsed = parseFrame(f.bytes);
      if (!parsed) continue;
      k = parsed.header.k;
      blockLen = parsed.header.blockLen;
      decoded.push({ header: parsed, block: parsed.block });
    }
    const decoder = new LTDecoder(k, blockLen, sessionId, canonical.length);
    for (const { header, block } of decoded) {
      decoder.addFrame(header!.seq, block);
    }
    expect(decoder.isComplete).toBe(true);
    const recovered = decoder.assemble()!;
    expect(recovered.length).toBe(canonical.length);
    for (let i = 0; i < canonical.length; i++) {
      expect(recovered[i]).toBe(canonical[i]);
    }
    expect(fnv1a(recovered)).toBe(fnv1a(canonical));
  });
});