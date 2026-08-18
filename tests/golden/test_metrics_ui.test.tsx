// MetricsPanel — the rule this test enforces:
//
//   The panel must expose P50/P95 of decode duration and flip a red
//   warning when P95 exceeds SLOW_DECODE_P95_MS. The operator cannot
//   fix what they can't see: a slow QR decode just looks like a frozen
//   progress bar, and the operator walks away.
//
// Two layers:
//
//   1. computeDecodeMetrics() — pure function over a window of ms samples.
//      Tested directly so the panel stays a thin renderer. The function
//      is the source of truth for the slow/normal signal.
//
//   2. MetricsPanel — renders P50/P95/slow. Tested via renderToStaticMarkup
//      so the visual contract (text labels, data-testid hooks) stays
//      covered. The exact CSS classes are NOT asserted — only the user-
//      facing strings and the slow-warning visibility.

import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import {
  computeDecodeMetrics,
  SLOW_DECODE_P95_MS,
  type DecodeMetrics,
} from "../../src/scanner/web/scan.js";
import { MetricsPanel } from "../../src/scanner/web/ui/metrics.js";

describe("computeDecodeMetrics — pure percentile + slow flag", () => {
  it("empty input → null percentiles, slow=false", () => {
    expect(computeDecodeMetrics([])).toEqual({
      count: 0,
      p50Ms: null,
      p95Ms: null,
      slow: false,
    });
  });

  it("single sample → both percentiles equal that sample, slow=false", () => {
    const m = computeDecodeMetrics([42]);
    expect(m.count).toBe(1);
    expect(m.p50Ms).toBe(42);
    expect(m.p95Ms).toBe(42);
    expect(m.slow).toBe(false);
  });

  it("inject [20, 30, 80, 90, 100] → P95=100 slow=true (P95=100>50)", () => {
    // This is the exact fixture the task spec calls out: a steady-state
    // distribution that crosses the 50 ms threshold. Nearest-rank gives
    // P95 = sorted[floor(0.95 * 5)] = sorted[4] = 100, which flips the
    // slow flag — the operator sees red regardless of which percentile
    // method the implementation picks, so long as the worst sample is
    // surfaced.
    const m = computeDecodeMetrics([20, 30, 80, 90, 100]);
    expect(m.count).toBe(5);
    expect(m.p95Ms).toBe(100);
    expect(m.p50Ms).not.toBeNull();
    expect(m.p50Ms!).toBeGreaterThanOrEqual(20);
    expect(m.p50Ms!).toBeLessThanOrEqual(100);
    expect(m.slow).toBe(true);
    expect(SLOW_DECODE_P95_MS).toBe(50);
  });

  it("all-fast distribution → slow=false even at P95=49", () => {
    // Below the threshold; one of the values happens to be 49, which is
    // < 50 so the panel stays green.
    const m = computeDecodeMetrics([10, 20, 30, 40, 49]);
    expect(m.p50Ms).toBe(30);
    expect(m.p95Ms).toBe(49);
    expect(m.slow).toBe(false);
  });

  it("boundary: P95=50 is NOT slow (strict >, not >=)", () => {
    // The threshold is intentionally > not >= — a steady 50 ms decode is
    // fine; the red prompt should only fire on sustained misses.
    const m = computeDecodeMetrics([50]);
    expect(m.p95Ms).toBe(50);
    expect(m.slow).toBe(false);
  });

  it("boundary: P95=51 flips to slow", () => {
    const m = computeDecodeMetrics([51]);
    expect(m.p95Ms).toBe(51);
    expect(m.slow).toBe(true);
  });

  it("order-independent (sort happens inside)", () => {
    const shuffled = [100, 20, 90, 30, 80];
    const sorted = [20, 30, 80, 90, 100];
    expect(computeDecodeMetrics(shuffled)).toEqual(computeDecodeMetrics(sorted));
  });

  it("nearest-rank percentiles on 100 samples", () => {
    // 1..100 → P50=51 (idx 50), P95=96 (idx 95). nearest-rank picks the
    // value at rank ⌊n·q⌋, min-clamped to n-1.
    const m = computeDecodeMetrics(
      Array.from({ length: 100 }, (_, i) => i + 1),
    );
    expect(m.p50Ms).toBe(51);
    expect(m.p95Ms).toBe(96);
  });
});

