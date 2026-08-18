// 批量会话列表：复核员在工作日高频使用的「看历史」面板。
//
// 纪律（spec.md「## 批量会话列表 + 状态筛选」）：
//
//  - 顶部下拉过滤 4 态（draft / pending_confirm / lis_written / rejected），
//    默认「全部」。状态白名单在服务端兜底（src/lis/query.ts → AUDIT_STATUSES），
//    本组件只展示。
//  - 顶部搜索框按 sample_id 模糊匹配（大小写不敏感），SQL 层用 LOWER LIKE。
//    服务端用 `escapeLike` 转义 `%` `_`，本组件不需要再处理。
//  - 分页 50 条 / 页；左下角显示「第 N-M 条 / 共 X 条」，右下角「上一页 / 下一页」。
//  - sample_id 一律走 src/core/redact.ts 脱敏（与 confirm.tsx / result.tsx 同口径）；
//    复核员只需看到「前缀 + 后缀」以肉眼比对仪器屏幕。
//  - 点击行 → onSelect(sessionId) → 父组件挂 SessionDetailPanel。
//  - 状态徽章配色与 confirm.tsx / result.tsx 一致：ok = 已写入 LIS /
//    bad = 已退回 / 普通 = 待复核 / 草稿。

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  listSessions,
  SESSION_STATUS_FILTERS,
  type ListSessionsError,
  type SessionListItem,
  type SessionStatusFilter,
} from "../api.js";
import { redactSampleId } from "../../../core/redact.js";

export type StatusFilterValue = SessionStatusFilter | "all";

const STATUS_LABELS: Record<StatusFilterValue, string> = {
  all: "全部",
  draft: "草稿（扫码未完成）",
  pending_confirm: "待复核",
  lis_written: "已写入 LIS",
  rejected: "已退回",
};

/** Tiny badge helper mirroring ui/confirm.tsx → row + .badge conventions. */
function StatusBadge({ status }: { status: SessionStatusFilter }): JSX.Element {
  const cls =
    status === "lis_written"
      ? "badge ok"
      : status === "rejected"
        ? "badge bad"
        : status === "pending_confirm"
          ? "badge"
          : "badge";
  const text =
    status === "lis_written"
      ? "已写入"
      : status === "rejected"
        ? "已退回"
        : status === "pending_confirm"
          ? "待复核"
          : "草稿";
  return <span className={cls} data-testid={`status-${status}`}>{text}</span>;
}

export interface SessionListPanelProps {
  /** When non-null, the list auto-refreshes after a successful confirm / reject. */
  refreshToken?: number;
  /** Called when the reviewer picks a row. */
  onSelect(sessionId: number): void;
}

/** One row in the list. Kept as a tiny presentational component so the
 * parent doesn't re-render the whole table when only the hover state moves. */
function SessionRow({
  item,
  onSelect,
}: {
  item: SessionListItem;
  onSelect(sessionId: number): void;
}): JSX.Element {
  const redactedSample = item.sample_id ? redactSampleId(item.sample_id) : "****";
  const updatedAt = item.updated_at?.replace("T", " ").slice(0, 16) ?? "—";
  return (
    <tr
      data-testid={`session-row-${item.session_id}`}
      onClick={() => onSelect(item.session_id)}
      style={{ cursor: "pointer" }}
    >
      <td>
        <code>#{item.session_id}</code>
      </td>
      <td>{redactedSample}</td>
      <td>{item.device_sn ?? "—"}</td>
      <td>
        <StatusBadge status={item.status} />
      </td>
      <td>{item.operator ?? "—"}</td>
      <td className="muted">{updatedAt}</td>
    </tr>
  );
}

