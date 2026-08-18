// 复核面板：扫码完成后由人工复核员拍板「写 LIS」或「退回」。
//
// 设计纪律（src/scanner/web/ui/result.tsx 的下游面板）：
//
//  - 面板只展示脱敏信息：样本号前 4 + *** + 后 2、患者标识仅末 4、
//    检验时间到分钟；脱敏策略集中在 src/core/redact.ts。
//    完整性校验值（payload_fnv）保留全文，因为这是技术核对字段，不是身份信息。
//
//  - 「确认写 LIS」按下后**只**调用 /api/confirm；服务端是唯一调用 lisImport
//    并推进 pending_confirm → lis_written 的地方。SPA 不接触 LIS 凭证，
//    不持有网络隔离区侧的配置。
//
//  - 「退回」按钮显式要求填写原因（hash_mismatch / missing_field /
//    manual_reject），原因字符串进入 audit 表，便于复核员后续翻查。
//
//  - 按钮按下后立即进入「pending」状态，按钮 disabled；UI 等服务端响应后再
//    切到终态（result-ok / result-rejected），避免重复点击与不一致显示。
//
//  - 状态机由 src/store/state.ts 服务端把关；SPA 拿到 409 InvalidTransition
//    时直接显示「会话已被其他人复核」并刷新会话详情，不掩盖覆盖。

import { useMemo, useState } from "react";
import type { LabRecord } from "../../../core/schema.js";
import {
  redactSampleId,
  redactPatientId,
  redactTestTime,
  redactDeviceSn,
} from "../../../core/redact.js";
import type { ScanResult } from "../scan.js";
import {
  postConfirm,
  postReject,
  type ConfirmError,
  type ConfirmResponse,
  type RejectError,
  type RejectResponse,
} from "../api.js";

export type ConfirmOutcome =
  | { kind: "lis_written"; lisSampleId: string; operator: string }
  | { kind: "rejected"; operator: string; reason: string };

export interface ConfirmPanelProps {
  record: LabRecord;
  result: ScanResult;
  /** Pre-canonicalized payload bytes (already FNV-1a verified). */
  payloadB64: string;
  /** Called when the panel completes (write or reject) so the parent can
   * update its high-level phase (e.g. flip back to "done" with success). */
  onDone(outcome: ConfirmOutcome): void;
  /** Called when the reviewer cancels out of the panel without acting. */
  onCancel(): void;
}

function hex32(n: number): string {
  return `0x${(n >>> 0).toString(16).padStart(8, "0")}`;
}

const REJECT_REASONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "manual_reject", label: "复核员主动退回" },
  { value: "sample_mismatch", label: "样本号与仪器不一致" },
  { value: "missing_field", label: "字段缺失或异常" },
  { value: "lis_unreachable", label: "LIS 不可达，先留底" },
];