describe("MetricsPanel — module surface", () => {
  it("exports MetricsPanel as a function component", () => {
    expect(typeof MetricsPanel).toBe("function");
  });
});

describe("MetricsPanel — renders decode timing + slow warning", () => {
  it("empty state: shows the waiting message when no samples yet", () => {
    const html = renderToStaticMarkup(
      <MetricsPanel metrics={null} />,
    );
    expect(html).toMatch(/等待首批帧/);
  });

  it("empty state: shows the waiting message when samples=0", () => {
    const empty: DecodeMetrics = {
      count: 0,
      p50Ms: null,
      p95Ms: null,
      slow: false,
    };
    const html = renderToStaticMarkup(<MetricsPanel metrics={empty} />);
    expect(html).toMatch(/等待首批帧/);
  });

  it("normal state: shows P50 / P95 in ms + sample count + ok badge", () => {
    const m: DecodeMetrics = {
      count: 50,
      p50Ms: 18,
      p95Ms: 32,
      slow: false,
    };
    const html = renderToStaticMarkup(<MetricsPanel metrics={m} />);
    expect(html).toMatch(/data-testid="metrics-panel"/);
    expect(html).toMatch(/data-testid="metrics-status"/);
    // Status badge text.
    expect(html).toMatch(/>正常</);
    // P50 / P95 are rendered with their values; the unit suffix is "ms".
    expect(html).toMatch(/data-testid="metrics-p50"[^>]*>[^<]*P50[^<]*<code[^>]*>18\s*ms</);
    expect(html).toMatch(/data-testid="metrics-p95"[^>]*>[^<]*P95[^<]*<code[^>]*>32\s*ms</);
    // No slow-warning block.
    expect(html).not.toMatch(/data-testid="metrics-slow-warning"/);
  });

  it("slow state: red badge + slow-warning copy lists threshold", () => {
    const m: DecodeMetrics = {
      count: 50,
      p50Ms: 30,
      p95Ms: 100,
      slow: true,
    };
    const html = renderToStaticMarkup(<MetricsPanel metrics={m} />);
    expect(html).toMatch(/>解码较慢</);
    expect(html).toMatch(/data-testid="metrics-slow-warning"/);
    // Warning text mentions the actual P95 value + threshold.
    expect(html).toMatch(/P95\s*100\s*ms\s*超过\s*50\s*ms/);
    // And lists the three practical remedies.
    expect(html).toMatch(/缩窄画面/);
    expect(html).toMatch(/减少解码线程数/);
    expect(html).toMatch(/PNG\s*帧序列导入/);
  });

  it("slow state on the exact [20,30,80,90,100] fixture", () => {
    // Round-trip: fixture the task spec calls out goes through the
    // panel and lands red, with the right numbers shown.
    const m = computeDecodeMetrics([20, 30, 80, 90, 100]);
    expect(m.slow).toBe(true);
    const html = renderToStaticMarkup(<MetricsPanel metrics={m} />);
    expect(html).toMatch(/>解码较慢</);
    expect(html).toMatch(/data-testid="metrics-p95"[^>]*>[^<]*<code[^>]*>100\s*ms</);
  });

  it("threshold override: custom thresholdMs shows in the warning", () => {
    const m: DecodeMetrics = {
      count: 5,
      p50Ms: 25,
      p95Ms: 60,
      slow: true,
    };
    const html = renderToStaticMarkup(
      <MetricsPanel metrics={m} thresholdMs={40} />,
    );
    // The slow-warning copy must echo the operator's chosen threshold.
    expect(html).toMatch(/P95\s*60\s*ms\s*超过\s*40\s*ms/);
  });

  it("null percentile renders em-dash, not a number", () => {
    // Defensive: if a future change forgets to handle the null case, the
    // UI must not show "null ms". The em-dash is the agreed convention.
    const m: DecodeMetrics = {
      count: 1,
      p50Ms: 12,
      p95Ms: null,
      slow: false,
    };
    const html = renderToStaticMarkup(<MetricsPanel metrics={m} />);
    expect(html).toMatch(/>—</);
    expect(html).not.toMatch(/null\s*ms/);
  });
});