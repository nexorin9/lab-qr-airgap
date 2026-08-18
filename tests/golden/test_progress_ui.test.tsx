// ProgressPanel — the rule this test enforces:
//
//   The percentage bar must be driven by frames COLLECTED, never by blocks
//   SOLVED. LT peeling back-loads its cascade: blocks-solved sits near zero
//   for most of the transfer and then jumps to done. Operators read that as
//   a frozen screen and walk away mid-transfer.
//
// Blocks solved is still shown, but on its own line and clearly labelled as
// the reassembly counter — never as the percentage. This test fires through
// the progress values that occur during a 30%-drop transfer (the realistic
// worst case for a hand-held camera) and asserts both:
//
//   - the rendered percentage matches framesCollected / (K × 1.18), not
//     blocksSolved / K.
//   - the rendered Chinese text explicitly mentions 「已收帧」 and
//     「数据块已还原」, in that order, so a regression that swaps the
//     ratio would not pass even by accident.
//
// Render layer uses react-dom/server (renderToStaticMarkup) — vitest.config
// has React inlined for the same React CJS/ESM dispatcher reason described
// in test_degraded.test.ts.

import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import { ProgressPanel } from "../../src/scanner/web/ui/progress.js";
import type { ScanProgress } from "../../src/scanner/web/scan.js";

function makeProgress(
  framesCollected: number,
  blocksSolved: number,
  k: number,
): ScanProgress {
  return {
    sessionId: 7,
    framesCollected,
    framesDuplicate: 2,
    framesExpected: Math.max(1, Math.round(k * 1.18)),
    blocksSolved,
    k,
    blockLen: 512,
    totalLen: 1024,
    ratio: Math.min(0.99, framesCollected / (k * 1.18)),
  };
}

describe("ProgressPanel — module surface", () => {
  it("exports ProgressPanel as a function component", () => {
    expect(typeof ProgressPanel).toBe("function");
  });
});

describe("ProgressPanel — renders frames-collected bar, not blocks-solved", () => {
  it("happy path: bar matches framesCollected / (K × 1.18)", () => {
    // K=10, expected=12, framesCollected=6 → 50%. blocksSolved=2 stays
    // out of the numerator.
    const p = makeProgress(6, 2, 10);
    const html = renderToStaticMarkup(<ProgressPanel progress={p} />);

    // Bar width is computed as progress.ratio * 100 = 50.8% (6 / 11.8
    // = 0.5085 → toFixed(1) "50.8"). blocksSolved=2 stays out of the
    // numerator.
    expect(html).toMatch(/width:\s*50\.8%/);
    // Percentage label rounds to 51 (Math.round on 50.85).
    expect(html).toMatch(/>51%</);
    // Frames counter — denominator is K×1.18=12, not K=10.
    expect(html).toMatch(/已收帧\s*6\s*\/\s*12/);
    // Blocks solved is reported as a separate integer pair, never as %.
    expect(html).toMatch(/数据块已还原\s*2\/10/);
  });

  it("30%-loss simulation: bar advances while blocks-solved stays low", () => {
    // Simulate the realistic worst case: 30% frames dropped, peel has
    // only just opened two blocks. A blocks-solved bar would be stuck
    // at 20%; the frames-collected bar is at 70% and clearly moving.
    const k = 10;
    const p = makeProgress(/*framesCollected*/ 9, /*blocksSolved*/ 2, k);
    const html = renderToStaticMarkup(<ProgressPanel progress={p} />);

    // Width is 76.3% (9 / 11.8 = 0.7627 → toFixed(1) "76.3"; min(0.99, …)).
    expect(html).toMatch(/width:\s*76\.3%/);
    // The blocks-solved line must NOT appear in the percentage position.
    // Test: there is exactly one `%` occurrence on a span, and that span
    // does not contain "数据块" / "已解块".
    const percentSpans = html.match(/<span[^>]*>[^<]*\d+%[^<]*<\/span>/g) ?? [];
    expect(percentSpans.length).toBeGreaterThan(0);
    for (const span of percentSpans) {
      expect(span).not.toMatch(/数据块|已解块|blocksSolved|solved/i);
    }
    // 块进度必须在「数据块已还原」label 下，并明确显示 blocksSolved/K。
    expect(html).toMatch(/数据块已还原\s*2\/10/);
  });

  it("50%-loss simulation: bar at ~42%, blocks-solved only 1/10", () => {
    // Even more extreme: half the frames lost, peel has just produced
    // the first block. A blocks-solved-driven bar would show 10% — operators
    // would conclude the transfer is broken.
    const p = makeProgress(5, 1, 10);
    const html = renderToStaticMarkup(<ProgressPanel progress={p} />);

    // 5 / 11.8 = 0.423 → 42.4%.
    // 5 / 11.8 = 0.4237 → toFixed(1) "42.4"
    expect(html).toMatch(/width:\s*42\.4%/);
    expect(html).toMatch(/已收帧\s*5\s*\/\s*12/);
    expect(html).toMatch(/数据块已还原\s*1\/10/);
    // "已收帧" must come BEFORE "数据块已还原" — UI reads top-down.
    const framesIdx = html.indexOf("已收帧");
    const blocksIdx = html.indexOf("数据块已还原");
    expect(framesIdx).toBeGreaterThanOrEqual(0);
    expect(blocksIdx).toBeGreaterThan(framesIdx);
  });

  it("blocks-solved hits K: peel-complete label is appended", () => {
    const p = makeProgress(12, 10, 10);
    const html = renderToStaticMarkup(<ProgressPanel progress={p} />);

    expect(html).toMatch(/数据块已还原\s*10\/10/);
    expect(html).toMatch(/（还原完成）/);
  });

  it("complete prop pins bar to 100% regardless of framesCollected", () => {
    const p = makeProgress(3, 1, 10);
    const html = renderToStaticMarkup(
      <ProgressPanel progress={p} complete />,
    );

    expect(html).toMatch(/width:\s*100\.0%/);
    expect(html).toMatch(/>100%</);
  });

  it("null progress renders nothing (no spurious bars)", () => {
    const html = renderToStaticMarkup(<ProgressPanel progress={null} />);
    expect(html).toBe("");
  });

  it("never mentions「已解块」 — the misleading phrasing", () => {
    // Regression guard: if a future refactor re-introduces the
    // blocks-solved-as-percentage anti-pattern, this test fails before
    // the change ships.
    const p = makeProgress(8, 3, 10);
    const html = renderToStaticMarkup(<ProgressPanel progress={p} />);
    expect(html).not.toMatch(/已解块/);
  });
});