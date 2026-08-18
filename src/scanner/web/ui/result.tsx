// Result panel — the gate between "bytes arrived" and "a human may act".
//
// Two outcomes, deliberately asymmetric:
//
//  - hash verified: show a redacted summary and offer 待复核. Nothing is
//    written to the LIS here; confirmation is a separate human step (Task 10).
//  - hash mismatch: the whole batch is 退回. No partial acceptance, no "looks
//    close enough" — FNV-1a is the only integrity signal on a one-way channel,
//    and the frame range is kept on screen as evidence for whoever
//    investigates whether this was interference or tampering.
//
// Patient identifiers are shown redacted. The workstation browser is the wrong
// place for cleartext identity; the reviewer only needs enough to match the
// record to the sample in front of them.

import type { ScanResult } from "../scan.js";
import type { LabRecord } from "../../../core/schema.js";
import { validateLabRecord } from "../../../core/validate.js";

export interface ResultPanelProps {
  result: ScanResult;
  /** Advance to the review panel (Task 10 wires the confirm/LIS write). */
  onReview(record: LabRecord, result: ScanResult): void;
  /** Discard and listen for a fresh sessionId. */
  onRetransmit(): void;
}

// Redaction is local and minimal for now; Task 27 centralises the policy in
// src/core/redact.ts and this panel switches over to it.
function maskSampleId(id: string): string {
  if (id.length <= 6) return "*".repeat(Math.max(1, id.length));
  return `${id.slice(0, 4)}***${id.slice(-2)}`;
}

function maskPatientId(id: string): string {
  if (id.length <= 4) return "****";
  return `****${id.slice(-4)}`;
}

function hex32(n: number): string {
  return `0x${(n >>> 0).toString(16).padStart(8, "0")}`;
}

export function ResultPanel({ result, onReview, onRetransmit }: ResultPanelProps) {
  // Hash first. A payload that failed integrity is never parsed as a record.
  if (!result.hashOk) {
    return (
      <div className="card" data-testid="result-rejected">
        <div className="row">
          <strong>接收结果</strong>
          <span className="badge bad">退回 · 校验不通过</span>
        </div>

        <p className="status">
          本批数据的完整性校验未通过，已整批退回，不会写入 LIS。请重新回传；
          若连续多次失败，请记录下方帧区间后联系信息科。
        </p>

        <table style={{ marginTop: 6 }}>
          <tbody>
            <tr>
              <th>会话号</th>
              <td>
                <code>#{result.sessionId}</code>
              </td>
            </tr>
            <tr>
              <th>帧区间</th>
              <td>
                <code>
                  {result.seqRange.min} – {result.seqRange.max}
                </code>
                （已收 {result.framesCollected} 帧，重复 {result.framesDuplicate} 帧）
              </td>
            </tr>
            <tr>
              <th>应为校验值</th>
              <td>
                <code>{hex32(result.expectedFnv)}</code>
              </td>
            </tr>
            <tr>
              <th>实收校验值</th>
              <td>
                <code>{hex32(result.actualFnv)}</code>
              </td>
            </tr>
          </tbody>
        </table>

        <ol className="guide">
          <li>确认仪器侧 QR 流未被遮挡、屏幕未息屏，重新点「导出」。</li>
          <li>把摄像头稳定对准屏幕，尽量让二维码占满取景框。</li>
          <li>若仍失败，改用 PNG 帧序列导出 + 离线解码兜底路径。</li>
        </ol>

        <div style={{ marginTop: 12 }}>
          <button className="danger" onClick={onRetransmit} data-testid="btn-retransmit">
            重新扫码
          </button>
        </div>
      </div>
    );
  }

  const text = new TextDecoder().decode(result.payload);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  const validation = parsed === null ? null : validateLabRecord(parsed);

  // Integrity passed but the content is not a usable record — also a 退回,
  // with the reason pointing at fields rather than at the channel.
  if (!validation || !validation.ok) {
    const missing = validation && !validation.ok ? validation.missing : ["整条记录无法解析"];
    return (
      <div className="card" data-testid="result-invalid">
        <div className="row">
          <strong>接收结果</strong>
          <span className="badge bad">退回 · 字段缺失</span>
        </div>
        <p className="status">
          数据传输完整（校验通过），但内容不是一条完整的检验记录，无法写入 LIS。
          请在仪器侧核对导出内容后重新回传。
        </p>
        <table style={{ marginTop: 6 }}>
          <tbody>
            <tr>
              <th>会话号</th>
              <td>
                <code>#{result.sessionId}</code>
              </td>
            </tr>
            <tr>
              <th>缺失 / 异常字段</th>
              <td data-testid="missing-fields">{missing.join("、")}</td>
            </tr>
          </tbody>
        </table>
        <div style={{ marginTop: 12 }}>
          <button className="danger" onClick={onRetransmit} data-testid="btn-retransmit">
            重新扫码
          </button>
        </div>
      </div>
    );
  }

  const record = validation.record;
  const rate =
    result.elapsedSeconds > 0
      ? (result.totalLen / 1024 / result.elapsedSeconds).toFixed(1)
      : "—";

  return (
    <div className="card" data-testid="result-ok">
      <div className="row">
        <strong>接收结果</strong>
        <span className="badge ok">校验通过 · 待复核</span>
      </div>

      <table style={{ marginTop: 8 }}>
        <tbody>
          <tr>
            <th>样本号</th>
            <td data-testid="masked-sample">{maskSampleId(record.sample_id)}</td>
          </tr>
          <tr>
            <th>患者标识</th>
            <td data-testid="masked-patient">{maskPatientId(record.patient_id)}</td>
          </tr>
          <tr>
            <th>检验时间</th>
            <td>{record.test_time}</td>
          </tr>
          <tr>
            <th>仪器编号</th>
            <td>
              <code>{record.device_sn}</code>
            </td>
          </tr>
          <tr>
            <th>项目数</th>
            <td>{record.items.length} 项</td>
          </tr>
          <tr>
            <th>完整性校验</th>
            <td>
              <code>{hex32(result.actualFnv)}</code> 一致
            </td>
          </tr>
        </tbody>
      </table>

      <div className="status">
        {result.framesCollected} 帧 · {(result.totalLen / 1024).toFixed(1)} KB ·
        用时 {result.elapsedSeconds.toFixed(1)} s · {rate} KB/s
      </div>

      <p className="status">
        数据已完整还原并通过校验，尚未写入 LIS。请核对样本号与项目数后进入复核。
      </p>

      <div style={{ marginTop: 12, display: "flex", gap: 10 }}>
        <button
          className="primary"
          onClick={() => onReview(record, result)}
          data-testid="btn-review"
        >
          待复核
        </button>
        <button onClick={onRetransmit} data-testid="btn-rescan">
          重新扫码
        </button>
      </div>
    </div>
  );
}
