// Decode-latency panel.
//
// Worker pool timing is invisible to operators — a slow QR decode just looks
// like a transfer that never finishes. This panel exposes P50/P95 over a
// rolling window so the operator can see *why* the bar isn't moving: a
// sustained P95 above SLOW_DECODE_P95_MS (50 ms) means the worker pool is
// fighting the camera frame (too much image data, too few workers, QR codes
// rendered too small). The red prompt names the three practical remedies.
//
// The component is read-only: settings come from main.tsx via ScanSettings.
// We just present the timing.

import {
  SLOW_DECODE_P95_MS,
  type DecodeMetrics,
} from "../scan.js";

export interface MetricsPanelProps {
  metrics: DecodeMetrics | null;
  /** Optional explicit threshold override; defaults to SLOW_DECODE_P95_MS. */
  thresholdMs?: number;
}

export function MetricsPanel({ metrics, thresholdMs }: MetricsPanelProps) {
  if (!metrics || metrics.count === 0) {
    return (
      <div className="card muted" data-testid="metrics-panel-empty">
        解码性能：等待首批帧…
      </div>
    );
  }

  const threshold = thresholdMs ?? SLOW_DECODE_P95_MS;
  const p50 = metrics.p50Ms === null ? "—" : `${metrics.p50Ms.toFixed(0)} ms`;
  const p95 = metrics.p95Ms === null ? "—" : `${metrics.p95Ms.toFixed(0)} ms`;
  // data-testid on the raw numbers lets Playwright assert without parsing
  // the visual text (which would drift if labels were ever localised).
  return (
    <div
      className={metrics.slow ? "card slow" : "card"}
      data-testid="metrics-panel"
    >
      <div className="row">
        <strong>解码性能</strong>
        <span
          className={metrics.slow ? "badge bad" : "badge ok"}
          data-testid="metrics-status"
        >
          {metrics.slow ? "解码较慢" : "正常"}
        </span>
      </div>

      <div className="row" style={{ marginTop: 6 }}>
        <span data-testid="metrics-p50">
          P50 <code>{p50}</code>
        </span>
        <span data-testid="metrics-p95">
          P95 <code>{p95}</code>
        </span>
        <span className="muted">样本数 {metrics.count}</span>
      </div>

      {metrics.slow && (
        <p
          className="status bad"
          data-testid="metrics-slow-warning"
          style={{ color: "var(--bad)" }}
        >
          P95 {metrics.p95Ms!.toFixed(0)} ms 超过 {threshold} ms — 解码较慢，建议缩窄画面、减少解码线程数，或改用 PNG 帧序列导入。
        </p>
      )}
    </div>
  );
}