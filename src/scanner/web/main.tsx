// Workstation scanner SPA entry.
//
// React owns the panels; scan.ts owns the capture loop. That split is
// deliberate — requestVideoFrameCallback runs at camera rate (up to 60/s) and
// must never be gated on React's render schedule, so the loop keeps direct
// references to the <video> and scratch <canvas> from index.html and only
// pushes state snapshots out through callbacks.

import { StrictMode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  DEFAULT_SETTINGS,
  ScanSession,
  browserScanDeps,
  type DecodeMetrics,
  type ScanFailure,
  type ScanProgress,
  type ScanResult,
  type ScanSettings,
} from "./scan.js";
import { ProgressPanel } from "./ui/progress.js";
import { MetricsPanel } from "./ui/metrics.js";
import { CaptureSettings } from "./ui/capture_settings.js";
import { ResultPanel } from "./ui/result.js";
import {
  ConfirmPanel,
  type ConfirmOutcome,
} from "./ui/confirm.js";
import {
  DegradedPanel,
  type DegradedCause,
} from "./ui/degraded.js";
import type { LabRecord } from "../../core/schema.js";

type Phase = "idle" | "scanning" | "done" | "completed";
type ReviewState =
  | { kind: "reviewing"; record: LabRecord; result: ScanResult; payloadB64: string }
  | { kind: "completed"; outcome: ConfirmOutcome; result: ScanResult };

function App() {
  const [phase, setPhase] = useState<Phase>("idle");
  const [status, setStatus] = useState("");
  const [failure, setFailure] = useState<ScanFailure | null>(null);
  const [progress, setProgress] = useState<ScanProgress | null>(null);
  const [result, setResult] = useState<ScanResult | null>(null);
  const [settings, setSettings] = useState<ScanSettings>(DEFAULT_SETTINGS);
  const [review, setReview] = useState<ReviewState | null>(null);
  // Re-render on each progress tick so the metrics panel sees fresh samples.
  const [metrics, setMetrics] = useState<DecodeMetrics | null>(null);

  const sessionRef = useRef<ScanSession | null>(null);

  // Auto-detect the secure-context case on mount: on plain-http-over-LAN
  // (or any host that isn't localhost), navigator.mediaDevices is absent
  // entirely. Show the degraded path right away instead of forcing the
  // operator to click "开始扫码" only to see the same dead end.
  useEffect(() => {
    if (typeof navigator === "undefined") return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setFailure({
        kind: "secure_context",
        message:
          "当前页面以非安全方式打开，浏览器不提供 getUserMedia。" +
          "请改用 https:// 访问，或直接使用 PNG 帧序列导入。",
      });
    }
  }, []);

  const session = useMemo(() => {
    if (sessionRef.current) return sessionRef.current;
    const video = document.getElementById("video") as HTMLVideoElement | null;
    const canvas = document.getElementById("grab") as HTMLCanvasElement | null;
    if (!video || !canvas) return null;
    const s = new ScanSession(browserScanDeps(video, canvas), {
      onStatus: setStatus,
      onProgress: (p) => {
        setProgress(p);
        // Cheap recompute — percentile over a 200-sample window is O(n log n).
        // Pulled off the session rather than re-deriving in the panel so the
        // panel stays a pure renderer.
        setMetrics(s.currentDecodeMetrics());
      },
      onFailure: (f) => {
        setFailure(f);
        setPhase("idle");
        togglePreview(false);
      },
      onComplete: (r) => {
        setResult(r);
        setPhase("done");
        togglePreview(false);
        // Freeze the final metrics snapshot on screen — useful for "why
        // did that take 12s?" forensics after the bar has gone away.
        setMetrics(s.currentDecodeMetrics());
      },
    });
    sessionRef.current = s;
    return s;
  }, []);

  const start = useCallback(async () => {
    if (!session) return;
    setFailure(null);
    setResult(null);
    setProgress(null);
    setReview(null);
    setPhase("scanning");
    togglePreview(true);
    const ok = await session.start(settings);
    if (!ok) togglePreview(false);
  }, [session, settings]);

  const retransmit = useCallback(() => {
    // generation++ inside reset() retires the old capture chain, so the
    // previous transfer cannot leak frames into the new one.
    setResult(null);
    setProgress(null);
    setReview(null);
    void start();
  }, [start]);

  const enterReview = useCallback((record: LabRecord) => {
    if (!result) return;
    // payloadB64 is the bytes the API server will POST to LIS — we pass
    // them through verbatim rather than re-canonicalising client-side,
    // because the SPA already peeled + FNV-1a verified them.
    const payloadB64 = btoa(
      String.fromCharCode(...result.payload),
    );
    setReview({ kind: "reviewing", record, result, payloadB64 });
  }, [result]);

  const finishReview = useCallback((outcome: ConfirmOutcome) => {
    if (!result) return;
    setReview({ kind: "completed", outcome, result });
    setPhase("completed");
  }, [result]);

  const cancelReview = useCallback(() => {
    setReview(null);
  }, []);

  return (
    <>
      <h1>检验扫码单向回传系统</h1>
      <div className="sub">
        工作站扫码端 · 对准仪器屏幕上的二维码流，系统自动还原并校验后交由复核
      </div>

      {phase === "idle" && !failure && (
        <div className="card">
          <strong>准备扫码</strong>
          <p className="status">
            请先在仪器侧执行导出，屏幕出现连续二维码后点下面的按钮开始扫码。
            期间可以晃动或短暂遮挡——丢失的帧只会让时间变长，不会让结果出错。
          </p>
          <CaptureSettings value={settings} onChange={setSettings} />
          <div style={{ marginTop: 12 }}>
            <button className="primary" onClick={start} data-testid="btn-start">
              开始扫码
            </button>
          </div>
        </div>
      )}

      {failure && (
        <div className="card" data-testid="scan-failure">
          <div className="row">
            <strong>无法启动摄像头</strong>
            <span className="badge bad">
              {failure.kind === "secure_context" ? "需要 https" : "摄像头错误"}
            </span>
          </div>
          <p className="status">{failure.message}</p>
          <div style={{ marginTop: 12 }}>
            <button onClick={start}>重试</button>
          </div>
        </div>
      )}

      {failure && session && (
        <DegradedPanel
          session={session}
          cause={
            (failure.kind === "secure_context"
              ? "secure_context"
              : "no_camera") as DegradedCause
          }
          detail={failure.message}
          onPngComplete={() => {
            // Once the PNG sequence is fully ingested, run the same review
            // pipeline the camera would have. The session's onComplete has
            // already fired by the time we get here, so phase is "done".
            setPhase("done");
          }}
        />
      )}

      {phase === "scanning" && (
        <>
          <ProgressPanel progress={progress} />
          <MetricsPanel metrics={metrics} />
          <div className="status" data-testid="scan-status">
            {status}
          </div>
        </>
      )}

      {phase === "done" && result && (
        <>
          <ProgressPanel progress={progress} complete />
          {review?.kind === "reviewing" ? (
            <ConfirmPanel
              record={review.record}
              result={review.result}
              payloadB64={review.payloadB64}
              onDone={finishReview}
              onCancel={cancelReview}
            />
          ) : review?.kind === "completed" ? (
            <CompletedCard
              outcome={review.outcome}
              result={review.result}
              onRetransmit={retransmit}
            />
          ) : (
            <ResultPanel
              result={result}
              onReview={enterReview}
              onRetransmit={retransmit}
            />
          )}
        </>
      )}

      {phase === "completed" && review?.kind === "completed" && (
        <CompletedCard
          outcome={review.outcome}
          result={review.result}
          onRetransmit={retransmit}
        />
      )}
    </>
  );
}

