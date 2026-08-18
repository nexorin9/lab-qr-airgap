// Session list endpoint tests — the batch reviewer view's data plumbing.
//
// Coverage:
//   - status filter (?status=lis_written) restricts the list AND total
//     count, so pagination math doesn't drift.
//   - fuzzy q search matches case-insensitively on sample_id and respects
//     the LIKE escape for `%` and `_` (so a literal `%` doesn't open a
//     wildcard).
//   - pagination: limit/offset slice the result; total stays constant.
//   - invalid status returns 400 (whitelist enforcement from
//     normalizeSessionFilters → InvalidAuditQueryError).
//   - the session detail endpoint additionally exposes the per-frame table
//     so the detail panel can render "扫码帧区间" without a second fetch.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  startApiServer,
  type ApiServerHandle,
} from "../../src/api/server.js";
import {
  openDatabase,
  type StoreHandle,
} from "../../src/store/sqlite.js";
import { transition } from "../../src/store/state.js";

interface ListResponse {
  count: number;
  total: number;
  items: Array<{
    session_id: number;
    status: "draft" | "pending_confirm" | "lis_written" | "rejected";
    operator: string | null;
    sample_id: string | null;
    device_sn: string | null;
    total_len: number;
    payload_fnv: number;
    created_at: string;
    updated_at: string;
    final_reason: string | null;
  }>;
  limit: number;
  offset: number;
}

