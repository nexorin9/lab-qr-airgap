// Progress panel.
//
// The bar is driven by frames COLLECTED, never by blocks solved. LT peeling
// back-loads its solve cascade: blocks-solved sits near zero for most of the
// transfer and then jumps to done. Operators read that as a frozen screen and
// walk away mid-transfer, which on a one-way channel means starting over.
//
// Blocks solved is still shown — as its own line, in absolute terms, clearly
// labelled as the reassembly counter. Informative, never the percentage.

import type { ScanProgress } from "../scan.js";

export interface ProgressPanelProps {
  progress: ScanProgress | null;
  /** True once the payload is assembled — pins the bar to 100%. */
  complete?: boolean;
}

export function ProgressPanel({ progress, complete = false }: ProgressPanelProps) {
  if (!progress) return null;

  const pct = complete ? 100 : progress.ratio * 100;
  const peeled = progress.blocksSolved >= progress.k;

  return (
    <div className="card" data-testid="progress-panel">
      <div className="row">
        <strong>正在接收</strong>
        <span className="muted">
          会话 <code>#{progress.sessionId}</code>
        </span>
      </div>

      <div className="track" style={{ marginTop: 10 }}>
        <div className="bar" data-testid="progress-bar" style={{ width: `${pct.toFixed(1)}%` }} />
      </div>

      {/* Denominator is K×1.18 — the expected frame count, not the block count. */}
      <div className="row" style={{ marginTop: 8 }}>
        <span data-testid="progress-frames">
          已收帧 {progress.framesCollected} / {progress.framesExpected}
        </span>
        <span className="muted">{pct.toFixed(0)}%</span>
      </div>

      <div className="row muted" style={{ marginTop: 2 }}>
        <span data-testid="progress-blocks">
          数据块已还原 {progress.blocksSolved}/{progress.k}
          {peeled ? "（还原完成）" : ""}
        </span>
        <span>重复帧 {progress.framesDuplicate}</span>
      </div>

      <div className="status">
        载荷 {formatBytes(progress.totalLen)} · 每帧 {progress.blockLen} 字节 ·
        丢帧只增加时间，不影响正确性，请保持屏幕在取景框内。
      </div>
    </div>
  );
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  return `${(n / 1024).toFixed(1)} KB`;
}
