// Tests that the v0.2 migration creates the four expected query-time
// indexes, and that SQLite actually picks them in the EXPLAIN QUERY PLAN
// output for the queries the workstation UI / audit panel will issue.
//
// What we assert (per Task 25 spec):
//   (1) All four indexes exist after openDatabase() or runMigrate().
//   (2) Inserting 100 sessions, the planner uses idx_sessions_status_created
//       for SELECT … WHERE status=? ORDER BY created_at DESC.
//   (3) audit(session_id, occurred_at) index exists and is usable.
//   (4) frames(session_id, seq) UNIQUE index exists (idempotency gate).
//   (5) schema_version row v0.2 is stamped after migrate().

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";

import {
  openDatabase,
  migrate,
  type StoreHandle,
  type SessionStatus,
} from "../../src/store/sqlite.js";

/**
 * Read SQLite's name-list of indexes on a given table. SQLite stores
 * indexes in `sqlite_master` with type='index'; the `name` column is
 * what `CREATE INDEX … name …` registered.
 */
function listIndexes(raw: Database.Database, table: string): string[] {
  const rows = raw
    .prepare(
      `SELECT name FROM sqlite_master
       WHERE type = 'index' AND tbl_name = ?
       ORDER BY name`,
    )
    .all(table) as { name: string }[];
  return rows.map((r) => r.name);
}

/** Run EXPLAIN QUERY PLAN and return the textual plan. */
function explain(raw: Database.Database, sql: string, ...params: unknown[]): string {
  const plan = raw.prepare(`EXPLAIN QUERY PLAN ${sql}`);
  const rows = plan.all(...params) as { detail: string }[];
  return rows.map((r) => r.detail).join("\n");
}

describe("store/schema_v0.2 indexes", () => {
  let dir: string;
  let store: StoreHandle;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lab-qr-idx-"));
    store = openDatabase(join(dir, "store.sqlite"));
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("openDatabase creates all four v0.2 indexes", () => {
    const sessionIdx = listIndexes(store.raw, "sessions");
    const frameIdx = listIndexes(store.raw, "frames");
    const auditIdx = listIndexes(store.raw, "audit");

    expect(sessionIdx).toContain("idx_sessions_status_created");
    expect(sessionIdx).toContain("idx_sessions_operator_created");
    expect(frameIdx).toContain("idx_frames_session_seq");
    expect(auditIdx).toContain("idx_audit_session_occurred");
  });

  it("schema_version has rows for v0.1 (1) and v0.2 (2)", () => {
    const versions = (store.raw
      .prepare(`SELECT version FROM schema_version ORDER BY version`)
      .all() as { version: number }[]).map((r) => r.version);
    expect(versions).toContain(1);
    expect(versions).toContain(2);
  });

  it("EXPLAIN QUERY PLAN uses idx_sessions_status_created for status filter", () => {
    // Plant 100 sessions across all four statuses (25 each).
    const statuses: SessionStatus[] = [
      "draft",
      "pending_confirm",
      "lis_written",
      "rejected",
    ];
    for (let i = 0; i < 100; i++) {
      store.insertSession({
        session_id: 1000 + i,
        total_len: 100 + i,
        payload_fnv: i,
        sample_id: `IDX-${i}`,
        status: statuses[i % 4],
      });
    }

    // Force SQLite to actually evaluate the planner: ANALYZE marks row
    // counts so the optimizer picks an index over a scan. Without this,
    // SQLite can elect a scan on tiny tables.
    store.raw.exec(`ANALYZE`);

    const plan = explain(
      store.raw,
      `SELECT session_id FROM sessions WHERE status = ? ORDER BY created_at DESC LIMIT 50`,
      "lis_written",
    );
    expect(plan.toLowerCase()).toContain("idx_sessions_status_created");
  });

  it("EXPLAIN QUERY PLAN uses idx_sessions_operator_created for operator filter", () => {
    for (let i = 0; i < 60; i++) {
      store.insertSession({
        session_id: 2000 + i,
        total_len: 50,
        payload_fnv: 0,
        operator: i % 2 === 0 ? "张技师" : "李复核",
      });
    }
    store.raw.exec(`ANALYZE`);

    const plan = explain(
      store.raw,
      `SELECT session_id FROM sessions WHERE operator = ? ORDER BY created_at DESC LIMIT 10`,
      "张技师",
    );
    expect(plan.toLowerCase()).toContain("idx_sessions_operator_created");
  });

  it("frames UNIQUE index is the same object as idx_frames_session_seq", () => {
    const idx = listIndexes(store.raw, "frames");
    // SQLite creates an implicit UNIQUE index for the table constraint;
    // our v0.2 migration creates a named one with the same column list.
    // Both should be present.
    expect(idx).toContain("idx_frames_session_seq");

    // Verify the columns by inspecting the index SQL.
    const sql = (store.raw
      .prepare(
        `SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?`,
      )
      .get("idx_frames_session_seq") as { sql: string }).sql;
    expect(sql).toMatch(/\(session_id,\s*seq\)/);
  });

  it("EXPLAIN QUERY PLAN uses idx_audit_session_occurred for session-scoped audit lookup", () => {
    store.insertSession({ session_id: 42, total_len: 1, payload_fnv: 1 });
    for (let i = 0; i < 30; i++) {
      store.appendAudit({
        session_id: 42,
        event: `transition:draft->pending_confirm:${i}`,
        payload_json: JSON.stringify({ i }),
        occurred_at: new Date(Date.now() + i).toISOString(),
        operator: null,
        reason: null,
      });
    }
    store.raw.exec(`ANALYZE`);

    const plan = explain(
      store.raw,
      `SELECT event, occurred_at FROM audit WHERE session_id = ? ORDER BY occurred_at DESC LIMIT 20`,
      42,
    );
    expect(plan.toLowerCase()).toContain("idx_audit_session_occurred");
  });

  it("migrate() exposed function reports v0.2 as applied on cold start", () => {
    // Re-open a fresh DB through the raw migrate() entrypoint.
    const path = join(dir, "fresh.sqlite");
    const raw = new Database(path);
    raw.pragma("journal_mode = WAL");
    raw.pragma("foreign_keys = ON");

    const result = migrate(raw);
    expect(result.currentVersion).toBe(2);
    expect(result.steps).toHaveLength(2);
    expect(result.steps[0]).toMatchObject({ version: 1, file: "schema.sql", applied: true });
    expect(result.steps[1]).toMatchObject({ version: 2, file: "schema_v0.2.sql", applied: true });

    // Idempotent: running again leaves currentVersion=2 with both rows
    // marked already present (applied=false).
    const result2 = migrate(raw);
    expect(result2.currentVersion).toBe(2);
    expect(result2.steps.every((s) => s.applied === false)).toBe(true);
    raw.close();
  });
});