// LIS audit query helpers — single source of truth for the 4-state status
// whitelist and the SQL builder for GET /audit filter parameters.
//
// Why a dedicated module:
//   1. mock-server.ts (mock) and api/server.ts (real workstation API) need
//      the same filter semantics. Sharing here avoids drift between the
//      two implementations.
//   2. The status enum must mirror src/store/state.ts → ALLOWED transitions
//      (draft / pending_confirm / lis_written / rejected). Putting it here
//      means a state-machine change only touches one file.
//
// Filter semantics (matches spec.md → `## mock 替身审计查询`):
//   status    → INNER JOIN sessions; only audit rows whose session has
//                the requested status are returned. Status MUST be in
//                AUDIT_STATUSES whitelist; any other value throws so the
//                caller can translate to 400.
//   since     → audit.occurred_at >= since (ISO-8601 lexicographic
//                compare works because we always write Z-suffixed UTC).
//   operator  → exact match on audit.operator.
//   limit     → bounded by MAX_AUDIT_ROWS in mock-server.ts; default 50.
//
// Response shape returned by the HTTP layer is unchanged:
//   { count, items: LisAuditEntry[] }.

export type AuditStatus =
  | "draft"
  | "pending_confirm"
  | "lis_written"
  | "rejected";

export const AUDIT_STATUSES: readonly AuditStatus[] = [
  "draft",
  "pending_confirm",
  "lis_written",
  "rejected",
];

export interface AuditQueryFilters {
  /** Restrict to audit rows whose session.status matches. */
  status?: string;
  /** ISO-8601 lower bound (inclusive) on audit.occurred_at. */
  since?: string;
  /** Exact match on audit.operator. */
  operator?: string;
  /** Exact match on audit.reason (e.g. 'lis_retry_exhausted' / 'lis_client_error' / 'manual_reject'). */
  reason?: string;
  /** Page size; defaults to 50, capped at MAX_AUDIT_ROWS by caller. */
  limit?: number;
}

export interface AuditQuery {
  sql: string;
  params: unknown[];
}

export function isAuditStatus(value: unknown): value is AuditStatus {
  return typeof value === "string" && (AUDIT_STATUSES as readonly string[]).includes(value);
}

/**
 * Validate and coerce raw query parameters into a normalized filter set.
 * Throws InvalidAuditQueryError on unknown status (so HTTP layer can
 * respond 400) or unparseable since / operator / reason (so HTTP layer can 400).
 *
 * Whitelist of audit.reason values: not enumerated here. Reason strings are
 * produced by src/lis/audit_classifier.ts → mapErrorToAuditCategory plus a
 * small manual set (manual_reject / hash_mismatch / missing_field). Length
 * capped at 64 chars; SQL accepts anything ≤ that bound.
 */
export function normalizeAuditFilters(raw: {
  status?: string | null;
  since?: string | null;
  operator?: string | null;
  reason?: string | null;
  limit?: string | number | null;
}): AuditQueryFilters {
  let status: string | undefined;
  if (raw.status != null && raw.status !== "") {
    if (!isAuditStatus(raw.status)) {
      throw new InvalidAuditQueryError(
        `status: unknown value '${raw.status}' (allowed: ${AUDIT_STATUSES.join(", ")})`,
      );
    }
    status = raw.status;
  }

  let since: string | undefined;
  if (raw.since != null && raw.since !== "") {
    // ISO-8601 minimum sanity check; SQLite compares lexicographically
    // so a non-Z suffix would still order OK, but we flag obvious garbage.
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?$/.test(raw.since)) {
      throw new InvalidAuditQueryError(`since: not ISO-8601 ('${raw.since}')`);
    }
    since = raw.since;
  }

  let operator: string | undefined;
  if (raw.operator != null && raw.operator !== "") {
    if (typeof raw.operator !== "string" || raw.operator.length > 64) {
      throw new InvalidAuditQueryError("operator: must be a non-empty string ≤64 chars");
    }
    operator = raw.operator;
  }

  let reason: string | undefined;
  if (raw.reason != null && raw.reason !== "") {
    if (typeof raw.reason !== "string" || raw.reason.length > 64) {
      throw new InvalidAuditQueryError("reason: must be a non-empty string ≤64 chars");
    }
    reason = raw.reason;
  }

  let limit: number | undefined;
  if (raw.limit != null && raw.limit !== "") {
    const n = typeof raw.limit === "number" ? raw.limit : Number(raw.limit);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) {
      throw new InvalidAuditQueryError(`limit: must be a positive integer ('${raw.limit}')`);
    }
    limit = n;
  }

  return { status, since, operator, reason, limit };
}

/**
 * Build the prepared SQL + params for a filtered audit query. The query
 * INNER JOINs `audit` with `sessions` so callers can filter by session
 * status (e.g. "give me audit rows for rejected sessions"). When status
 * is not provided the JOIN still filters rows whose session exists, so
 * orphan audit rows (manual inserts) are excluded.
 */
export function buildAuditQuery(filters: AuditQueryFilters): AuditQuery {
  const params: unknown[] = [];
  const where: string[] = [];

  let sql = `
    SELECT a.session_id, a.event, a.payload_json, a.occurred_at, a.operator, a.reason
    FROM audit a
    INNER JOIN sessions s ON s.session_id = a.session_id
    WHERE 1 = 1
  `;

  if (filters.status !== undefined) {
    sql += ` AND s.status = ?`;
    params.push(filters.status);
  }
  if (filters.since !== undefined) {
    sql += ` AND a.occurred_at >= ?`;
    params.push(filters.since);
  }
  if (filters.operator !== undefined) {
    sql += ` AND a.operator = ?`;
    params.push(filters.operator);
  }
  if (filters.reason !== undefined) {
    sql += ` AND a.reason = ?`;
    params.push(filters.reason);
  }

  sql += ` ORDER BY a.occurred_at DESC, a.id DESC LIMIT ?`;
  params.push(filters.limit ?? 50);

  return { sql, params };
}