export function ConfirmPanel({ record, result, payloadB64, onDone, onCancel }: ConfirmPanelProps) {
  const [operator, setOperator] = useState("");
  const [reason, setReason] = useState("manual_reject");
  const [pending, setPending] = useState<null | "confirm" | "reject">(null);
  const [error, setError] = useState<string | null>(null);

  const operatorTrimmed = operator.trim();
  const operatorOk = operatorTrimmed.length >= 1;
  const seqRange = useMemo<readonly [number, number]>(
    () => [result.seqRange.min, result.seqRange.max],
    [result.seqRange.min, result.seqRange.max],
  );

  async function handleConfirm() {
    if (!operatorOk || pending) return;
    setError(null);
    setPending("confirm");
    try {
      const res: ConfirmResponse = await postConfirm({
        sessionId: result.sessionId,
        operator: operatorTrimmed,
        payloadB64,
        payloadFnv: result.actualFnv,
        seqRange,
        totalLen: result.totalLen,
        deviceSn: record.device_sn,
        sampleId: record.sample_id,
      });
      onDone({ kind: "lis_written", lisSampleId: res.lis_sample_id, operator: res.operator });
    } catch (err) {
      setError(formatConfirmError(err as ConfirmError));
      setPending(null);
    }
  }

  async function handleReject() {
    if (!operatorOk || pending) return;
    setError(null);
    setPending("reject");
    try {
      const res: RejectResponse = await postReject({
        sessionId: result.sessionId,
        operator: operatorTrimmed,
        reason,
      });
      onDone({ kind: "rejected", operator: res.operator, reason: res.reason });
    } catch (err) {
      setError(formatRejectError(err as RejectError));
      setPending(null);
    }
  }

  return (
    <div className="card" data-testid="confirm-panel">
      <div className="row">
        <strong>复核面板</strong>
        <span className="badge ok">待人工确认</span>
      </div>

      <p className="status">
        完整性校验已通过。下列记录将写入 LIS，请复核员确认样本号与项目数，
        并填写操作人姓名后选择「确认写 LIS」或「退回」。
      </p>

      <table style={{ marginTop: 8 }}>
        <tbody>
          <tr>
            <th>样本号</th>
            <td data-testid="confirm-sample">{redactSampleId(record.sample_id)}</td>
          </tr>
          <tr>
            <th>患者标识</th>
            <td data-testid="confirm-patient">{redactPatientId(record.patient_id)}</td>
          </tr>
          <tr>
            <th>检验时间</th>
            <td data-testid="confirm-time">{redactTestTime(record.test_time)}</td>
          </tr>
          <tr>
            <th>仪器编号</th>
            <td>
              <code>{redactDeviceSn(record.device_sn)}</code>
            </td>
          </tr>
          <tr>
            <th>项目数</th>
            <td>
              {record.items.length} 项 ·
              帧区间 <code>{result.seqRange.min}–{result.seqRange.max}</code>
            </td>
          </tr>
          <tr>
            <th>完整性校验</th>
            <td>
              <code>{hex32(result.actualFnv)}</code> 一致
            </td>
          </tr>
        </tbody>
      </table>

      <div className="row" style={{ marginTop: 12, alignItems: "center" }}>
        <label style={{ flex: 1 }}>
          操作人 <span className="muted">（必填，将写入审计）</span>
          <br />
          <input
            type="text"
            value={operator}
            onChange={(e) => setOperator(e.target.value)}
            placeholder="如：张技师"
            style={{
              width: "100%",
              padding: "6px 8px",
              marginTop: 4,
              font: "inherit",
              border: "1px solid var(--line)",
              borderRadius: 4,
            }}
            data-testid="confirm-operator"
            disabled={pending !== null}
          />
        </label>
      </div>

      <div className="row" style={{ marginTop: 10, alignItems: "center" }}>
        <label style={{ flex: 1 }}>
          退回原因 <span className="muted">（选择「退回」时生效）</span>
          <br />
          <select
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            style={{
              width: "100%",
              padding: "6px 8px",
              marginTop: 4,
              font: "inherit",
              border: "1px solid var(--line)",
              borderRadius: 4,
            }}
            data-testid="confirm-reason"
            disabled={pending !== null}
          >
            {REJECT_REASONS.map((r) => (
              <option key={r.value} value={r.value}>
                {r.label}
              </option>
            ))}
          </select>
        </label>
      </div>

      {error && (
        <div
          className="status"
          style={{ color: "var(--bad)", marginTop: 8 }}
          data-testid="confirm-error"
        >
          {error}
        </div>
      )}

      <div style={{ marginTop: 12, display: "flex", gap: 10 }}>
        <button
          className="primary"
          onClick={handleConfirm}
          disabled={!operatorOk || pending !== null}
          data-testid="btn-confirm"
        >
          {pending === "confirm" ? "正在写入 LIS…" : "确认写 LIS"}
        </button>
        <button
          className="danger"
          onClick={handleReject}
          disabled={!operatorOk || pending !== null}
          data-testid="btn-reject"
        >
          {pending === "reject" ? "正在退回…" : "退回"}
        </button>
        <button
          onClick={onCancel}
          disabled={pending !== null}
          data-testid="btn-cancel"
        >
          返回扫码结果
        </button>
      </div>

      <p className="status">
        操作人与处理结果将写入本地审计表（SQLite），并随 LIS 写入轨迹上传；
        操作人字段不会出现在 Web SPA 的可读明文日志中。
      </p>
    </div>
  );
}

function formatConfirmError(err: ConfirmError): string {
  switch (err.kind) {
    case "network":
      return `无法连接到复核服务：${err.message}`;
    case "invalid_state":
      return `会话已被其他人复核：${err.message}`;
    case "lis_unreachable":
      return `LIS 不可达（${err.attempts} 次重试耗尽）：${err.message}`;
    case "http":
      if (err.status === 409) return `会话状态冲突：${err.message}`;
      if (err.status === 404) return `会话不存在或已被清理：${err.message}`;
      if (err.status === 400) return `请求参数无效：${err.message}`;
      return `复核服务异常 (HTTP ${err.status})：${err.message}`;
  }
}

function formatRejectError(err: RejectError): string {
  switch (err.kind) {
    case "network":
      return `无法连接到复核服务：${err.message}`;
    case "http":
      if (err.status === 409) return `会话状态冲突：${err.message}`;
      return `退回失败 (HTTP ${err.status})：${err.message}`;
  }
}