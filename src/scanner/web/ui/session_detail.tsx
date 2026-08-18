// 会话详情面板：复核员点击会话列表某行后展开。
//
// 展示三件事：
//
//  1. 会话元数据（脱敏）：样本号前缀 + 后缀、仪器、payload_fnv（完整保留，
//     是技术核对字段不是身份信息）、时间、操作人。
//  2. frames 表：扫码端 peel 阶段记录的每帧元数据（seq / payloadFnv_raw /
//     received_at），便于复核员确认「到底收了多少帧 / 是否存在重复」。
//  3. audit 轨迹：状态机迁移 + LIS 写入 / 退回事件，按时间序展示。
//     operator 与 reason 来自 src/store/sqlite.ts → audit 列。
//
// 数据来源：GET /api/sessions/:id → { session, audit }。frames 由服务端从
// SQLite JOIN 出（同会话），所以本组件一次拉取就能渲染完整详情，无需
// 多次 round-trip。
//
// 与 ui/confirm.tsx 一样：sample_id / patient_id 走 src/core/redact.ts 脱敏；
// payload_fnv 走完整 32-bit hex；时间只到分钟。

import { useCallback, useEffect, useState } from "react";
import {
  getSessionDetail,
  type ListSessionsError,
  type SessionDetail,
} from "../api.js";
import { redactSampleId, redactTestTime, redactDeviceSn } from "../../../core/redact.js";

export interface SessionDetailPanelProps {
  sessionId: number;
  /** Optional refresh trigger after confirm/reject (or after list refresh). */
  refreshToken?: number;
  onClose(): void;
}

function hex32(n: number): string {
  return `0x${(n >>> 0).toString(16).padStart(8, "0")}`;
}

function StatusLabel({ status }: { status: SessionDetail["session"]["status"] }): JSX.Element {
  const cls =
    status === "lis_written"
      ? "badge ok"
      : status === "rejected"
        ? "badge bad"
        : "badge";
  const text =
    status === "lis_written"
      ? "已写入 LIS"
      : status === "rejected"
        ? "已退回"
        : status === "pending_confirm"
          ? "待复核"
          : "草稿";
  return <span className={cls} data-testid={`detail-status-${status}`}>{text}</span>;
}

interface SessionDetailResponseWithFrames extends SessionDetail {
  frames?: Array<{
    seq: number;
    k: number;
    block_len: number;
    payload_fnv_raw: number;
    received_at: string;
  }>;
}

/** Lightweight fetch helper that also surfaces the frames table when the
 * server includes it. The base SessionDetail type only promises {session,
 * audit}, but the workstation API server (Task 28) also returns `frames`
 * via an INNER JOIN; we read it via a relaxed typing here so a future
 * schema change doesn't ripple. */
