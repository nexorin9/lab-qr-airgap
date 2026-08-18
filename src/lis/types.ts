// LIS wire types — TypeScript shapes that travel between this product and
// the LIS HTTP boundary. These mirror `spec.md` → `## LIS 接口规范` and
// must stay byte-compatible with the formal LIS REST contract.
//
// Why hand-written types instead of zod/io-ts: the LIS protocol surface
// is small and stable; a 60-line guard in `./client.ts` is cheaper than
// a runtime schema dep. Keep these types pure data so they can be reused
// in both the client (src/lis/client.ts) and the mock substitute
// (src/lis/mock-server.ts).

/** Half-open [from, to] inclusive frame seq range collected by the scanner. */
export type SeqRange = readonly [number, number];

/**
 * Standardized LIS import body sent by the workstation after a successful
 * peel + hash verification. The `operator` field is filled by the human
 * who pressed 「确认写 LIS」; it lands on the LIS audit trail.
 */
export interface LisImportBody {
  /** Local ISO-8601 timestamp when the workstation queued this write. */
  received_at: string;
  /** Session id stamped at encoder time (mirrors FrameHeader.sessionId). */
  session_id: number;
  /** Inclusive frame seq range [min, max] that was used for peeling. */
  seq_range: SeqRange;
  /** FNV-1a of the canonical payload bytes — duplicate of FrameHeader.payloadFnv. */
  payload_fnv: number;
  /** Human operator name; required so the LIS audit trail is attributable. */
  operator: string;
  /** Optional device serial — duplicated from the lab record for LIS routing. */
  device_sn?: string;
  /** Optional sample id — duplicated from the lab record for LIS routing. */
  sample_id?: string;
  /** Full canonical payload (base64) so LIS can re-verify without QR. */
  payload_b64: string;
}

/** Successful import response — `lis_sample_id` is what LIS assigned. */
export interface LisImportResponse {
  ok: true;
  /** LIS-side sample id assigned by the LIS; not the same as our sessionId. */
  lis_sample_id: string;
}

/** LIS session record exposed by the audit query API. */
export interface LisSession {
  /** Autoincrement primary key inside the LIS SQLite store. */
  id: number;
  /** Original session id stamped at encoder time (FrameHeader.sessionId). */
  session_id: number;
  total_len: number;
  payload_fnv: number;
  status: string;
  created_at: string;
  operator: string | null;
  device_sn: string | null;
  sample_id: string | null;
}

/** Audit row surfaced by GET /audit — one event in a session's lifecycle. */
export interface LisAuditEntry {
  session_id: number;
  event: string;
  payload_json: string;
  occurred_at: string;
  operator: string | null;
  reason: string | null;
}

/** Frame row surfaced under GET /sessions/:id — for frame-range evidence. */
export interface LisFrameEntry {
  session_id: number;
  seq: number;
  k: number;
  block_len: number;
  payload_fnv_raw: number;
  received_at: string;
}

/** Standardized non-2xx / network failure thrown by client.lisImport. */
export interface LisClientError {
  /** Coarse category — finer classification lives in audit_classifier. */
  category: "network_error" | "timeout" | "http_4xx" | "http_5xx" | "parse_error";
  /** HTTP status code if the request actually went out, null otherwise. */
  httpStatus: number | null;
  /** Last attempt index (0-based) that failed; -1 if no attempt happened. */
  attempts: number;
  /** Raw error message — keep redacted of operator / patient data. */
  message: string;
}

/** Audit query response — paginated by the mock LIS. */
export interface LisAuditQueryResponse {
  count: number;
  items: LisAuditEntry[];
}

/** Session detail response — sessions row + its frames. */
export interface LisSessionDetailResponse {
  session: LisSession;
  frames: LisFrameEntry[];
}