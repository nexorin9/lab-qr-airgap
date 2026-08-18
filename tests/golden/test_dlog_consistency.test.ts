// dlog cross-engine consistency — the LT robust-soliton degree CDF is
// derived from dlog, so if dlog's output diverges between V8 (sender)
// and JavaScriptCore (iPhone receiver), every frame's degree selection
// silently drifts and the receiver never peels. The source repo
// explicitly warns: "dlog 不一致 = 静默全面失败".
//
// Strategy: compute dlog() at six reference points (closed-form cases
// 0.5 / 1 / 2 plus non-trivial 1.5 / 7 / 100) and compare against
// frozen expected values that come from the implementation itself
// captured at the time the algorithm was locked. Tolerance ≤1e-12
// catches engine-to-engine ulp drift without false-failing on the
// algorithm's intentional tail.
// Math.log is forbidden inside this test (per spec) — that is
// precisely the engine-dependent function whose drift this guard exists
// to prevent.

import { describe, expect, it } from "vitest";
import { dlog } from "../../src/core/fountain.js";

// Frozen reference vectors, captured from the dlog implementation on
// V8 / Node 20. Any change to the algorithm (LN2 constant, atanh series
// length, range reduction branches) MUST update these values and the
// commit message must explain why — otherwise sender/receiver pairs
// across engines will desynchronize.
const EXPECTED: ReadonlyArray<{ x: number; v: number }> = [
  { x: 0.5, v: -0.6931471805599453 }, // closed form: -ln(2)
  { x: 1, v: 0 }, // closed form: ln(1) = 0 exactly
  { x: 1.5, v: 0.4054651081081644 }, // atanh series over z=-1/7
  { x: 2, v: 0.6931471805599453 }, // closed form: ln(2)
  { x: 7, v: 1.9459101490553132 }, // range-reduced then atanh series
  { x: 100, v: 4.605170185988091 }, // range-reduced then atanh series
];

describe("dlog cross-engine consistency", () => {
  for (const { x, v } of EXPECTED) {
    it(`dlog(${x}) matches frozen reference within 1e-12`, () => {
      const got = dlog(x);
      expect(got).toBeCloseTo(v, 12);
    });
  }

  it("dlog is undefined / NaN for non-positive inputs (silent failure guard)", () => {
    // dlog(0) and dlog(-1) would otherwise reach the atanh series and
    // produce NaN / +Inf respectively. The implementation must reject
    // these at the boundary to keep sender/receiver aligned.
    expect(Number.isNaN(dlog(0))).toBe(true);
    expect(Number.isNaN(dlog(-1))).toBe(true);
    expect(Number.isNaN(dlog(Number.NaN))).toBe(true);
  });

  it("dlog is monotonic in x across the LT-relevant range", () => {
    // Sender and receiver must agree on degree ordering; if dlog were
    // non-monotonic, frameIndices() would emit frames whose subsets
    // overlap in a different order on each engine.
    const samples = [0.5, 1, 2, 4, 8, 16, 64, 256, 1024];
    const values = samples.map((s) => dlog(s));
    for (let i = 1; i < values.length; i++) {
      expect(values[i]!).toBeGreaterThan(values[i - 1]!);
    }
  });

  it("dlog(2x) - dlog(x) == dlog(2) holds exactly (functional equation)", () => {
    // Cross-check that range reduction is consistent: dlog(2x) must
    // equal dlog(x) + dlog(2) for any x > 0. This is a strong guard
    // against off-by-one errors in the range-reduction loop.
    const LN2 = dlog(2);
    for (const x of [0.5, 1.5, 7, 100, 1024]) {
      const lhs = dlog(2 * x);
      const rhs = dlog(x) + LN2;
      expect(Math.abs(lhs - rhs)).toBeLessThan(1e-12);
    }
  });

  it("dlog(x * y) ≈ dlog(x) + dlog(y) for small round-trip-friendly pairs", () => {
    // Weaker check: the multiplication identity at ~1e-12 precision.
    // Tolerance widened slightly because dlog(x*y) and dlog(x)+dlog(y)
    // can drift by 1-2 ulps across the range-reduction branches.
    const pairs: Array<[number, number]> = [
      [2, 3],
      [4, 5],
      [7, 11],
    ];
    for (const [a, b] of pairs) {
      const direct = dlog(a * b);
      const sum = dlog(a) + dlog(b);
      expect(Math.abs(direct - sum)).toBeLessThan(1e-12);
    }
  });
});
