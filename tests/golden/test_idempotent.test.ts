// Idempotency tests for the workstation-side SQLite store.
//
// The single rule under test: re-scanning the same session (or the same
// frame within a session) MUST NOT duplicate rows. The product relies on
// this so that an operator who walks back to the instrument and re-runs
// the encode stream doesn't blow up the audit trail or duplicate LIS
// writes.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { openDatabase, type StoreHandle } from "../../src/store/sqlite.js";

describe("store/idempotent insert", () => {
  let dir: string;
  let store: StoreHandle;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lab-qr-idem-"));
    store = openDatabase(join(dir, "store.sqlite"));
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("recordFrame with same (session_id, seq) twice is a no-op on the second call", () => {
    store.insertSession({
      session_id: 7,
      total_len: 386,
      payload_fnv: 0xfeedface,
      sample_id: "LAB7",
    });
    const now = new Date().toISOString();
    const frame = {
      session_id: 7,
      seq: 3,
      k: 4,
      block_len: 96,
      payload_fnv_raw: 0xfeedface,
      received_at: now,
    };

    const firstInsert = store.recordFrame(frame);
    const secondInsert = store.recordFrame({ ...frame, received_at: new Date().toISOString() });

    expect(firstInsert).toBe(true);
    expect(secondInsert).toBe(false);
    expect(store.countFrames(7)).toBe(1);

    // Original row is the one that survived; updated_at on the second
    // insert must NOT have overwritten the first received_at.
    const row = store.raw
      .prepare(
        `SELECT received_at, payload_fnv_raw FROM frames WHERE session_id = ? AND seq = ?`,
      )
      .get(7, 3) as { received_at: string; payload_fnv_raw: number };
    expect(row.received_at).toBe(now);
    expect(row.payload_fnv_raw).toBe(0xfeedface);
  });

  it("recordFrame across different seqs of the same session is additive", () => {
    store.insertSession({
      session_id: 8,
      total_len: 1024,
      payload_fnv: 0x1234,
      sample_id: "LAB8",
    });
    for (let seq = 0; seq < 10; seq++) {
      const inserted = store.recordFrame({
        session_id: 8,
        seq,
        k: 8,
        block_len: 128,
        payload_fnv_raw: 0x1234,
        received_at: new Date().toISOString(),
      });
      expect(inserted).toBe(true);
    }
    expect(store.countFrames(8)).toBe(10);

    // Re-scan: same seqs come back; zero new rows.
    for (let seq = 0; seq < 10; seq++) {
      const inserted = store.recordFrame({
        session_id: 8,
        seq,
        k: 8,
        block_len: 128,
        payload_fnv_raw: 0x1234,
        received_at: new Date().toISOString(),
      });
      expect(inserted).toBe(false);
    }
    expect(store.countFrames(8)).toBe(10);
  });

  it("insertSession on the same session_id does not duplicate the session row", () => {
    store.insertSession({
      session_id: 99,
      total_len: 100,
      payload_fnv: 0xaa,
      sample_id: "LAB-A",
      operator: "张技师",
    });
    store.insertSession({
      session_id: 99,
      total_len: 100,
      payload_fnv: 0xaa,
      sample_id: "LAB-A",
      operator: "李复核",
    });

    const sessionCount = (store.raw
      .prepare(`SELECT COUNT(*) AS n FROM sessions WHERE session_id = ?`)
      .get(99) as { n: number }).n;
    expect(sessionCount).toBe(1);

    // Operator field should be overwritten by the upsert.
    const session = store.getSession(99);
    expect(session?.operator).toBe("李复核");
  });

  it("frame uniqueness spans multiple sessions without collision", () => {
    store.insertSession({ session_id: 1, total_len: 100, payload_fnv: 0x1 });
    store.insertSession({ session_id: 2, total_len: 100, payload_fnv: 0x2 });

    store.recordFrame({ session_id: 1, seq: 0, k: 1, block_len: 100, payload_fnv_raw: 0x1, received_at: "t1" });
    store.recordFrame({ session_id: 2, seq: 0, k: 1, block_len: 100, payload_fnv_raw: 0x2, received_at: "t2" });

    expect(store.countFrames(1)).toBe(1);
    expect(store.countFrames(2)).toBe(1);
  });

  it("setStatus on an unknown session_id throws without corrupting audit table", () => {
    const before = (store.raw
      .prepare(`SELECT COUNT(*) AS n FROM audit`)
      .get() as { n: number }).n;

    expect(() => store.setStatus(424242, "pending_confirm")).toThrow(/unknown session_id/);

    const after = (store.raw
      .prepare(`SELECT COUNT(*) AS n FROM audit`)
      .get() as { n: number }).n;
    expect(after).toBe(before);
  });

  it("appendAudit is append-only (no upsert, no dedup)", () => {
    store.insertSession({ session_id: 5, total_len: 1, payload_fnv: 1 });
    for (let i = 0; i < 3; i++) {
      store.appendAudit({
        session_id: 5,
        event: "transition:draft->pending_confirm",
        payload_json: JSON.stringify({ i }),
        occurred_at: new Date().toISOString(),
        operator: null,
        reason: null,
      });
    }
    const count = (store.raw
      .prepare(`SELECT COUNT(*) AS n FROM audit WHERE session_id = ?`)
      .get(5) as { n: number }).n;
    expect(count).toBe(3);
  });
});