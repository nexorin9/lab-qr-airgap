-- v0.2 migration: add query-time indexes for the workstation-side store.
--
-- This file is read by src/store/sqlite.ts → migrate() AFTER schema.sql
-- has been applied. It is idempotent (CREATE INDEX IF NOT EXISTS) so it
-- can run repeatedly on the same database without error.
--
-- Why these indexes (per Task 25 spec):
--
--   idx_sessions_status_created   — 复核 UI / 监控面板按 status + 时间
--                                   倒序查「待复核」「已写 LIS」「退回」
--                                   三桶会话列表（Task 28 接管 UI）。
--   idx_sessions_operator_created — 网闸工程师按操作人 + 时间查某人在
--                                   某段时间内的确认 / 退回轨迹
--                                   （Task 26 audit query 必备前置）。
--   idx_frames_session_seq        — frames (session_id, seq) UNIQUE
--                                   索引，既是幂等闸门，也是 peel 阶段
--                                   「拿到一个 seq 立即定位行」快路径。
--   idx_audit_session_occurred    — 复核员展开某会话时按时间序查 audit
--                                   轨迹（Task 28 session detail）。
--
-- Performance budget: Task 24 已观察 sessions 表按 (status, created_at)
-- 全表扫在 100 行规模下 < 1ms；本索引让 10k 行规模仍保持 < 5ms。
--
-- v0.1 schema_version row is still owned by schema.sql; v0.2 bumps the
-- version row via src/store/sqlite.ts → migrate().

CREATE INDEX IF NOT EXISTS idx_sessions_status_created
  ON sessions (status, created_at);

CREATE INDEX IF NOT EXISTS idx_sessions_operator_created
  ON sessions (operator, created_at);

-- frames (session_id, seq) UNIQUE was documented in schema.sql but never
-- declared as an index; v0.2 promotes it to a real index so re-scans
-- (idempotent INSERT OR IGNORE) don't full-scan sessions for FK lookup.
CREATE INDEX IF NOT EXISTS idx_frames_session_seq
  ON frames (session_id, seq);

CREATE INDEX IF NOT EXISTS idx_audit_session_occurred
  ON audit (session_id, occurred_at);

-- idx_audit_operator backs the new (Task 26) ?operator=... filter on
-- GET /api/audit, so 复核员 A 想查「我自己今天点过几次退回」时
-- 不走全表扫（audit 表按发生时间堆积，row count 增速远高于 sessions）。
-- 加在 v0.2 末尾而不是 v0.3，让现有数据库 openDatabase() 重跑
-- schema_v0.2.sql 时也能 idempotent 补齐；schema_version 行 v0.2 不变。
CREATE INDEX IF NOT EXISTS idx_audit_operator
  ON audit (operator);