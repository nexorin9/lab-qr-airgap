// SQLite store for the workstation-side audit / state machine.
//
// Scope: open a better-sqlite3 database at SQLITE_PATH, apply schema.sql,
// and expose a small typed surface (insertSession / recordFrame /
// setStatus / appendAudit) that downstream code can compose without
// reaching for raw SQL strings. State-transition *validity* lives in
// src/store/state.ts; this module only persists what's already been
// decided.
//
// Idempotency: the same (session_id, seq) on `recordFrame` is a no-op
// because frames has UNIQUE (session_id, seq). Repeated scans of the
// same session therefore accumulate seq coverage, not duplicate rows.
//
// Why a dedicated module instead of a class: better-sqlite3 is
// synchronous, and we want callers to stay synchronous too — the API
// layer already wraps these calls in async handlers.

import Database from "better-sqlite3";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Logical session lifecycle (mirrors src/store/state.ts). */
export type SessionStatus = "draft" | "pending_confirm" | "lis_written" | "rejected";

/** Narrow row shape used by `getSession` — keep it serializable. */
export interface SessionRow {
  session_id: number;
  total_len: number;
  payload_fnv: number;
  status: SessionStatus;
  created_at: string;
  updated_at: string;
  operator: string | null;
  sample_id: string | null;
  device_sn: string | null;
  final_reason: string | null;
}

/** Frame row that landed on the workstation during peel. */
export interface FrameRow {
  session_id: number;
  seq: number;
  k: number;
  block_len: number;
  payload_fnv_raw: number;
  received_at: string;
}

/** Audit row written on every state-changing event. */
export interface AuditRow {
  session_id: number;
  event: string;
  payload_json: string;
  occurred_at: string;
  operator: string | null;
  reason: string | null;
}

/**
 * Input shape for `appendAudit`. Distinct from the storage row because
 * `occurred_at` is auto-stamped when omitted, and `payload` accepts an
 * arbitrary object that gets JSON.stringified before persisting. Both
 * fields stay non-null at the storage layer (schema.sql requires
 * payload_json / occurred_at NOT NULL).
 */
export interface AuditEvent {
  session_id: number;
  event: string;
  payload: string | Record<string, unknown>;
  /** Defaults to `new Date().toISOString()` if omitted. */
  occurred_at?: string;
  operator?: string | null;
  reason?: string | null;
}

/**
 * Function signature for `appendAudit` (overloaded):
 *
 *   appendAudit(row: AuditRow)
 *     — original Task 9 form; `payload_json` is required and is a string,
 *       `occurred_at` is required.
 *
 *   appendAudit(sessionId, event, payload, operator?, reason?)
 *     — Task 26 form: positional args, payload may be string OR an object
 *       (object is JSON.stringified before insert), and `occurred_at` is
 *       auto-stamped with `new Date().toISOString()`.
 *
 * Both signatures write the same row shape and use the same prepared
 * statement, so they can be mixed freely in a single process.
 */
export type AppendAuditFn = {
  (row: AuditRow): void;
  (
    session_id: number,
    event: string,
    payload: string | Record<string, unknown>,
    operator?: string | null,
    reason?: string | null,
  ): void;
};

/** Open handle returned by `openDatabase`. */
export interface StoreHandle {
  /** Underlying better-sqlite3 instance; callers should rarely need this directly. */
  raw: Database.Database;
  /** Absolute filesystem path to the SQLite file. */
  dbPath: string;
  /** Insert or upsert a session row keyed by session_id. */
  insertSession: (row: Omit<SessionRow, "created_at" | "updated_at" | "operator" | "sample_id" | "device_sn" | "final_reason"> & Partial<Pick<SessionRow, "status" | "operator" | "sample_id" | "device_sn" | "final_reason">>) => SessionRow;
  /** Append a frame row, returning true if it was newly inserted, false if it already existed. */
  recordFrame: (row: FrameRow) => boolean;
  /** Overwrite the status column for a session (state.ts validates the transition first). */
  setStatus: (sessionId: number, status: SessionStatus, finalReason?: string | null) => void;
  /** Append an audit row. Accepts the legacy AuditRow or the positional Task 26 form. */
  appendAudit: AppendAuditFn;
  /** Read the current session row (null if unknown). */
  getSession: (sessionId: number) => SessionRow | null;
  /** Count of frames recorded for a session (idempotency sanity check). */
  countFrames: (sessionId: number) => number;
  /** Close the underlying connection. Idempotent. */
  close: () => void;
}

/** Result of a single migration step. */
export interface MigrationStep {
  /** Numeric version row stamped into schema_version (e.g. 1 for v0.1). */
  version: number;
  /** Migration filename relative to src/store/. */
  file: string;
  /** True when the schema_version row was newly inserted. */
  applied: boolean;
}

