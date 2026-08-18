// Idempotency tests for the migrate subcommand and the underlying
// migrate() function.
//
// The single rule under test: applying a migration that has already
// been applied MUST NOT throw, MUST NOT duplicate rows, and MUST leave
// schema_version untouched. This guards the operational path:
//   1. Cold start: schema is fresh, migrate stamps v0.1 + v0.2.
//   2. Re-start: migrate sees both rows present, exits cleanly with
//      applied=false for each step.
//   3. Disaster recovery: a half-applied v0.2 (indexes created but no
//      schema_version row) — running migrate again stamps the row
//      without re-creating indexes (CREATE INDEX IF NOT EXISTS).

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";

import { migrate, openDatabase } from "../../src/store/sqlite.js";
import { runMigrate } from "../../src/store/migrate.js";
import { ExitCode } from "../../src/cli/errors.js";

describe("store/migrate idempotency", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lab-qr-mig-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("migrate() cold start applies both steps and stamps v0.1+v0.2", () => {
    const raw = new Database(join(dir, "cold.sqlite"));
    const result = migrate(raw);

    expect(result.currentVersion).toBe(2);
    expect(result.steps.map((s) => s.version)).toEqual([1, 2]);
    expect(result.steps.every((s) => s.applied === true)).toBe(true);

    const versions = (raw
      .prepare(`SELECT version FROM schema_version ORDER BY version`)
      .all() as { version: number }[]).map((r) => r.version);
    expect(versions).toEqual([1, 2]);
    raw.close();
  });

  it("migrate() called twice is idempotent — second pass leaves applied=false", () => {
    const path = join(dir, "idem.sqlite");
    const raw = new Database(path);

    const first = migrate(raw);
    expect(first.currentVersion).toBe(2);
    expect(first.steps.every((s) => s.applied)).toBe(true);

    // Second pass on the same handle. applied_at timestamps would differ
    // but the applied flag is the contract — version row count unchanged.
    const beforeRows = (raw
      .prepare(`SELECT COUNT(*) AS n FROM schema_version`)
      .get() as { n: number }).n;
    const second = migrate(raw);
    const afterRows = (raw
      .prepare(`SELECT COUNT(*) AS n FROM schema_version`)
      .get() as { n: number }).n;

    expect(second.currentVersion).toBe(2);
    expect(second.steps.every((s) => s.applied === false)).toBe(true);
    expect(afterRows).toBe(beforeRows);
    raw.close();
  });

  it("migrate() on an existing schema-only DB (v0.1 stamped, v0.2 not yet) is partial", () => {
    // Simulate the "half-applied" disaster scenario: openDatabase() applied
    // schema.sql and stamped v0.1, but a crash before v0.2 means indexes
    // are absent. Reproduce by applying schema.sql manually via raw SQL
    // (no v0.2 indexes), stamping only v0.1, then calling migrate().
    const path = join(dir, "half.sqlite");
    const raw = new Database(path);
    raw.pragma("journal_mode = WAL");
    raw.pragma("foreign_keys = ON");
    raw.exec(
      `CREATE TABLE IF NOT EXISTS sessions (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         session_id INTEGER NOT NULL UNIQUE,
         total_len INTEGER NOT NULL,
         payload_fnv INTEGER NOT NULL,
         status TEXT NOT NULL DEFAULT 'draft',
         created_at TEXT NOT NULL,
         updated_at TEXT NOT NULL,
         operator TEXT,
         sample_id TEXT,
         device_sn TEXT,
         final_reason TEXT
       );
       CREATE TABLE IF NOT EXISTS frames (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         session_id INTEGER NOT NULL,
         seq INTEGER NOT NULL,
         k INTEGER NOT NULL,
         block_len INTEGER NOT NULL,
         payload_fnv_raw INTEGER NOT NULL,
         received_at TEXT NOT NULL,
         UNIQUE (session_id, seq),
         FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
       );
       CREATE TABLE IF NOT EXISTS audit (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         session_id INTEGER NOT NULL,
         event TEXT NOT NULL,
         payload_json TEXT NOT NULL,
         occurred_at TEXT NOT NULL,
         operator TEXT,
         reason TEXT,
         FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
       );
       CREATE TABLE IF NOT EXISTS schema_version (
         version INTEGER PRIMARY KEY,
         applied_at TEXT NOT NULL
       );`,
    );
    raw
      .prepare(`INSERT INTO schema_version (version, applied_at) VALUES (?, ?)`)
      .run(1, "2026-01-01T00:00:00.000Z");

    // Sanity: no v0.2 indexes yet.
    const beforeIdx = (raw
      .prepare(
        `SELECT COUNT(*) AS n FROM sqlite_master
         WHERE type='index' AND name LIKE 'idx_%'`,
      )
      .get() as { n: number }).n;
    expect(beforeIdx).toBe(0);

    // migrate() applies schema.sql (no-op via IF NOT EXISTS) + schema_v0.2.sql
    // (adds five indexes as of Task 26 — was four before idx_audit_operator).
    // Result: v0.2 step reports applied=true, currentVersion=2.
    const result = migrate(raw);
    expect(result.steps[0]).toMatchObject({ version: 1, applied: false });
    expect(result.steps[1]).toMatchObject({ version: 2, applied: true });
    expect(result.currentVersion).toBe(2);

    // idx_sessions_status_created now exists.
    const idx = (raw
      .prepare(
        `SELECT name FROM sqlite_master WHERE type='index' AND name = 'idx_sessions_status_created'`,
      )
      .get() as { name: string } | undefined);
    expect(idx?.name).toBe("idx_sessions_status_created");

    const afterIdx = (raw
      .prepare(
        `SELECT COUNT(*) AS n FROM sqlite_master
         WHERE type='index' AND name LIKE 'idx_%'`,
      )
      .get() as { n: number }).n;
    expect(afterIdx).toBe(5);
    raw.close();
  });

  it("runMigrate() returns applied=false on the second invocation (idempotent)", () => {
    const path = join(dir, "cli-idem.sqlite");

    const first = runMigrate({ dbPath: path });
    expect(first.result.currentVersion).toBe(2);
    expect(first.result.steps.every((s) => s.applied)).toBe(true);
    first.raw.close();

    const second = runMigrate({ dbPath: path });
    expect(second.result.currentVersion).toBe(2);
    expect(second.result.steps.every((s) => s.applied === false)).toBe(true);
    second.raw.close();
  });

  it("runMigrate with --to v0.2 succeeds when v0.2 is applied", () => {
    const path = join(dir, "to-v2.sqlite");
    const { result, raw } = runMigrate({ dbPath: path, toVersion: 2 });
    expect(result.currentVersion).toBe(2);
    raw.close();
  });

  it("runMigrate with --to v99 throws CliExitError(SCHEMA) — unknown target", () => {
    const path = join(dir, "to-v99.sqlite");
    expect(() => runMigrate({ dbPath: path, toVersion: 99 })).toThrow(
      /unknown target version v99/,
    );
  });

  it("openDatabase() is itself idempotent — re-opening stamps nothing new", () => {
    const path = join(dir, "open-twice.sqlite");
    const a = openDatabase(path);
    a.insertSession({ session_id: 1, total_len: 1, payload_fnv: 1, sample_id: "X" });
    a.close();

    const b = openDatabase(path);
    const versions = (b.raw
      .prepare(`SELECT version FROM schema_version ORDER BY version`)
      .all() as { version: number }[]).map((r) => r.version);
    expect(versions).toEqual([1, 2]);
    const sessionCount = (b.raw
      .prepare(`SELECT COUNT(*) AS n FROM sessions`)
      .get() as { n: number }).n;
    expect(sessionCount).toBe(1); // pre-existing row survived
    b.close();
  });

  it("schema_version row count stays at exactly 2 after repeated migration", () => {
    const path = join(dir, "no-dup.sqlite");
    for (let i = 0; i < 4; i++) {
      const { raw } = runMigrate({ dbPath: path });
      const count = (raw
        .prepare(`SELECT COUNT(*) AS n FROM schema_version`)
        .get() as { n: number }).n;
      expect(count).toBe(2);
      raw.close();
    }
  });

  it("index count is stable across repeated migration", () => {
    const path = join(dir, "idx-stable.sqlite");
    const baselineRaw = new Database(path);
    baselineRaw.exec(openDatabase(path).raw.prepare(`SELECT 1`).get ? "" : ""); // touch
    baselineRaw.close();

    for (let i = 0; i < 3; i++) {
      const { raw } = runMigrate({ dbPath: path });
      const indexCount = (raw
        .prepare(
          `SELECT COUNT(*) AS n FROM sqlite_master
           WHERE type='index' AND name LIKE 'idx_%'`,
        )
        .get() as { n: number }).n;
      // 5 idx_* indexes as of Task 26 (was 4 before adding idx_audit_operator).
      expect(indexCount).toBe(5);
      raw.close();
    }
  });
});