export function SessionListPanel({
  refreshToken,
  onSelect,
}: SessionListPanelProps): JSX.Element {
  const [status, setStatus] = useState<StatusFilterValue>("all");
  const [q, setQ] = useState("");
  // Debounce q so we don't fire a request per keystroke.
  const [qDebounced, setQDebounced] = useState("");
  const [offset, setOffset] = useState(0);
  const [items, setItems] = useState<SessionListItem[]>([]);
  const [total, setTotal] = useState(0);
  const [limit] = useState(50);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Debounce search box → server request.
  useEffect(() => {
    const t = setTimeout(() => setQDebounced(q.trim()), 250);
    return () => clearTimeout(t);
  }, [q]);

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await listSessions({
        status: status === "all" ? null : status,
        q: qDebounced || null,
        limit,
        offset,
      });
      setItems(res.items);
      setTotal(res.total);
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
  }, [status, qDebounced, limit, offset]);

  // Reload when any of the filter inputs change (or after refreshToken
  // bumps from a successful confirm/reject).
  useEffect(() => {
    void reload();
  }, [reload, refreshToken]);

  // Reset to first page when filters change so the reviewer doesn't end
  // up stranded on page 5 with an empty result set.
  useEffect(() => {
    setOffset(0);
  }, [status, qDebounced]);

  const pageStart = total === 0 ? 0 : offset + 1;
  const pageEnd = Math.min(offset + limit, total);
  const hasPrev = offset > 0;
  const hasNext = offset + limit < total;

  const filterChips = useMemo(
    () =>
      (["all", ...SESSION_STATUS_FILTERS] as StatusFilterValue[]).map((v) => ({
        value: v,
        label: STATUS_LABELS[v],
      })),
    [],
  );

  return (
    <div className="card" data-testid="session-list-panel">
      <div className="row">
        <strong>会话列表</strong>
        <span className="muted">
          共 <strong>{total}</strong> 条
        </span>
      </div>

      <div
        style={{
          display: "flex",
          gap: 8,
          marginTop: 10,
          alignItems: "center",
          flexWrap: "wrap",
        }}
      >
        <label style={{ fontSize: 13 }}>
          状态：
          <select
            value={status}
            onChange={(e) => setStatus(e.target.value as StatusFilterValue)}
            data-testid="filter-status"
            style={{ marginLeft: 6, padding: "4px 8px" }}
          >
            {filterChips.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </select>
        </label>

        <label style={{ fontSize: 13, flex: 1, minWidth: 200 }}>
          样本号：
          <input
            type="search"
            value={q}
            placeholder="按样本号模糊搜索（大小写不敏感）"
            onChange={(e) => setQ(e.target.value)}
            data-testid="filter-q"
            style={{
              marginLeft: 6,
              padding: "4px 8px",
              width: "calc(100% - 110px)",
              minWidth: 160,
            }}
          />
        </label>

        <button
          onClick={() => void reload()}
          disabled={loading}
          data-testid="btn-reload"
          style={{ padding: "5px 12px" }}
        >
          {loading ? "加载中…" : "刷新"}
        </button>
      </div>

      {error && (
        <p className="status" style={{ color: "var(--bad)" }} data-testid="list-error">
          {error}
        </p>
      )}

      <table style={{ marginTop: 12 }} data-testid="session-table">
        <thead>
          <tr>
            <th>会话号</th>
            <th>样本号（脱敏）</th>
            <th>仪器</th>
            <th>状态</th>
            <th>操作人</th>
            <th>更新时间</th>
          </tr>
        </thead>
        <tbody>
          {items.length === 0 && !loading && (
            <tr>
              <td colSpan={6} className="muted" style={{ textAlign: "center", padding: 16 }}>
                暂无符合条件的会话
              </td>
            </tr>
          )}
          {items.map((it) => (
            <SessionRow key={it.session_id} item={it} onSelect={onSelect} />
          ))}
        </tbody>
      </table>

      <div
        className="row"
        style={{ marginTop: 10, fontSize: 13 }}
        data-testid="pagination"
      >
        <span className="muted">
          {total === 0 ? "—" : `第 ${pageStart}–${pageEnd} 条 / 共 ${total} 条`}
        </span>
        <span>
          <button
            onClick={() => setOffset(Math.max(0, offset - limit))}
            disabled={!hasPrev || loading}
            data-testid="btn-prev"
            style={{ padding: "5px 12px", marginRight: 6 }}
          >
            上一页
          </button>
          <button
            onClick={() => setOffset(offset + limit)}
            disabled={!hasNext || loading}
            data-testid="btn-next-page"
            style={{ padding: "5px 12px" }}
          >
            下一页
          </button>
        </span>
      </div>
    </div>
  );
}