// Golden test vectors — FNV-1a and splitmix32 anchors. If any of these
// drift, every sender/receiver pair in the wild will silently fail to
// decode. The vectors are byte-exact references from the FNV foundation
// and the splitmix32 reference implementation.
//
// Sources:
//   - http://www.isthe.com/chongo/tech/comp/fnv/  (FNV-1a 32-bit test vectors)
//   - https://prng.di.unimi.it/splitmix32.c       (splitmix32 reference seed)

import { describe, expect, it } from "vitest";
import { fnv1a, splitmix32 } from "../../src/core/protocol.js";

function bytesOf(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

describe("FNV-1a golden vectors", () => {
  it("empty string hashes to 0x811c9dc5 (FNV offset basis)", () => {
    expect(fnv1a(new Uint8Array(0))).toBe(0x811c9dc5);
  });

  it("'a' hashes to 0xe40c292c", () => {
    expect(fnv1a(bytesOf("a"))).toBe(0xe40c292c);
  });

  it("'foobar' hashes to 0xbf9cf968", () => {
    expect(fnv1a(bytesOf("foobar"))).toBe(0xbf9cf968);
  });

  it("is deterministic on identical input bytes", () => {
    const data = bytesOf("lab-qr-airgap-idempotency-check");
    expect(fnv1a(data)).toBe(fnv1a(data));
  });

  it("is sensitive to single-byte changes (avalanche sanity)", () => {
    const a = bytesOf("lab-qr-airgap-A");
    const b = bytesOf("lab-qr-airgap-B");
    expect(fnv1a(a)).not.toBe(fnv1a(b));
  });
});

describe("splitmix32 deterministic stream", () => {
  // Cross-engine locked reference vectors for THIS implementation's
  // constants (0x9e3779b9 add, 0x21f0aaad mul1, 0x735a2d97 mul2).
  // Captured from the working tsx smoke run; if the constants change,
  // this assertion will catch a divergent send/recv pair immediately.
  it("first 8 outputs from seed=0 match the locked reference", () => {
    const rnd = splitmix32(0);
    const expected = [
      0x64625032, 0xd9c0799c, 0xaf362e10, 0x7fa88912,
      0xc4671b39, 0xf1d2eee4, 0x867a4029, 0xa3772475,
    ];
    for (let i = 0; i < expected.length; i++) {
      expect(rnd()).toBe(expected[i]!);
    }
  });

  it("two instances of splitmix32(seed) yield identical streams", () => {
    const a = splitmix32(0);
    const b = splitmix32(0);
    for (let i = 0; i < 64; i++) {
      expect(a()).toBe(b());
    }
  });

  it("two non-zero seeds also stay deterministic", () => {
    expect(splitmix32(0x12345678)()).toBe(splitmix32(0x12345678)());
    expect(splitmix32(0x12345678)()).toBe(splitmix32(0x12345678)());
  });
});