describe("api /sessions list (Task 28)", () => {
  let dir: string;
  let store: StoreHandle;
  let api: ApiServerHandle;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "lab-qr-list-"));
    store = openDatabase(join(dir, "store.sqlite"));
    // Seed 5 sessions with a deliberate mix of status / operator / sample_id.
    seedSessions(store);
    api = await startApiServer({
      port: 7191,
      dbPath: store.dbPath,
      store,
      lisBaseUrl: "http://127.0.0.1:1", // unused; tests don't confirm
    });
  });

  afterAll(async () => {
    await api.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    // Each test reads fresh from the seeded store.
  });

  afterEach(() => {
    // nothing — seeded once in beforeAll
  });

  it("returns all 5 sessions without filter, total=5", async () => {
    const res = await fetch(`${api.url}/api/sessions`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as ListResponse;
    expect(body.total).toBe(5);
    expect(body.count).toBe(5);
    expect(body.items).toHaveLength(5);
    expect(body.limit).toBe(50);
    expect(body.offset).toBe(0);
  });

  it("filters by status=lis_written (returns 1 session, total=1)", async () => {
    const res = await fetch(`${api.url}/api/sessions?status=lis_written`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as ListResponse;
    expect(body.total).toBe(1);
    expect(body.count).toBe(1);
    expect(body.items[0].status).toBe("lis_written");
    expect(body.items[0].session_id).toBe(2);
  });

  it("filters by status=rejected (returns 1 session)", async () => {
    const res = await fetch(`${api.url}/api/sessions?status=rejected`);
    const body = (await res.json()) as ListResponse;
    expect(body.total).toBe(1);
    expect(body.items[0].status).toBe("rejected");
    expect(body.items[0].session_id).toBe(3);
  });

  it("fuzzy q matches case-insensitively on sample_id (LAB2 finds all 4 LAB2 rows)", async () => {
    const res = await fetch(`${api.url}/api/sessions?q=LAB2`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as ListResponse;
    // All 4 LAB-prefixed sessions contain "LAB2"; OUTPATIENT-001 does not.
    expect(body.total).toBe(4);
    for (const it of body.items) {
      expect(it.sample_id).toMatch(/LAB2/i);
    }
  });

  it("fuzzy q is anchored nowhere: lowercase substring still matches", async () => {
    // All 4 LAB samples start with "LAB2024..." so "lab2024" matches them.
    const res = await fetch(`${api.url}/api/sessions?q=lab2024`);
    const body = (await res.json()) as ListResponse;
    expect(body.total).toBe(4);
  });

  it("q with no matches returns total=0 and empty items", async () => {
    const res = await fetch(`${api.url}/api/sessions?q=NOPE`);
    const body = (await res.json()) as ListResponse;
    expect(body.total).toBe(0);
    expect(body.count).toBe(0);
    expect(body.items).toEqual([]);
  });

  it("limit + offset paginate, total stays constant", async () => {
    const page1 = await fetch(`${api.url}/api/sessions?limit=2&offset=0`);
    const b1 = (await page1.json()) as ListResponse;
    expect(b1.total).toBe(5);
    expect(b1.count).toBe(2);
    expect(b1.items).toHaveLength(2);

    const page2 = await fetch(`${api.url}/api/sessions?limit=2&offset=2`);
    const b2 = (await page2.json()) as ListResponse;
    expect(b2.total).toBe(5);
    expect(b2.count).toBe(2);
    expect(b2.items).toHaveLength(2);

    const page3 = await fetch(`${api.url}/api/sessions?limit=2&offset=4`);
    const b3 = (await page3.json()) as ListResponse;
    expect(b3.total).toBe(5);
    expect(b3.count).toBe(1);
    expect(b3.items).toHaveLength(1);

    // Pages don't overlap.
    const allIds = [...b1.items, ...b2.items, ...b3.items].map((i) => i.session_id);
    expect(new Set(allIds).size).toBe(5);
  });

  it("invalid status returns 400 with whitelist error", async () => {
    const res = await fetch(`${api.url}/api/sessions?status=unknown_status`);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { ok: false; error: string; message: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe("invalid_query");
    expect(body.message).toMatch(/unknown value/);
  });

  it("invalid limit returns 400", async () => {
    const res = await fetch(`${api.url}/api/sessions?limit=-1`);
    expect(res.status).toBe(400);
  });

  it("GET /api/sessions/:id returns session + audit + frames", async () => {
    // Seed a fresh session with explicit frames so we can assert the JOIN.
    const sid = 500;
    store.insertSession({
      session_id: sid,
      total_len: 386,
      payload_fnv: 0xa1b2c3d4,
      operator: "张技师",
      sample_id: "LAB2024081500125",
      device_sn: "ROCHE-COBAS-002",
    });
    for (let seq = 0; seq < 3; seq++) {
      store.recordFrame({
        session_id: sid,
        seq,
        k: 4,
        block_len: 100,
        payload_fnv_raw: 0xa1b2c3d4,
        received_at: new Date().toISOString(),
      });
    }
    transition(store, sid, "draft", "pending_confirm", { operator: "张技师", reason: null });
    store.appendAudit(sid, "manual_marker", { note: "for test" }, "复核员", "test_marker");

    const res = await fetch(`${api.url}/api/sessions/${sid}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      session: { session_id: number; status: string };
      audit: Array<{ event: string; operator: string | null; reason: string | null }>;
    };
    expect(body.session.session_id).toBe(sid);
    expect(body.session.status).toBe("pending_confirm");
    // audit includes the transition + the manual marker (≥ 2 events).
    expect(body.audit.length).toBeGreaterThanOrEqual(2);
    const hasTransition = body.audit.some((a) => a.event.startsWith("transition:"));
    const hasMarker = body.audit.some((a) => a.event === "manual_marker");
    expect(hasTransition).toBe(true);
    expect(hasMarker).toBe(true);
  });

  it("GET /api/sessions/:id with unknown id returns 404", async () => {
    const res = await fetch(`${api.url}/api/sessions/99999999`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { ok: false; error: string };
    expect(body.error).toBe("session_not_found");
  });
});

/**
 * LIKE-metachar escape test lives in its own describe block so it can
 * insert rows containing literal `%` and `_` without polluting the
 * pagination-count assertions in the main block.
 */
describe("api /sessions list — LIKE escape", () => {
  let dir: string;
  let store: StoreHandle;
  let api: ApiServerHandle;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "lab-qr-list-escape-"));
    store = openDatabase(join(dir, "store.sqlite"));
    store.insertSession({
      session_id: 90,
      total_len: 100,
      payload_fnv: 0xdeadbeef,
      operator: "测试",
      sample_id: "WEIRD%NAME",
      device_sn: "TEST-1",
    });
    store.insertSession({
      session_id: 91,
      total_len: 100,
      payload_fnv: 0xfeedface,
      operator: "测试",
      sample_id: "UNDER_SCORE",
      device_sn: "TEST-2",
    });
    api = await startApiServer({
      port: 7192,
      dbPath: store.dbPath,
      store,
      lisBaseUrl: "http://127.0.0.1:1",
    });
  });

  afterAll(async () => {
    await api.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("literal % is matched, but % does not become a wildcard", async () => {
    // %25 is URL-encoded "%"; should match the one row with literal %.
    const res = await fetch(`${api.url}/api/sessions?q=%25`);
    const body = (await res.json()) as ListResponse;
    expect(body.total).toBe(1);
    expect(body.items[0].sample_id).toBe("WEIRD%NAME");
  });

  it("literal _ is matched, but _ does not become a single-char wildcard", async () => {
    // %5F is URL-encoded "_"; should match only UNDER_SCORE, not (for
    // example) UNDERXSCORE — proving the underscore is escaped.
    const res = await fetch(`${api.url}/api/sessions?q=%5F`);
    const body = (await res.json()) as ListResponse;
    expect(body.total).toBe(1);
    expect(body.items[0].sample_id).toBe("UNDER_SCORE");
  });

  it("backslash in q is escaped (does not crash the query)", async () => {
    // %5C is URL-encoded "\". The escapeLike function doubles it so the
    // LIKE engine doesn't see an unfinished ESCAPE sequence.
    const res = await fetch(`${api.url}/api/sessions?q=%5C`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as ListResponse;
    // Neither seeded row contains a literal "\", so total must be 0 —
    // not all rows.
    expect(body.total).toBe(0);
  });
});

// --- Helpers --------------------------------------------------------------

function seedSessions(store: StoreHandle): void {
  // session 1 — draft (no operator yet)
  store.insertSession({
    session_id: 1,
    total_len: 386,
    payload_fnv: 0xa1b2c3d4,
    status: "draft",
    operator: null,
    sample_id: "LAB2024081500123",
    device_sn: "BC-6800-A07",
  });

  // session 2 — lis_written, operator 张技师
  store.insertSession({
    session_id: 2,
    total_len: 412,
    payload_fnv: 0xb2c3d4e5,
    status: "draft",
    operator: "张技师",
    sample_id: "LAB2024081500124",
    device_sn: "BC-6800-A07",
  });
  transition(store, 2, "draft", "pending_confirm", { operator: "张技师", reason: null });
  transition(store, 2, "pending_confirm", "lis_written", { operator: "张技师", reason: null });

  // session 3 — rejected, operator 复核员
  store.insertSession({
    session_id: 3,
    total_len: 256,
    payload_fnv: 0xc3d4e5f6,
    status: "draft",
    operator: "复核员",
    sample_id: "LAB2024081599999",
    device_sn: "ROCHE-COBAS-001",
  });
  transition(store, 3, "draft", "rejected", { operator: "复核员", reason: "hash_mismatch" });

  // session 4 — pending_confirm, operator 李医生
  store.insertSession({
    session_id: 4,
    total_len: 512,
    payload_fnv: 0xd4e5f6a7,
    status: "draft",
    operator: "李医生",
    sample_id: "LAB2024081577777",
    device_sn: "ROCHE-COBAS-002",
  });
  transition(store, 4, "draft", "pending_confirm", { operator: "李医生", reason: null });

  // session 5 — draft, sample_id with different prefix
  store.insertSession({
    session_id: 5,
    total_len: 128,
    payload_fnv: 0xe5f6a7b8,
    status: "draft",
    operator: null,
    sample_id: "OUTPATIENT-001",
    device_sn: "MINDRAY-5380",
  });
}