// Workstation → API client.
//
// The scanner SPA talks to the local API server (src/api/server.ts) rather
// than the LIS directly so that the workstation SQLite audit + 4-state
// machine sit between the human reviewer and the LIS write. This file is
// the thin fetch layer; all policy (transition validation, retry, audit)
// lives in the API server.
//
// All callers from the SPA should pass a clean (non-PII) view; we do not
// log operator / patient data here — that lands on the server-side audit
// trail, which is the right place for forensic records.

export interface ConfirmResponse {
  ok: true;
  status: "lis_written";
  lis_sample_id: string;
  session_id: number;
  operator: string;
  written_at: string;
}

export interface RejectResponse {
  ok: true;
  status: "rejected";
  session_id: number;
  operator: string;
  reason: string;
  rejected_at: string;
}

/**
 * Concrete failures surfaced to the UI. The reviewer sees a short reason
 * and a suggested action; the API server returns HTTP status + JSON
 * `{ ok: false, error, reason? }` and this layer maps it back to a typed
 * union so the panel can render the right copy.
 */
export type ConfirmError =
  | { kind: "network"; message: string }
  | { kind: "http"; status: number; message: string; reason?: string }
  | { kind: "invalid_state"; message: string }
  | { kind: "lis_unreachable"; message: string; attempts: number };

export type RejectError =
  | { kind: "network"; message: string }
  | { kind: "http"; status: number; message: string };

export interface ConfirmRequest {
  sessionId: number;
  operator: string;
  payloadB64: string;
  payloadFnv: number;
  seqRange: readonly [number, number];
  totalLen: number;
  deviceSn?: string;
  sampleId?: string;
}

export interface RejectRequest {
  sessionId: number;
  operator: string;
  reason: string;
}

/** Base URL for the API server. Defaults to the local API port from the
 * Vite dev environment. In production the SPA is served behind the same
 * origin so the path defaults work without configuration. */
export function defaultApiBase(): string {
  if (typeof location !== "undefined" && location?.origin) {
    // Vite serves SPA on :5173 and the API on :7101; in dev we must
    // explicitly point at :7101. In a same-origin deploy (compose.yaml
    // via nginx) the relative path works.
    if (location.port === "5173" || location.port === "5174") {
      return `http://${location.hostname}:7101`;
    }
    return location.origin;
  }
  return "http://127.0.0.1:7101";
}

/** Small helper — POST JSON and surface a structured error on non-2xx. */
async function postJson<TIn, TOut>(
  url: string,
  body: TIn,
): Promise<TOut> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (err) {
    throw { kind: "network", message: (err as Error).message } as const;
  }
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    throw {
      kind: "http",
      status: res.status,
      message: `响应不是合法 JSON（HTTP ${res.status}）`,
    } as const;
  }
  if (!res.ok) {
    const reason =
      (parsed as { reason?: string } | null)?.reason ??
      (parsed as { error?: string } | null)?.error;
    throw {
      kind: "http",
      status: res.status,
      message:
        (parsed as { message?: string } | null)?.message ??
        `HTTP ${res.status}`,
      reason,
    } as const;
  }
  return parsed as TOut;
}

/**
 * POST /api/confirm. The API server is the only component allowed to call
 * lisImport + setStatus(pending_confirm → lis_written); the SPA never
 * holds LIS credentials.
 */
export async function postConfirm(
  req: ConfirmRequest,
  apiBase: string = defaultApiBase(),
): Promise<ConfirmResponse> {
  return postJson<ConfirmRequest, ConfirmResponse>(
    `${apiBase}/api/confirm`,
    req,
  );
}

/** POST /api/reject — manually reject a session, optionally with a reason. */
export async function postReject(
  req: RejectRequest,
  apiBase: string = defaultApiBase(),
): Promise<RejectResponse> {
  return postJson<RejectRequest, RejectResponse>(
    `${apiBase}/api/reject`,
    req,
  );
}

/** GET /api/sessions/:id — fetch current session + audit trail. Used by
 * the reviewer panel to refresh after a confirm/reject so the UI shows
 * the audit row that landed in SQLite. */
