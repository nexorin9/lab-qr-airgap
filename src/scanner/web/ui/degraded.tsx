// Workstation SPA fallback when the camera path is unavailable.
//
// Three failure modes route here, plus one opt-in path:
//
//   secure_context    plain-http-over-LAN (non-localhost host) blocks
//                     getUserMedia entirely. Most common case in a real
//                     instrument network: a separate workstation PC opens
//                     the scanner page by IP, not by hostname.
//   permission_denied the user (or workstation policy) refused camera.
//   no_camera         the OS reports no capture device.
//   user_choice       the operator clicked "改用 PNG" even though a
//                     camera exists — for instance when the instrument
//                     screen is in another room.
//
// All four converge on the same recovery: drop the encoder's PNG stream
// into the panel, or run `lab-qr-airgap scan --png-dir <dir>` from the
// CLI. Both paths land in decodePngSequence, which funnels back into
// ScanSession.ingestFrame — the same path the camera would have used.
// FNV-1a is the integrity check on this one-way channel; the bytes it
// verifies must be the same regardless of where they came from.

import { useCallback, useRef, useState } from "react";
import type { ScanSession } from "../scan.js";
import {
  decodePngSequence,
  type PngDecodeResult,
  type PngFileLike,
} from "../decode-png.js";

export type DegradedCause =
  | "secure_context"
  | "permission_denied"
  | "no_camera"
  | "user_choice";

export interface DegradedPanelProps {
  /** A ScanSession that has not yet been .start()'d; we ingest into it. */
  session: ScanSession | null;
  /** Why we routed here. Drives the title and the explanation copy. */
  cause: DegradedCause;
  /** Underlying message (e.g. "getUserMedia is not a function"). */
  detail?: string;
  /** Optional callback once the last PNG has been processed. */
  onPngComplete?(result: PngDecodeResult): void;
}

const CAUSE_TITLE: Record<DegradedCause, string> = {
  secure_context: "摄像头需要 HTTPS 安全上下文",
  permission_denied: "摄像头权限被拒绝",
  no_camera: "工作站无可用摄像头",
  user_choice: "改用 PNG 帧序列导入",
};

const CAUSE_DETAIL: Record<DegradedCause, string> = {
  secure_context:
    "当前页面以非安全方式打开（如 http://跨设备访问），getUserMedia 在浏览器策略下不可用。",
  permission_denied:
    "用户拒绝了摄像头权限，或工作站隐私策略关闭了摄像头。",
  no_camera: "系统未识别到摄像头，请检查设备管理器或改用 PNG 帧序列兜底。",
  user_choice: "已主动放弃摄像头路径，改用 PNG 帧序列导入。",
};

export function DegradedPanel({
  session,
  cause,
  detail,
  onPngComplete,
}: DegradedPanelProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<
    { decoded: number; total: number; fileName: string } | null
  >(null);
  const [error, setError] = useState<string | null>(null);
  const [summary, setSummary] = useState<PngDecodeResult | null>(null);

  const handleFiles = useCallback(
    async (files: FileList | null | undefined) => {
      if (!files || files.length === 0) return;
      if (!session) {
        setError("扫码会话尚未初始化，请刷新页面后重试。");
        return;
      }
      setBusy(true);
      setError(null);
      setSummary(null);
      setProgress({ decoded: 0, total: files.length, fileName: "" });

      const list = Array.from(files) as unknown as PngFileLike[];
      try {
        const result = await decodePngSequence(
          list,
          (bytes) => session.ingestFrame(bytes),
          {
            onProgress: (p) =>
              setProgress({
                decoded: p.decoded,
                total: p.total,
                fileName: p.fileName,
              }),
          },
        );
        setSummary(result);
        onPngComplete?.(result);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [session, onPngComplete],
  );

  const onDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      setDragging(false);
      void handleFiles(e.dataTransfer.files);
    },
    [handleFiles],
  );

  const onDragOver = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(true);
  }, []);

  const onDragLeave = useCallback(() => setDragging(false), []);

  return (
    <div className="card" data-testid="degraded-panel">
      <div className="row">
        <strong>{CAUSE_TITLE[cause]}</strong>
        <span className="badge bad">降级路径</span>
      </div>

      <p className="status">{CAUSE_DETAIL[cause]}</p>
      {detail && (
        <p className="status" data-testid="degraded-detail">
          系统消息：{detail}
        </p>
      )}

      <p className="status">
        请改用 CLI 扫码{" "}
        <code>lab-qr-airgap scan --png-dir &lt;dir&gt;</code>
        ，或在下方拖拽 / 选择仪器导出的 PNG 帧序列。
        后续解码、FNV-1a 校验、复核与 LIS 写入走与摄像头完全相同的路径。
      </p>

      <div
        onDrop={onDrop}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onClick={() => !busy && inputRef.current?.click()}
        style={{
          marginTop: 10,
          padding: "28px 16px",
          border: dragging ? "2px dashed var(--accent)" : "2px dashed var(--line)",
          borderRadius: 8,
          textAlign: "center",
          background: dragging ? "var(--bg-soft)" : "transparent",
          cursor: busy ? "wait" : "pointer",
        }}
        data-testid="dropzone"
      >
        <p style={{ margin: 0, color: "var(--muted)" }}>
          {busy ? "正在解码…" : "把仪器导出的 PNG 帧序列拖到这里"}
        </p>
        <p style={{ margin: "6px 0", color: "var(--muted)" }}>
          或点击此处选择文件
        </p>
        <input
          ref={inputRef}
          type="file"
          accept="image/png"
          multiple
          onChange={(e) => void handleFiles(e.target.files)}
          data-testid="png-input"
          disabled={busy}
          style={{ display: "none" }}
        />
      </div>

      {progress && progress.total > 0 && (
        <p className="status" data-testid="png-progress">
          正在解码 {progress.decoded} / {progress.total}
          {progress.fileName ? ` · ${progress.fileName}` : ""}
        </p>
      )}

      {error && (
        <p
          className="status"
          style={{ color: "var(--bad)" }}
          data-testid="png-error"
        >
          {error}
        </p>
      )}

      {summary && (
        <p className="status" data-testid="png-summary">
          导入完成：{summary.filesDecoded} / {summary.total} 帧已解码，
          摄入 {summary.bytesIngested} 字节；
          {summary.filesRejected > 0
            ? `${summary.filesRejected} 帧失败（${summary.errors[0]?.message ?? ""}）`
            : "无失败帧。"}
        </p>
      )}

      <p className="status" style={{ fontSize: 12, color: "var(--muted)" }}>
        PNG 帧序列由仪器侧{" "}
        <code>lab-qr-airgap encode --out png:&lt;dir&gt;</code> 产生，
        文件名按帧序号排序；本工具按文件名升序逐张解码。
      </p>
    </div>
  );
}