/** Result of `migrate()` — surfaces what was applied so tests can assert. */
export interface MigrationResult {
  /** Steps applied (or skipped) in order. */
  steps: MigrationStep[];
  /** Final schema_version row present in the database. */
  currentVersion: number;
}

/**
 * Apply all schema migrations from the lowest version upward, idempotently.
 *
 * Order: schema.sql (v0.1) → schema_v0.2.sql (v0.2). Each file is read off
 * disk relative to this module and executed with `raw.exec()`. The
 * `schema_version` row is stamped at the end of every step iff absent.
 *
 * Safe to call multiple times: `CREATE TABLE IF NOT EXISTS` and
 * `CREATE INDEX IF NOT EXISTS` are no-ops on already-applied schemas.
 *
 * Exposed for the `lab-qr-airgap migrate` subcommand (src/store/migrate.ts)
 * and for the test suite (`test_sqlite_indexes`, `test_migrate_idempotent`).
 */
export function migrate(raw: Database.Database, opts: { now?: () => Date } = {}): MigrationResult {
  const migrations: { version: number; file: string }[] = [
    { version: 1, file: "schema.sql" },
    { version: 2, file: "schema_v0.2.sql" },
  ];
  const nowIso = (opts.now ?? (() => new Date()))().toISOString();
  const steps: MigrationStep[] = [];

  // schema_version table itself comes from schema.sql; nothing to bootstrap
  // before the first exec. Belt-and-suspenders: create it if schema.sql
  // hasn't been applied yet (e.g. caller opened a fresh DB without
  // openDatabase()).
  raw.exec(
    `CREATE TABLE IF NOT EXISTS schema_version (
       version    INTEGER PRIMARY KEY,
       applied_at TEXT    NOT NULL
     )`,
  );

  const presentStmt = raw.prepare(`SELECT 1 FROM schema_version WHERE version = ?`);
  const insertStmt = raw.prepare(
    `INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (?, ?)`,
  );
  const maxStmt = raw.prepare(`SELECT COALESCE(MAX(version), 0) AS v FROM schema_version`);

  for (const m of migrations) {
    const path = join(__dirname, m.file);
    const sql = readFileSync(path, "utf8");
    raw.exec(sql);
    const wasPresent = presentStmt.get(m.version) !== undefined;
    insertStmt.run(m.version, nowIso);
    steps.push({ version: m.version, file: m.file, applied: !wasPresent });
  }

  const currentVersion = (maxStmt.get() as { v: number }).v;
  return { steps, currentVersion };
}

/**
 * Open a store handle backed by a fresh (or existing) SQLite file at
 * `dbPath`. The parent directory is created on demand. `schema.sql` is
 * applied with `CREATE TABLE IF NOT EXISTS`, so opening twice is safe.
 */