export interface SessionDetail {
  session: {
    session_id: number;
    status: "draft" | "pending_confirm" | "lis_written" | "rejected";
    operator: string | null;
    final_reason: string | null;
    payload_fnv: number;
    total_len: number;
    sample_id: string | null;
    device_sn: string | null;
    created_at: string;
    updated_at: string;
  };
  audit: Array<{
    event: string;
    operator: string | null;
    reason: string | null;
    occurred_at: string;
  }>;
}

export async function getSessionDetail(
  sessionId: number,
  apiBase: string = defaultApiBase(),
): Promise<SessionDetail> {
  const res = await fetch(`${apiBase}/api/sessions/${sessionId}`);
  if (!res.ok) {
    throw {
      kind: "http",
      status: res.status,
      message: `查询会话失败 (HTTP ${res.status})`,
    } as const;
  }
  return (await res.json()) as SessionDetail;
}

/** Allowed status filter values for /api/sessions — mirrors the 4-state
 * machine in src/store/state.ts so the SPA's filter dropdown can render
 * the same whitelist the API enforces. */
export type SessionStatusFilter =
  | "draft"
  | "pending_confirm"
  | "lis_written"
  | "rejected";

export const SESSION_STATUS_FILTERS: readonly SessionStatusFilter[] = [
  "draft",
  "pending_confirm",
  "lis_written",
  "rejected",
];

/** One row in the /api/sessions list. The SPA renders this verbatim (after
 * redacting sample_id) so the row shape must match the server's
 * SELECT list one-for-one. */
export interface SessionListItem {
  session_id: number;
  status: SessionStatusFilter;
  operator: string | null;
  sample_id: string | null;
  device_sn: string | null;
  total_len: number;
  payload_fnv: number;
  created_at: string;
  updated_at: string;
  final_reason: string | null;
}

export interface SessionListResponse {
  count: number;
  total: number;
  items: SessionListItem[];
  limit: number;
  offset: number;
}

/** Options accepted by listSessions — every field is optional, with the
 * server defaulting limit=50 / offset=0 / no status filter / no q. */
export interface ListSessionsOptions {
  status?: SessionStatusFilter | null;
  /** Fuzzy match on sample_id; case-insensitive LIKE. */
  q?: string | null;
  /** Page size; default 50, hard-capped at 500 by the server. */
  limit?: number | null;
  /** Zero-based page offset; default 0. */
  offset?: number | null;
  apiBase?: string;
}

export type ListSessionsError =
  | { kind: "network"; message: string }
  | { kind: "http"; status: number; message: string };

/** GET /api/sessions?status=&q=&limit=&offset= — used by the batch
 * reviewer view to list "待复核 / 已写 LIS / 退回" sessions with a fuzzy
 * search on sample_id. */
export async function listSessions(
  opts: ListSessionsOptions = {},
): Promise<SessionListResponse> {
  const apiBase = opts.apiBase ?? defaultApiBase();
  const params = new URLSearchParams();
  if (opts.status != null) {
    params.set("status", opts.status);
  }
  if (opts.q != null && opts.q !== "") {
    params.set("q", opts.q);
  }
  if (opts.limit != null) {
    params.set("limit", String(opts.limit));
  }
  if (opts.offset != null) {
    params.set("offset", String(opts.offset));
  }
  const qs = params.toString();
  const url = qs ? `${apiBase}/api/sessions?${qs}` : `${apiBase}/api/sessions`;
  let res: Response;
  try {
    res = await fetch(url);
  } catch (err) {
    throw { kind: "network", message: (err as Error).message } as const;
  }
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    throw {
      kind: "http",
      status: res.status,
      message: `响应不是合法 JSON（HTTP ${res.status}）`,
    } as const;
  }
  if (!res.ok) {
    const reason =
      (parsed as { reason?: string } | null)?.reason ??
      (parsed as { error?: string } | null)?.error;
    throw {
      kind: "http",
      status: res.status,
      message:
        (parsed as { message?: string } | null)?.message ??
        `HTTP ${res.status}`,
      reason,
    } as const;
  }
  return parsed as SessionListResponse;
}