/**
 * Build the SQL + params for a /stats summary that buckets sessions by
 * status. All four AUDIT_STATUSES are returned, even when their count is
 * zero, so consumers (UI dashboards, monitoring) never have to handle
 * `undefined` keys.
 */
export function buildStatsQuery(): { sql: string; params: unknown[] } {
  // Single GROUP BY query, then the caller fuses with AUDIT_STATUSES zeros.
  return {
    sql: `SELECT status, COUNT(*) as n FROM sessions GROUP BY status`,
    params: [],
  };
}

// --- /api/sessions list query (Task 28) ----------------------------------
//
// Same filter discipline as buildAuditQuery: status whitelist + ISO-style
// coercion for `since`/`limit`, plus a LIKE escape for the fuzzy search on
// sample_id. We return both the list query and the total-count query so
// the API layer can render "showing 1–50 of N" pagination without a second
// round-trip.

export interface SessionQueryFilters {
  status?: string;
  /** Fuzzy match on sample_id (LIKE %q%); escaped for `%` and `_`. */
  q?: string;
  limit?: number;
  offset?: number;
}

export interface SessionQuery {
  listSql: string;
  listParams: unknown[];
  countSql: string;
  countParams: unknown[];
}

export const SESSION_LIST_DEFAULT_LIMIT = 50;
export const SESSION_LIST_MAX_LIMIT = 500;

export function normalizeSessionFilters(raw: {
  status?: string | null;
  q?: string | null;
  limit?: string | number | null;
  offset?: string | number | null;
}): SessionQueryFilters {
  let status: string | undefined;
  if (raw.status != null && raw.status !== "") {
    if (!isAuditStatus(raw.status)) {
      throw new InvalidAuditQueryError(
        `status: unknown value '${raw.status}' (allowed: ${AUDIT_STATUSES.join(", ")})`,
      );
    }
    status = raw.status;
  }

  let q: string | undefined;
  if (raw.q != null && raw.q !== "") {
    if (typeof raw.q !== "string" || raw.q.length > 64) {
      throw new InvalidAuditQueryError("q: must be a non-empty string ≤64 chars");
    }
    q = raw.q;
  }

  let limit: number | undefined;
  if (raw.limit != null && raw.limit !== "") {
    const n = typeof raw.limit === "number" ? raw.limit : Number(raw.limit);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) {
      throw new InvalidAuditQueryError(`limit: must be a positive integer ('${raw.limit}')`);
    }
    limit = Math.min(SESSION_LIST_MAX_LIMIT, n);
  }

  let offset: number | undefined;
  if (raw.offset != null && raw.offset !== "") {
    const n = typeof raw.offset === "number" ? raw.offset : Number(raw.offset);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) {
      throw new InvalidAuditQueryError(`offset: must be a non-negative integer ('${raw.offset}')`);
    }
    offset = n;
  }

  return { status, q, limit, offset };
}

/** Escape `%` and `_` for safe use inside a LIKE pattern. */
function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * Build prepared SQL for both the page (LIMIT/OFFSET) and the total count
 * so the API can answer `{ items, total, limit, offset }` in one go.
 *
 * Filter semantics (matches spec.md → `## 批量会话列表`):
 *   status    → exact match on sessions.status (whitelist).
 *   q         → case-insensitive substring match on sample_id. We use
 *               `LIKE` with `LOWER()` so 'lab' matches 'LAB...' — the
 *               stored sample_id is mixed-case from the LIS protocol.
 *   limit     → page size; defaults to SESSION_LIST_DEFAULT_LIMIT (50),
 *               hard-capped at SESSION_LIST_MAX_LIMIT (500) by the caller.
 *   offset    → zero-based page offset; defaults to 0.
 */
export function buildSessionQuery(filters: SessionQueryFilters): SessionQuery {
  const listParams: unknown[] = [];
  const where: string[] = [];

  let listSql = `
    SELECT session_id, status, operator, sample_id, device_sn,
           total_len, payload_fnv, created_at, updated_at, final_reason
    FROM sessions
    WHERE 1 = 1
  `;

  if (filters.status !== undefined) {
    listSql += ` AND status = ?`;
    listParams.push(filters.status);
  }
  if (filters.q !== undefined) {
    listSql += ` AND LOWER(sample_id) LIKE LOWER(?) ESCAPE '\\'`;
    listParams.push(`%${escapeLike(filters.q)}%`);
  }

  const limit = filters.limit ?? SESSION_LIST_DEFAULT_LIMIT;
  const offset = filters.offset ?? 0;
  listSql += ` ORDER BY updated_at DESC, session_id DESC LIMIT ? OFFSET ?`;
  listParams.push(limit, offset);

  // count(*) with same WHERE clause so total = matched-row count (not
  // table size). Same param ordering as list up to LIMIT/OFFSET.
  const countParams: unknown[] = listParams.slice(0, listParams.length - 2);
  const countSql = `SELECT COUNT(*) AS n FROM sessions WHERE 1 = 1${
    filters.status !== undefined ? ` AND status = ?` : ""
  }${filters.q !== undefined ? ` AND LOWER(sample_id) LIKE LOWER(?) ESCAPE '\\'` : ""}`;

  return { listSql, listParams, countSql, countParams };
}

export class InvalidAuditQueryError extends Error {
  constructor(message: string) {
    super(`invalid audit query: ${message}`);
    this.name = "InvalidAuditQueryError";
  }
}