export function openDatabase(dbPath: string): StoreHandle {
  mkdirSync(dirname(dbPath), { recursive: true });
  const raw = new Database(dbPath);
  raw.pragma("journal_mode = WAL");
  raw.pragma("foreign_keys = ON");

  const schemaPath = join(__dirname, "schema.sql");
  const schemaSql = readFileSync(schemaPath, "utf8");
  raw.exec(schemaSql);

  // Apply v0.2 (and any future versions) on top — adds query-time indexes
  // for sessions.status, sessions.operator, frames.(session_id, seq), and
  // audit.(session_id, occurred_at). Idempotent: safe to open repeatedly.
  raw.exec(readFileSync(join(__dirname, "schema_v0.2.sql"), "utf8"));

  // Stamp schema_version v0.1 if absent (idempotent). v0.2 is stamped below.
  raw
    .prepare(
      `INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (?, ?)`,
    )
    .run(1, new Date().toISOString());

  // Stamp v0.2 if absent — openDatabase keeps the migration idempotent so
  // cold-starts don't need a separate `migrate` invocation.
  raw
    .prepare(
      `INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (?, ?)`,
    )
    .run(2, new Date().toISOString());

  const insertSessionStmt = raw.prepare(
    `INSERT INTO sessions (session_id, total_len, payload_fnv, status, created_at, updated_at, operator, sample_id, device_sn, final_reason)
     VALUES (@session_id, @total_len, @payload_fnv, @status, @created_at, @updated_at, @operator, @sample_id, @device_sn, @final_reason)
     ON CONFLICT(session_id) DO UPDATE SET
       total_len    = excluded.total_len,
       payload_fnv  = excluded.payload_fnv,
       updated_at   = excluded.updated_at,
       operator     = COALESCE(excluded.operator, sessions.operator),
       sample_id    = COALESCE(excluded.sample_id, sessions.sample_id),
       device_sn    = COALESCE(excluded.device_sn, sessions.device_sn)
     RETURNING session_id, total_len, payload_fnv, status, created_at, updated_at,
               operator, sample_id, device_sn, final_reason`,
  );

  const insertFrameStmt = raw.prepare(
    `INSERT OR IGNORE INTO frames (session_id, seq, k, block_len, payload_fnv_raw, received_at)
     VALUES (@session_id, @seq, @k, @block_len, @payload_fnv_raw, @received_at)`,
  );

  const updateStatusStmt = raw.prepare(
    `UPDATE sessions SET status = ?, updated_at = ?, final_reason = COALESCE(?, final_reason)
     WHERE session_id = ?`,
  );

  const insertAuditStmt = raw.prepare(
    `INSERT INTO audit (session_id, event, payload_json, occurred_at, operator, reason)
     VALUES (@session_id, @event, @payload_json, @occurred_at, @operator, @reason)`,
  );

  const selectSessionStmt = raw.prepare(
    `SELECT session_id, total_len, payload_fnv, status, created_at, updated_at,
            operator, sample_id, device_sn, final_reason
     FROM sessions WHERE session_id = ?`,
  );

  const countFramesStmt = raw.prepare(
    `SELECT COUNT(*) AS n FROM frames WHERE session_id = ?`,
  );

  function insertSession(
    row: Omit<SessionRow, "created_at" | "updated_at" | "operator" | "sample_id" | "device_sn" | "final_reason"> &
      Partial<Pick<SessionRow, "status" | "operator" | "sample_id" | "device_sn" | "final_reason">>,
  ): SessionRow {
    const now = new Date().toISOString();
    const params = {
      session_id: row.session_id,
      total_len: row.total_len,
      payload_fnv: row.payload_fnv,
      status: row.status ?? "draft",
      created_at: now,
      updated_at: now,
      operator: row.operator ?? null,
      sample_id: row.sample_id ?? null,
      device_sn: row.device_sn ?? null,
      final_reason: row.final_reason ?? null,
    };
    return insertSessionStmt.get(params) as SessionRow;
  }

  function recordFrame(row: FrameRow): boolean {
    const info = insertFrameStmt.run({
      session_id: row.session_id,
      seq: row.seq,
      k: row.k,
      block_len: row.block_len,
      payload_fnv_raw: row.payload_fnv_raw,
      received_at: row.received_at,
    });
    return info.changes > 0;
  }

  function setStatus(
    sessionId: number,
    status: SessionStatus,
    finalReason: string | null = null,
  ): void {
    const info = updateStatusStmt.run(
      status,
      new Date().toISOString(),
      finalReason,
      sessionId,
    );
    if (info.changes === 0) {
      throw new Error(`setStatus: unknown session_id=${sessionId}`);
    }
  }

  function appendAudit(row: AuditRow): void;
  function appendAudit(
    session_id: number,
    event: string,
    payload: string | Record<string, unknown>,
    operator?: string | null,
    reason?: string | null,
  ): void;
  function appendAudit(
    rowOrSessionId: AuditRow | number,
    event?: string,
    payload?: string | Record<string, unknown>,
    operator?: string | null,
    reason?: string | null,
  ): void {
    let session_id: number;
    let eventName: string;
    let payload_json: string;
    let occurred_at: string;
    let operatorVal: string | null;
    let reasonVal: string | null;

    if (typeof rowOrSessionId === "number") {
      // Positional form (Task 26):
      session_id = rowOrSessionId;
      eventName = event as string;
      payload_json =
        typeof payload === "string" ? payload : JSON.stringify(payload ?? {});
      occurred_at = new Date().toISOString();
      operatorVal = operator ?? null;
      reasonVal = reason ?? null;
    } else {
      // Legacy row form (Task 9):
      session_id = rowOrSessionId.session_id;
      eventName = rowOrSessionId.event;
      payload_json = rowOrSessionId.payload_json;
      occurred_at = rowOrSessionId.occurred_at;
      operatorVal = rowOrSessionId.operator;
      reasonVal = rowOrSessionId.reason;
    }

    insertAuditStmt.run({
      session_id,
      event: eventName,
      payload_json,
      occurred_at,
      operator: operatorVal,
      reason: reasonVal,
    });
  }

  function getSession(sessionId: number): SessionRow | null {
    const row = selectSessionStmt.get(sessionId) as SessionRow | undefined;
    return row ?? null;
  }

  function countFrames(sessionId: number): number {
    const row = countFramesStmt.get(sessionId) as { n: number };
    return row.n;
  }

  let closed = false;
  function close(): void {
    if (closed) return;
    closed = true;
    raw.close();
  }

  return {
    raw,
    dbPath,
    insertSession,
    recordFrame,
    setStatus,
    appendAudit,
    getSession,
    countFrames,
    close,
  };
}