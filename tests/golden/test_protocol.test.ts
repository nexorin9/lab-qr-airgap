// Frame protocol unit tests — the envelope guards lock onto a stream
// mid-flight without a handshake. Tests cover: header length, magic
// bytes, payload at offset, round-trip, rejection of wrong magic /
// too-short / zero fields / mismatched blockLen, semantic permissiveness
// on seq tampering (LTDecoder reject path is separate), and the
// payloadFnv-equality contract that any honest frame must satisfy.

import { describe, expect, it } from "vitest";
import {
  HEADER_LEN,
  type FrameHeader,
  fnv1a,
  packFrame,
  parseFrame,
} from "../../src/core/protocol.js";
import { LTDecoder, LTEncoder } from "../../src/core/fountain.js";

function makeHeader(): FrameHeader {
  // blockLen=64 here is fixed so test bodies can pack/parse any 64-byte
  // payload without re-deriving the header — the parseFrame contract
  // rejects when claimed blockLen != actual payload bytes.
  return {
    sessionId: 0x1234,
    seq: 0x9abcdef0,
    k: 0x00ab,
    blockLen: 64,
    totalLen: 0x00123456,
    payloadFnv: 0xdeadbeef,
  };
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

describe("packFrame", () => {
  it("emits exactly HEADER_LEN + block.length bytes", () => {
    const block = new Uint8Array(64).fill(0xab);
    const frame = packFrame(makeHeader(), block);
    expect(frame.length).toBe(HEADER_LEN + 64);
  });

  it("writes magic 0xD1 0x0C at offsets 0/1 (little-endian uint16 visually)", () => {
    const frame = packFrame(makeHeader(), new Uint8Array(4));
    expect(frame[0]).toBe(0xd1);
    expect(frame[1]).toBe(0x0c);
  });

  it("places the block payload starting at HEADER_LEN", () => {
    const block = new Uint8Array(8);
    for (let i = 0; i < 8; i++) block[i] = i + 1;
    const frame = packFrame(makeHeader(), block);
    for (let i = 0; i < 8; i++) {
      expect(frame[HEADER_LEN + i]).toBe(block[i]);
    }
  });
});

describe("packFrame / parseFrame round-trip", () => {
  it("preserves every header field byte-for-byte", () => {
    const hdr = makeHeader();
    const block = new Uint8Array(64);
    for (let i = 0; i < block.length; i++) block[i] = (i * 7) & 0xff;
    const frame = packFrame(hdr, block);
    const parsed = parseFrame(frame);
    expect(parsed).not.toBeNull();
    expect(parsed!.header.sessionId).toBe(hdr.sessionId);
    expect(parsed!.header.seq).toBe(hdr.seq);
    expect(parsed!.header.k).toBe(hdr.k);
    expect(parsed!.header.blockLen).toBe(hdr.blockLen);
    expect(parsed!.header.totalLen).toBe(hdr.totalLen);
    expect(parsed!.header.payloadFnv).toBe(hdr.payloadFnv);
  });

  it("preserves the payload block byte-for-byte", () => {
    const block = new Uint8Array(64);
    for (let i = 0; i < block.length; i++) block[i] = (i * 7) & 0xff;
    const frame = packFrame(makeHeader(), block);
    const parsed = parseFrame(frame);
    expect(bytesEqual(parsed!.block, block)).toBe(true);
  });
});

describe("parseFrame rejection", () => {
  it("rejects wrong magic byte 0", () => {
    const frame = packFrame(makeHeader(), new Uint8Array(8));
    frame[0] = 0xff;
    expect(parseFrame(frame)).toBeNull();
  });

  it("rejects wrong magic byte 1", () => {
    const frame = packFrame(makeHeader(), new Uint8Array(8));
    frame[0] = 0xd1;
    frame[1] = 0xff;
    expect(parseFrame(frame)).toBeNull();
  });

  it("rejects frames shorter than HEADER_LEN", () => {
    const frame = packFrame(makeHeader(), new Uint8Array(8));
    const truncated = frame.subarray(0, HEADER_LEN - 1);
    expect(parseFrame(truncated)).toBeNull();
  });

  it("rejects header.k === 0", () => {
    const hdr = { ...makeHeader(), k: 0 };
    const frame = packFrame(hdr, new Uint8Array(8));
    expect(parseFrame(frame)).toBeNull();
  });

  it("rejects header.blockLen === 0", () => {
    const hdr = { ...makeHeader(), blockLen: 0 };
    const frame = packFrame(hdr, new Uint8Array(8));
    expect(parseFrame(frame)).toBeNull();
  });

  it("rejects header.totalLen === 0", () => {
    const hdr = { ...makeHeader(), totalLen: 0 };
    const frame = packFrame(hdr, new Uint8Array(8));
    expect(parseFrame(frame)).toBeNull();
  });

  it("rejects when claimed blockLen != actual payload bytes", () => {
    const hdr = makeHeader();
    hdr.blockLen = 16;
    hdr.k = 1;
    hdr.totalLen = 16;
    const frame = packFrame(hdr, new Uint8Array(16));
    const truncated = frame.subarray(0, HEADER_LEN + 8);
    expect(parseFrame(truncated)).toBeNull();
  });
});

describe("parseFrame permissiveness", () => {
  it("reflects a tampered seq value (envelope-only; LTDecoder rejects)", () => {
    const hdr = makeHeader();
    const frame = packFrame(hdr, new Uint8Array(64));
    const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    dv.setUint32(4, 0xffffffff, true);
    const parsed = parseFrame(frame);
    expect(parsed).not.toBeNull();
    expect(parsed!.header.seq).toBe(0xffffffff);
  });
});

describe("seq anti-replay — parseFrame permissive, LTDecoder rejects", () => {
  // parseFrame MUST remain permissive on the seq field: the envelope
  // has no way to know which seq values are valid for a given session
  // without consulting the decoder. LTDecoder is the layer that knows
  // the session's seq-space and can detect a replayed/forged seq.
  //
  // Attack model: an adversary captures frame N, flips the seq to
  // M (where M was already accepted earlier in the same session),
  // and re-injects the frame. parseFrame lets it through; LTDecoder
  // must reject via its `seen` set.

  it("replayed seq (duplicate) is rejected by LTDecoder (no duplicate block solved)", () => {
    const payload = new Uint8Array(64);
    for (let i = 0; i < payload.length; i++) payload[i] = i + 1;
    const blockLen = 16;
    const k = 4;
    const sessionId = 0x4242;

    const enc = new LTEncoder(payload, blockLen, sessionId);
    const dec = new LTDecoder(k, blockLen, sessionId, payload.length);

    // Stream 6 fresh frames (seq 0..5). Note dec.framesNew.
    for (let seq = 0; seq < 6; seq++) {
      const block = enc.encode(seq);
      dec.addFrame(seq, block);
    }
    const framesNewAfterFirstSweep = dec.framesNew;
    const framesDupAfterFirstSweep = dec.framesDup;

    // Now re-inject seq=3 — the same seq was already accepted. The
    // decoder's `seen` set MUST mark this as a dup, not a new frame.
    const replayedBlock = enc.encode(3);
    dec.addFrame(3, replayedBlock);

    expect(dec.framesNew).toBe(framesNewAfterFirstSweep);
    expect(dec.framesDup).toBe(framesDupAfterFirstSweep + 1);
  });

  it("forged seq (never seen) is accepted by addFrame but framed as a new unknown seq", () => {
    // A purely tampered seq — never seen before — is just another
    // frame from the receiver's POV. The decoder doesn't error on
    // the call (no seq-range validation), and the forged frame is
    // tallied in framesNew rather than framesDup. This is the
    // intended behavior: LT is stateless w.r.t. seq ordering, and
    // authenticity is enforced by the FNV-1a guard at the END of
    // peel — not by seq-space bookkeeping.
    //
    // This test pins that contract: forged seq does NOT cause
    // framesDup++; it counts as a new frame.
    const payload = new Uint8Array(64);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 11) & 0xff;
    const blockLen = 16;
    const k = 4;
    const sessionId = 0x9999;

    const enc = new LTEncoder(payload, blockLen, sessionId);
    const dec = new LTDecoder(k, blockLen, sessionId, payload.length);

    const forgedBlock = enc.encode(0xffffffff);
    dec.addFrame(0, enc.encode(0));
    dec.addFrame(1, enc.encode(1));
    dec.addFrame(2, enc.encode(2));
    dec.addFrame(3, enc.encode(3));
    const framesNewBefore = dec.framesNew;
    const framesDupBefore = dec.framesDup;
    dec.addFrame(0xffffffff, forgedBlock); // never seen — accepted as new
    expect(dec.framesNew).toBe(framesNewBefore + 1);
    expect(dec.framesDup).toBe(framesDupBefore);
  });

  it("parseFrame envelope accepts arbitrary seq (forgery cannot be blocked at parse)", () => {
    // This is a load-bearing assertion for the architecture: parseFrame
    // is purely an envelope parser. Any anti-replay MUST live in
    // LTDecoder (or above). If parseFrame ever rejects on seq range,
    // the receiver couldn't recover from a missed first frame.
    const hdr = makeHeader();
    hdr.seq = 0; // legal
    const f0 = packFrame(hdr, new Uint8Array(64));
    expect(parseFrame(f0)!.header.seq).toBe(0);

    hdr.seq = 0xdeadbeef; // legal envelope-wise (u32)
    const fHuge = packFrame(hdr, new Uint8Array(64));
    expect(parseFrame(fHuge)!.header.seq).toBe(0xdeadbeef);

    hdr.seq = 0xffffffff;
    const fMax = packFrame(hdr, new Uint8Array(64));
    expect(parseFrame(fMax)!.header.seq).toBe(0xffffffff);
  });
});

describe("payloadFnv contract", () => {
  it("header.payloadFnv must equal fnv1a(block) on a frame", () => {
    const payload = new Uint8Array(64);
    for (let i = 0; i < payload.length; i++) payload[i] = i + 100;
    const hdr = makeHeader();
    hdr.payloadFnv = fnv1a(payload);
    const frame = packFrame(hdr, payload);
    const parsed = parseFrame(frame);
    expect(parsed).not.toBeNull();
    expect(fnv1a(parsed!.block)).toBe(hdr.payloadFnv);
  });
});
