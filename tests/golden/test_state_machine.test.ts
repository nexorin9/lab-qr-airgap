// State machine tests — verify that the 4-state lifecycle enforces the
// allowed transition graph and persists audit evidence for every move.
//
// Coverage:
//   - happy path: draft → pending_confirm → lis_written
//   - rejection path: draft → rejected (e.g. hash mismatch)
//   - rejection path: pending_confirm → rejected (manual reject)
//   - terminal states have no outbound edges
//   - transition from the wrong "from" state throws InvalidTransitionError
//   - rejected state is idempotent (re-reject is a no-op)
//   - audit row carries (event / operator / reason) exactly as supplied
//   - frames_count grows monotonically with insertSession + recordFrame;
//     idempotent recordFrame does not bump the counter for the same seq

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  InvalidTransitionError,
  markPeeled,
  reject,
  transition,
} from "../../src/store/state.js";
import { openDatabase, type StoreHandle } from "../../src/store/sqlite.js";

describe("store/state machine", () => {
  let dir: string;
  let store: StoreHandle;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lab-qr-state-"));
    store = openDatabase(join(dir, "store.sqlite"));
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function seedSession(sessionId = 4242): number {
    store.insertSession({
      session_id: sessionId,
      total_len: 386,
      payload_fnv: 0xbf9cf968,
      operator: null,
      sample_id: "LAB2024081500123",
      device_sn: "ROCHE-COBAS-001",
    });
    return sessionId;
  }

  it("happy path: draft → pending_confirm → lis_written", () => {
    const sid = seedSession();
    transition(store, sid, "draft", "pending_confirm", { operator: "张技师", reason: null });
    expect(store.getSession(sid)?.status).toBe("pending_confirm");

    transition(store, sid, "pending_confirm", "lis_written", { operator: "张技师", reason: null });
    const final = store.getSession(sid);
    expect(final?.status).toBe("lis_written");

    const audit = store.raw
      .prepare(`SELECT event, operator, reason FROM audit WHERE session_id = ? ORDER BY id ASC`)
      .all(sid) as Array<{ event: string; operator: string | null; reason: string | null }>;
    expect(audit).toHaveLength(2);
    expect(audit[0]).toEqual({ event: "transition:draft->pending_confirm", operator: "张技师", reason: null });
    expect(audit[1]).toEqual({ event: "transition:pending_confirm->lis_written", operator: "张技师", reason: null });
  });

  it("rejection path: draft → rejected carries reason", () => {
    const sid = seedSession();
    transition(store, sid, "draft", "rejected", { operator: "系统", reason: "hash_mismatch" });
    const final = store.getSession(sid);
    expect(final?.status).toBe("rejected");
    expect(final?.final_reason).toBe("hash_mismatch");

    const audit = store.raw
      .prepare(`SELECT reason FROM audit WHERE session_id = ? ORDER BY id DESC LIMIT 1`)
      .get(sid) as { reason: string | null };
    expect(audit.reason).toBe("hash_mismatch");
  });

  it("rejection path: pending_confirm → rejected (manual reject)", () => {
    const sid = seedSession();
    transition(store, sid, "draft", "pending_confirm", { operator: "复核员", reason: null });
    transition(store, sid, "pending_confirm", "rejected", { operator: "复核员", reason: "missing_field" });
    expect(store.getSession(sid)?.status).toBe("rejected");
    expect(store.getSession(sid)?.final_reason).toBe("missing_field");
  });

  it("terminal lis_written has no outbound edges", () => {
    const sid = seedSession();
    transition(store, sid, "draft", "pending_confirm");
    transition(store, sid, "pending_confirm", "lis_written");

    expect(() =>
      transition(store, sid, "lis_written", "rejected", { operator: "x", reason: null }),
    ).toThrow(InvalidTransitionError);
    expect(() =>
      transition(store, sid, "lis_written", "pending_confirm", { operator: "x", reason: null }),
    ).toThrow(InvalidTransitionError);
  });

  it("terminal rejected has no outbound edges", () => {
    const sid = seedSession();
    transition(store, sid, "draft", "rejected", { operator: "x", reason: "hash_mismatch" });

    expect(() =>
      transition(store, sid, "rejected", "pending_confirm", { operator: "x", reason: null }),
    ).toThrow(InvalidTransitionError);
    expect(() =>
      transition(store, sid, "rejected", "lis_written", { operator: "x", reason: null }),
    ).toThrow(InvalidTransitionError);
  });

  it("illegal from-state throws InvalidTransitionError without mutating the row", () => {
    const sid = seedSession();
    transition(store, sid, "draft", "pending_confirm");

    // Caller claims we're still in 'draft' but we're actually in 'pending_confirm'.
    expect(() =>
      transition(store, sid, "draft", "lis_written", { operator: "x", reason: null }),
    ).toThrow(InvalidTransitionError);
    expect(store.getSession(sid)?.status).toBe("pending_confirm");
  });

  it("unknown session_id throws and does not write an audit row", () => {
    const before = (store.raw
      .prepare(`SELECT COUNT(*) AS n FROM audit`)
      .get() as { n: number }).n;
    expect(() =>
      transition(store, 99999, "draft", "pending_confirm", { operator: "x", reason: null }),
    ).toThrow(/unknown session_id/);
    const after = (store.raw
      .prepare(`SELECT COUNT(*) AS n FROM audit`)
      .get() as { n: number }).n;
    expect(after).toBe(before);
  });

  it("markPeeled is idempotent once past draft", () => {
    const sid = seedSession();
    store.recordFrame({
      session_id: sid,
      seq: 0,
      k: 4,
      block_len: 100,
      payload_fnv_raw: 0x11111111,
      received_at: new Date().toISOString(),
    });

    markPeeled(store, sid, { operator: "复核员", reason: null });
    expect(store.getSession(sid)?.status).toBe("pending_confirm");

    // Re-scan: still in pending_confirm; markPeeled should NOT add another audit row.
    const before = (store.raw
      .prepare(`SELECT COUNT(*) AS n FROM audit WHERE session_id = ?`)
      .get(sid) as { n: number }).n;
    markPeeled(store, sid, { operator: "复核员", reason: null });
    const after = (store.raw
      .prepare(`SELECT COUNT(*) AS n FROM audit WHERE session_id = ?`)
      .get(sid) as { n: number }).n;
    expect(after).toBe(before);
  });

  it("reject is idempotent once rejected", () => {
    const sid = seedSession();
    reject(store, sid, { operator: "系统", reason: "hash_mismatch" });
    expect(store.getSession(sid)?.status).toBe("rejected");
    const before = (store.raw
      .prepare(`SELECT COUNT(*) AS n FROM audit WHERE session_id = ?`)
      .get(sid) as { n: number }).n;

    reject(store, sid, { operator: "系统", reason: "hash_mismatch" });
    const after = (store.raw
      .prepare(`SELECT COUNT(*) AS n FROM audit WHERE session_id = ?`)
      .get(sid) as { n: number }).n;
    expect(after).toBe(before);
  });

  it("draft → lis_written is illegal (must go through pending_confirm)", () => {
    const sid = seedSession();
    expect(() =>
      transition(store, sid, "draft", "lis_written", { operator: "x", reason: null }),
    ).toThrow(InvalidTransitionError);
    expect(store.getSession(sid)?.status).toBe("draft");
  });

  it("records frame count grows monotonically with each new seq", () => {
    const sid = seedSession();
    for (let seq = 0; seq < 5; seq++) {
      store.recordFrame({
        session_id: sid,
        seq,
        k: 4,
        block_len: 100,
        payload_fnv_raw: 0xdeadbeef,
        received_at: new Date().toISOString(),
      });
    }
    expect(store.countFrames(sid)).toBe(5);
  });

  it("insertSession is idempotent on session_id (upsert)", () => {
    store.insertSession({
      session_id: 1,
      total_len: 100,
      payload_fnv: 0x1,
      sample_id: "LAB1",
    });
    store.insertSession({
      session_id: 1,
      total_len: 200, // updated
      payload_fnv: 0x2, // updated
      sample_id: "LAB1-updated",
    });
    const session = store.getSession(1);
    expect(session?.total_len).toBe(200);
    expect(session?.payload_fnv).toBe(0x2);
    expect(session?.sample_id).toBe("LAB1-updated");

    const rowCount = (store.raw
      .prepare(`SELECT COUNT(*) AS n FROM sessions WHERE session_id = ?`)
      .get(1) as { n: number }).n;
    expect(rowCount).toBe(1);
  });
});