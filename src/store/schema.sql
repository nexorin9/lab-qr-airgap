-- workstation-side SQLite schema for the lab-qr-airgap product.
--
-- Lives at SQLITE_PATH (default ./data/airgap.sqlite) and is owned by the
-- scanner/API process. This is NOT the LIS-side store — the LIS mock has
-- its own schema in src/lis/mock-server.ts. We keep them separate because
-- the workstation's responsibilities are different:
--
--   1. Track every scan that landed on the workstation, including rejects.
--   2. Hold the frame-range evidence for hash-mismatch rejections so an
--      auditor can later see exactly which seqs the peel produced.
--   3. Drive the 4-state lifecycle: draft → pending_confirm → lis_written
--      / rejected. State transitions are gated by src/store/state.ts and
--      are mirrored into the audit table for forensic replay.
--
-- The schema stays narrow: indexes are added in schema_v0.2.sql (Task 25).
-- This keeps Task 9 the "shape it now" milestone; performance work lives
-- later.

CREATE TABLE IF NOT EXISTS sessions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id   INTEGER NOT NULL UNIQUE,
  total_len    INTEGER NOT NULL,
  payload_fnv  INTEGER NOT NULL,
  status       TEXT    NOT NULL DEFAULT 'draft',
  created_at   TEXT    NOT NULL,
  updated_at   TEXT    NOT NULL,
  operator     TEXT,
  sample_id    TEXT,
  device_sn    TEXT,
  -- recorded by /api/confirm or /api/reject; null until then.
  final_reason TEXT
);

CREATE TABLE IF NOT EXISTS frames (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id        INTEGER NOT NULL,
  seq               INTEGER NOT NULL,
  k                 INTEGER NOT NULL,
  block_len         INTEGER NOT NULL,
  payload_fnv_raw   INTEGER NOT NULL,
  received_at       TEXT    NOT NULL,
  -- UNIQUE (session_id, seq) is enforced by an index added in schema_v0.2;
  -- here we just document the contract so callers know INSERT OR IGNORE is
  -- safe and re-scans don't multiply rows.
  UNIQUE (session_id, seq),
  FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS audit (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id    INTEGER NOT NULL,
  event         TEXT    NOT NULL,
  payload_json  TEXT    NOT NULL,
  occurred_at   TEXT    NOT NULL,
  operator      TEXT,
  reason        TEXT,
  FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
);

-- schema_version tracks applied migrations. v0.1 = this file. Future
-- versions append their own schema_*.sql and bump the row in
-- src/store/sqlite.ts → migrate().
CREATE TABLE IF NOT EXISTS schema_version (
  version     INTEGER PRIMARY KEY,
  applied_at  TEXT    NOT NULL
);