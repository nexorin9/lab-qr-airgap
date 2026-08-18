// Retransmit — the operator's escape hatch when the camera / decode loop has
// to be retired without leaving a stale capture chain feeding the next scan.
//
// Why a separate component: the 「重新扫码」 button is wired in three places
// (hash-mismatch result panel, missing-field result panel, end-of-flow card),
// and the wording / timing is subtly different in each:
//
//   - result panel (hash failed): the previous transfer left the decoder in
//     a terminal-but-failed state, and we want a fast re-arm.
//   - result panel (missing field): same, but the operator might want to
//     inspect what's missing first.
//   - end-of-flow card: the previous transfer finished cleanly; the button
//     means "I'm done with this sample, give me a clean state for the next
//     one" — not "this transfer failed".
//
// All three call ScanSession.reset(), which:
//   1. bumps captureGen — the in-flight rVFC chain from the previous run
//      sees gen !== captureGen on its next tick and retires (no zombie
//      callbacks feeding a stale decoder).
//   2. drops the LT decoder + frame tracking — the new sessionId's first
//      frame starts a fresh transfer.
//   3. flushes decodeTimes + captureTimes so the metrics panel doesn't
//      show ghost samples from the previous run.
//
// The reset() call is synchronous and idempotent; the parent supplies the
// ResetFn so we don't import ScanSession into a renderer.

import type { ResetFn, RetransmitContext } from "./retransmit.types.js";

export type RetransmitKind =
  /** Hash mismatch — fast re-arm, no extra confirmation. */
  | "hash_failed"
  /** Schema validation failed — same behaviour, different wording. */
  | "invalid_payload"
  /** End of a clean run — operator is moving on to the next sample. */
  | "next_sample";

export interface RetransmitButtonProps {
  /** How this button is being used. Wording changes; behaviour is the same. */
  kind: RetransmitKind;
  /** Called when the operator presses the button. */
  onRetransmit(): void;
  /**
   * Optional context shown next to the button — currently the session id
   * for the rejected transfer, so the operator can reference it when
   * contacting the information department.
   */
  context?: RetransmitContext;
}

/** Wording per kind. Kept in this file so all three call-sites stay in sync. */
const COPY: Record<
  RetransmitKind,
  { label: string; tip: string; testId: string }
> = {
  hash_failed: {
    label: "重新扫码",
    tip: "丢弃上一批失败帧并重启摄像头",
    testId: "btn-retransmit",
  },
  invalid_payload: {
    label: "重新扫码",
    tip: "回到扫码准备状态后再次对准仪器屏幕",
    testId: "btn-retransmit-invalid",
  },
  next_sample: {
    label: "继续扫码",
    tip: "准备接收下一份样本",
    testId: "btn-next",
  },
};

/**
 * Button that triggers `onRetransmit` after calling the optional `reset` hook.
 * Renderers should pass `reset={session.reset}` so the button itself stays
 * free of ScanSession imports; this keeps the renderer testable as a pure
 * React component (Task 21's test_progress_ui pattern).
 */
export function RetransmitButton({ kind, onRetransmit, context }: RetransmitButtonProps) {
  const copy = COPY[kind];
  const danger = kind === "hash_failed";
  return (
    <button
      className={danger ? "danger" : ""}
      onClick={onRetransmit}
      data-testid={copy.testId}
      title={copy.tip}
    >
      {copy.label}
      {context?.sessionId !== undefined ? (
        <span className="muted" style={{ marginLeft: 8 }}>
          （会话 #{context.sessionId}）
        </span>
      ) : null}
    </button>
  );
}

/**
 * Composite panel used by the rejected result flow (hash_failed + invalid_payload).
 * Bundles the reason badge + the frame-range evidence table with the
 * RetransmitButton so the two are visually anchored together.
 */
export interface RejectedPanelProps {
  kind: RetransmitKind;
  /** Distinct frames observed during the failed transfer. */
  framesCollected: number;
  /** Duplicate frames (sender looped past the receiver). */
  framesDuplicate: number;
  /** Inclusive seq range; preserved as evidence even though the transfer failed. */
  seqRange: { min: number; max: number };
  /** FNV-1a the header claimed. */
  expectedFnv: number;
  /** FNV-1a computed from the assembled bytes — diverged. */
  actualFnv: number;
  /** Which session this evidence belongs to. */
  sessionId: number;
  /** Optional list of missing/garbled fields, for the invalid_payload case. */
  missingFields?: readonly string[];
  /** Handler wired to RetransmitButton. */
  onRetransmit(): void;
}

function hex32(n: number): string {
  return `0x${(n >>> 0).toString(16).padStart(8, "0")}`;
}

export function RejectedPanel(props: RejectedPanelProps) {
  const isHash = props.kind === "hash_failed";
  return (
    <div className="card" data-testid={isHash ? "result-rejected" : "result-invalid"}>
      <div className="row">
        <strong>接收结果</strong>
        <span className="badge bad">
          {isHash ? "退回 · 校验不通过" : "退回 · 字段缺失"}
        </span>
      </div>

      <p className="status">
        {isHash
          ? "本批数据的完整性校验未通过，已整批退回，不会写入 LIS。请重新回传；若连续多次失败，请记录下方帧区间后联系信息科。"
          : "数据传输完整（校验通过），但内容不是一条完整的检验记录，无法写入 LIS。请在仪器侧核对导出内容后重新回传。"}
      </p>

      <table style={{ marginTop: 6 }}>
        <tbody>
          <tr>
            <th>会话号</th>
            <td>
              <code>#{props.sessionId}</code>
            </td>
          </tr>
          <tr>
            <th>帧区间</th>
            <td data-testid="rejected-seq-range">
              <code>
                {props.seqRange.min} – {props.seqRange.max}
              </code>
              （已收 {props.framesCollected} 帧，重复 {props.framesDuplicate} 帧）
            </td>
          </tr>
          {isHash ? (
            <>
              <tr>
                <th>应为校验值</th>
                <td>
                  <code>{hex32(props.expectedFnv)}</code>
                </td>
              </tr>
              <tr>
                <th>实收校验值</th>
                <td data-testid="rejected-actual-fnv">
                  <code>{hex32(props.actualFnv)}</code>
                </td>
              </tr>
            </>
          ) : (
            <tr>
              <th>缺失 / 异常字段</th>
              <td data-testid="missing-fields">
                {(props.missingFields ?? ["整条记录无法解析"]).join("、")}
              </td>
            </tr>
          )}
        </tbody>
      </table>

      <ol className="guide">
        {isHash ? (
          <>
            <li>确认仪器侧 QR 流未被遮挡、屏幕未息屏，重新点「导出」。</li>
            <li>把摄像头稳定对准屏幕，尽量让二维码占满取景框。</li>
            <li>若仍失败，改用 PNG 帧序列导出 + 离线解码兜底路径。</li>
          </>
        ) : (
          <>
            <li>回到导出端核对 JSON 字段是否齐全（见上方缺失字段）。</li>
            <li>重新点「导出」并确保 QR 流没有被截屏工具替换。</li>
          </>
        )}
      </ol>

      <div style={{ marginTop: 12 }}>
        <RetransmitButton
          kind={props.kind}
          onRetransmit={props.onRetransmit}
          context={{ sessionId: props.sessionId }}
        />
      </div>
    </div>
  );
}

// Re-export the type contract so other renderers can pass it through.
export type { ResetFn, RetransmitContext };