async function fetchDetail(sessionId: number): Promise<SessionDetailResponseWithFrames> {
  const res = await fetch(
    `${typeof location !== "undefined" && location?.port === "5173"
      ? `http://${location.hostname}:7101`
      : typeof location !== "undefined"
        ? location.origin
        : "http://127.0.0.1:7101"
    }/api/sessions/${sessionId}`,
  );
  if (!res.ok) {
    const text = await res.text();
    throw {
      kind: "http",
      status: res.status,
      message: `查询会话失败 (HTTP ${res.status})：${text}`,
    } as const;
  }
  return (await res.json()) as SessionDetailResponseWithFrames;
}

export function SessionDetailPanel({
  sessionId,
  refreshToken,
  onClose,
}: SessionDetailPanelProps): JSX.Element {
  const [detail, setDetail] = useState<SessionDetailResponseWithFrames | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const d = await fetchDetail(sessionId);
      setDetail(d);
    } catch (err) {
      const e = err as ListSessionsError;
      setError(
        e.kind === "network"
          ? `无法连接工作站 API：${e.message}`
          : `查询失败 (HTTP ${e.status})：${e.message}`,
      );
    } finally {
      setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    void reload();
  }, [reload, refreshToken]);

  if (loading && !detail) {
    return (
      <div className="card" data-testid="session-detail-loading">
        <div className="row">
          <strong>会话 #{sessionId}</strong>
          <button onClick={onClose} data-testid="btn-close">
            关闭
          </button>
        </div>
        <p className="status">加载中…</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="card" data-testid="session-detail-error">
        <div className="row">
          <strong>会话 #{sessionId}</strong>
          <button onClick={onClose} data-testid="btn-close">
            关闭
          </button>
        </div>
        <p className="status" style={{ color: "var(--bad)" }}>
          {error}
        </p>
        <div style={{ marginTop: 8 }}>
          <button onClick={() => void reload()} data-testid="btn-retry">
            重试
          </button>
        </div>
      </div>
    );
  }

  if (!detail) return <></>;

  const s = detail.session;
  const redactedSample = s.sample_id ? redactSampleId(s.sample_id) : "****";
  const deviceSn = s.device_sn ? redactDeviceSn(s.device_sn) : "—";
  const updatedAt = redactTestTime(s.updated_at);
  const createdAt = redactTestTime(s.created_at);
  const frames = detail.frames ?? [];

  return (
    <div className="card" data-testid="session-detail-panel">
      <div className="row">
        <strong>会话详情</strong>
        <span>
          <StatusLabel status={s.status} />
          <button
            onClick={onClose}
            data-testid="btn-close"
            style={{ marginLeft: 10, padding: "4px 12px" }}
          >
            关闭
          </button>
        </span>
      </div>

      <table style={{ marginTop: 10 }} data-testid="session-meta">
        <tbody>
          <tr>
            <th>会话号</th>
            <td>
              <code>#{s.session_id}</code>
            </td>
          </tr>
          <tr>
            <th>样本号（脱敏）</th>
            <td>
              <code>{redactedSample}</code>
            </td>
          </tr>
          <tr>
            <th>仪器</th>
            <td>
              <code>{deviceSn}</code>
            </td>
          </tr>
          <tr>
            <th>载荷字节数</th>
            <td>{s.total_len}</td>
          </tr>
          <tr>
            <th>完整性校验</th>
            <td>
              <code>{hex32(s.payload_fnv)}</code>
            </td>
          </tr>
          <tr>
            <th>操作人</th>
            <td>{s.operator ?? "—"}</td>
          </tr>
          {s.final_reason && (
            <tr>
              <th>最终原因</th>
              <td>
                <code>{s.final_reason}</code>
              </td>
            </tr>
          )}
          <tr>
            <th>创建时间</th>
            <td className="muted">{createdAt}</td>
          </tr>
          <tr>
            <th>更新时间</th>
            <td className="muted">{updatedAt}</td>
          </tr>
        </tbody>
      </table>

      <div style={{ marginTop: 14 }}>
        <strong>扫码帧区间（共 {frames.length} 帧）</strong>
        <table style={{ marginTop: 6 }} data-testid="frames-table">
          <thead>
            <tr>
              <th>seq</th>
              <th>k</th>
              <th>block_len</th>
              <th>payload_fnv_raw</th>
              <th>received_at</th>
            </tr>
          </thead>
          <tbody>
            {frames.length === 0 ? (
              <tr>
                <td colSpan={5} className="muted" style={{ textAlign: "center", padding: 8 }}>
                  无扫码帧记录（可能在另一工作站扫码）
                </td>
              </tr>
            ) : (
              frames.map((f) => (
                <tr key={`${f.seq}-${f.received_at}`}>
                  <td>
                    <code>{f.seq}</code>
                  </td>
                  <td>{f.k}</td>
                  <td>{f.block_len}</td>
                  <td>
                    <code>{hex32(f.payload_fnv_raw)}</code>
                  </td>
                  <td className="muted">{f.received_at.replace("T", " ").slice(0, 19)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <div style={{ marginTop: 14 }}>
        <strong>审计轨迹（共 {detail.audit.length} 条）</strong>
        <table style={{ marginTop: 6 }} data-testid="audit-table">
          <thead>
            <tr>
              <th>事件</th>
              <th>操作人</th>
              <th>原因</th>
              <th>时间</th>
            </tr>
          </thead>
          <tbody>
            {detail.audit.length === 0 ? (
              <tr>
                <td colSpan={4} className="muted" style={{ textAlign: "center", padding: 8 }}>
                  无审计记录
                </td>
              </tr>
            ) : (
              detail.audit.map((a, i) => (
                <tr key={`${a.occurred_at}-${i}`}>
                  <td>
                    <code>{a.event}</code>
                  </td>
                  <td>{a.operator ?? "—"}</td>
                  <td>{a.reason ? <code>{a.reason}</code> : "—"}</td>
                  <td className="muted">
                    {a.occurred_at.replace("T", " ").slice(0, 19)}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <div style={{ marginTop: 12 }}>
        <button
          onClick={() => void reload()}
          disabled={loading}
          data-testid="btn-refresh-detail"
          style={{ padding: "5px 12px" }}
        >
          {loading ? "刷新中…" : "刷新"}
        </button>
      </div>
    </div>
  );
}