/** End-of-flow card: shows the LIS sample id (or rejection reason) and
 * offers a 「重新扫码」 button so the operator can pick up the next sample. */
function CompletedCard({
  outcome,
  result,
  onRetransmit,
}: {
  outcome: ConfirmOutcome;
  result: ScanResult;
  onRetransmit(): void;
}) {
  if (outcome.kind === "lis_written") {
    return (
      <div className="card" data-testid="completed-written">
        <div className="row">
          <strong>已完成</strong>
          <span className="badge ok">已写入 LIS</span>
        </div>
        <table style={{ marginTop: 8 }}>
          <tbody>
            <tr>
              <th>会话号</th>
              <td>
                <code>#{result.sessionId}</code>
              </td>
            </tr>
            <tr>
              <th>LIS 样本号</th>
              <td>
                <code>{outcome.lisSampleId}</code>
              </td>
            </tr>
            <tr>
              <th>操作人</th>
              <td>{outcome.operator}</td>
            </tr>
          </tbody>
        </table>
        <p className="status">
          审计记录已写入本地 SQLite。可继续扫码下一份样本。
        </p>
        <div style={{ marginTop: 12 }}>
          <button className="primary" onClick={onRetransmit} data-testid="btn-next">
            继续扫码
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="card" data-testid="completed-rejected">
      <div className="row">
        <strong>已完成</strong>
        <span className="badge bad">已退回</span>
      </div>
      <table style={{ marginTop: 8 }}>
        <tbody>
          <tr>
            <th>会话号</th>
            <td>
              <code>#{result.sessionId}</code>
            </td>
            </tr>
          <tr>
            <th>退回原因</th>
            <td>
              <code>{outcome.reason}</code>
            </td>
          </tr>
          <tr>
            <th>操作人</th>
            <td>{outcome.operator}</td>
          </tr>
          <tr>
            <th>帧区间证据</th>
            <td>
              <code>
                {result.seqRange.min}–{result.seqRange.max}
              </code>{" "}
              · 校验值 <code>0x{(result.actualFnv >>> 0).toString(16).padStart(8, "0")}</code>
            </td>
          </tr>
        </tbody>
      </table>
      <p className="status">
        帧区间与校验值已写入审计。可继续扫码下一份样本。
      </p>
      <div style={{ marginTop: 12 }}>
        <button className="primary" onClick={onRetransmit} data-testid="btn-next">
          继续扫码
        </button>
      </div>
    </div>
  );
}

/** The camera preview lives outside the React tree — toggle it directly. */
function togglePreview(show: boolean): void {
  const preview = document.getElementById("preview");
  if (preview) preview.style.display = show ? "block" : "none";
}

const host = document.getElementById("app");
if (host) {
  createRoot(host).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
