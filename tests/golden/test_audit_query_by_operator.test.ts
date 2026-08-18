// Tests for Task 26 — GET /api/audit?operator=... filtering.
//
// The workstation API now reuses src/lis/query.ts for the audit filter
// normalizer + SQL builder (both sides have the same audit / sessions
// schema). These tests pin the workstation contract:
//
//   1. ?operator=张技师 returns only rows written by 张技师.
//   2. Mixing operators doesn't leak across filters.
//   3. ?reason=... filters by the audit.reason column.
//   4. Combined ?operator=...&reason=... is AND-intersected.
//   5. ?status=... validates against the AUDIT_STATUSES whitelist.
//   6. Invalid query params yield a 400 instead of a silent empty result.

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  startApiServer,
  type ApiServerHandle,
} from "../../src/api/server.js";
import { openDatabase, type StoreHandle } from "../../src/store/sqlite.js";

interface AuditResponseBody {
  count: number;
  items: Array<{
    session_id: number;
    event: string;
    operator: string | null;
    reason: string | null;
    occurred_at: string;
    payload_json: string;
  }>;
}

describe("GET /api/audit query filters (Task 26)", () => {
  let dir: string;
  let store: StoreHandle;
  let api: ApiServerHandle;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "lab-qr-airgap-audit-query-"));
    const dbPath = join(dir, "audit-query.sqlite");
    store = openDatabase(dbPath);
    api = await startApiServer({
      port: 7311,
      dbPath,
      store,
      logger: () => undefined,
      lisBaseUrl: "http://lis.stub",
      lisBearer: "noop",
      // The audit-list tests don't reach LIS; pass a noop fetcher so any
      // unexpected LIS call surfaces immediately instead of hanging.
      lisFetcher: (async () =>
        new Response("{}", { status: 500 })) as unknown as typeof fetch,
    });
  });

  afterAll(async () => {
    await api.close();
    rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    // Wipe per-test; use the same store handle across tests so the API
    // doesn't have to restart.
    store.raw.exec("DELETE FROM audit");
    store.raw.exec("DELETE FROM frames");
    store.raw.exec("DELETE FROM sessions");
  });

  /**
   * Seed audit rows attributed to two distinct operators. The interesting
   * case is when 张技师 and 王复核 share overlapping sessions — we want
   * to verify the filter splits them cleanly. Returns the inserted rows so
   * tests don't drift on assumption.
   */
  function seedTwoOperators(): void {
    // 张技师's session (pendings + a reject).
    store.insertSession({
      session_id: 1001,
      total_len: 386,
      payload_fnv: 0xa1b2c3d4,
      sample_id: "LAB-OP1",
      device_sn: "R-1",
    });
    store.appendAudit(1001, "transition:draft->pending_confirm", {}, "张技师", null);
    store.appendAudit(1001, "transition:pending_confirm->rejected", {}, "张技师", "manual_reject");

    // 王复核's session (a successful write).
    store.insertSession({
      session_id: 2002,
      total_len: 386,
      payload_fnv: 0xa1b2c3d4,
      sample_id: "LAB-OP2",
      device_sn: "R-2",
    });
    store.appendAudit(2002, "transition:draft->pending_confirm", {}, "王复核", null);
    store.appendAudit(2002, "transition:pending_confirm->lis_written", {}, "王复核", null);

    // 复核员C's session carrying a different reason.
    store.insertSession({
      session_id: 3003,
      total_len: 386,
      payload_fnv: 0xa1b2c3d4,
      sample_id: "LAB-OP3",
      device_sn: "R-3",
    });
    store.appendAudit(3003, "lis_client_error", { attempts: 1 }, "复核员C", "lis_client_error");
  }

  it("GET /api/audit?operator=张技师 returns only 张技师's rows", async () => {
    seedTwoOperators();
    const res = await fetch(`${api.url}/api/audit?operator=${encodeURIComponent("张技师")}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as AuditResponseBody;
    expect(body.count).toBe(2);
    for (const item of body.items) {
      expect(item.operator).toBe("张技师");
    }
  });

  it("GET /api/audit?operator=王复核 returns only 王复核's rows", async () => {
    seedTwoOperators();
    const res = await fetch(`${api.url}/api/audit?operator=${encodeURIComponent("王复核")}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as AuditResponseBody;
    // 王复核 contributes TWO audit rows in seedTwoOperators (the draft →
    // pending_confirm transition AND the pending_confirm → lis_written one).
    // The filter must surface both, both with operator="王复核", and exclude
    // any rows from 张技师 / 复核员C.
    expect(body.count).toBe(2);
    for (const item of body.items) {
      expect(item.operator).toBe("王复核");
    }
    // DESC ordering → lis_written row appears before pending_confirm row.
    expect(body.items[0]!.event).toBe("transition:pending_confirm->lis_written");
    expect(body.items[1]!.event).toBe("transition:draft->pending_confirm");
  });

  it("operators don't leak across sessions — count matches each filter", async () => {
    seedTwoOperators();
    // All three operators, summing rows:
    // 张技师 = 2 / 王复核 = 2 / 复核员C = 1 → total 5
    const all = await (await fetch(`${api.url}/api/audit`)).json() as AuditResponseBody;
    expect(all.count).toBe(5);

    const a = await (
      await fetch(`${api.url}/api/audit?operator=${encodeURIComponent("张技师")}`)
    ).json() as AuditResponseBody;
    expect(a.count).toBe(2);

    const b = await (
      await fetch(`${api.url}/api/audit?operator=${encodeURIComponent("王复核")}`)
    ).json() as AuditResponseBody;
    expect(b.count).toBe(2);

    const c = await (
      await fetch(`${api.url}/api/audit?operator=${encodeURIComponent("复核员C")}`)
    ).json() as AuditResponseBody;
    expect(c.count).toBe(1);
  });

  it("GET /api/audit?reason=lis_client_error returns only lis_client_error rows", async () => {
    seedTwoOperators();
    const res = await fetch(
      `${api.url}/api/audit?reason=${encodeURIComponent("lis_client_error")}`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as AuditResponseBody;
    expect(body.count).toBe(1);
    expect(body.items[0]!.reason).toBe("lis_client_error");
    expect(body.items[0]!.operator).toBe("复核员C");
  });

  it("GET /api/audit?reason=manual_reject returns the rejected session's rows", async () => {
    seedTwoOperators();
    const res = await fetch(
      `${api.url}/api/audit?reason=${encodeURIComponent("manual_reject")}`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as AuditResponseBody;
    expect(body.count).toBe(1);
    expect(body.items[0]!.reason).toBe("manual_reject");
  });

  it("combined ?operator=...&reason=... intersects (AND)", async () => {
    seedTwoOperators();
    // 张技师 + manual_reject → exactly 1 row (his session's transition
    // pending_confirm -> rejected).
    const res = await fetch(
      `${api.url}/api/audit?operator=${encodeURIComponent("张技师")}&reason=${encodeURIComponent("manual_reject")}`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as AuditResponseBody;
    expect(body.count).toBe(1);
    expect(body.items[0]!.operator).toBe("张技师");
    expect(body.items[0]!.reason).toBe("manual_reject");

    // 王复核 + manual_reject → 0 rows (王复核 only marked lis_written).
    const res2 = await fetch(
      `${api.url}/api/audit?operator=${encodeURIComponent("王复核")}&reason=${encodeURIComponent("manual_reject")}`,
    );
    const body2 = (await res2.json()) as AuditResponseBody;
    expect(body2.count).toBe(0);
  });

  it("GET /api/audit?status=lis_written filters via JOINed sessions.status", async () => {
    seedTwoOperators();
    const res = await fetch(`${api.url}/api/audit?status=lis_written`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as AuditResponseBody;
    // session 2002 has status="draft" by default — we never advanced it via
    // setStatus, so its transition:pending_confirm->lis_written audit row
    // wouldn't surface under status=lis_written. To make the test robust we
    // explicitly move 2002 to lis_written before the assertion.
    store.setStatus(2002, "lis_written", null);

    const res2 = await fetch(`${api.url}/api/audit?status=lis_written`);
    const body2 = (await res2.json()) as AuditResponseBody;
    expect(body2.count).toBeGreaterThanOrEqual(1);
    for (const item of body2.items) {
      expect(item.event).toMatch(/lis_written|^transition:/);
    }
  });

  it("unknown status returns 400 with whitelist in message", async () => {
    const res = await fetch(`${api.url}/api/audit?status=garbage`);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { ok: boolean; error: string; message: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe("invalid_query");
    // Whitelist names should appear so the operator knows the valid set.
    expect(body.message).toMatch(/draft/);
    expect(body.message).toMatch(/pending_confirm/);
    expect(body.message).toMatch(/lis_written/);
    expect(body.message).toMatch(/rejected/);
  });

  it("non-ISO since returns 400", async () => {
    const res = await fetch(`${api.url}/api/audit?since=not-a-date`);
    expect(res.status).toBe(400);
  });

  it("limit is bounded and defaults sensibly", async () => {
    seedTwoOperators();
    const def = await (await fetch(`${api.url}/api/audit`)).json() as AuditResponseBody;
    expect(def.count).toBe(5);

    const oneRes = await fetch(`${api.url}/api/audit?limit=1`);
    const one = (await oneRes.json()) as AuditResponseBody;
    expect(one.count).toBe(1);

    const huge = await fetch(`${api.url}/api/audit?limit=10000`);
    const hugeBody = (await huge.json()) as AuditResponseBody;
    // Cap is 500; 5 rows fit.
    expect(hugeBody.count).toBe(5);
  });
});
