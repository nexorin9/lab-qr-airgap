// Tests for the LIS mock substitute audit + stats query endpoints.
//
// Covers:
//   1. /audit?status=lis_written → only audit rows whose session status
//      matches (INNER JOIN with sessions)
//   2. /audit?operator=张技师 → exact-match filter on audit.operator
//   3. /audit?since=… → lower-bound filter on audit.occurred_at
//   4. /audit combined filters (status + operator)
//   5. /audit?status=garbage → 400 with whitelist error
//   6. /stats → 4 status buckets, all present even when count is zero
//   7. /stats.total = sum of buckets
//   8. /audit?limit=1 caps rows returned
//
// Three sessions are seeded with three different statuses (lis_written,
// draft, rejected) and three different operators (张技师 / 李技师 / 王复核)
// so every filter combination returns a distinguishable result.
//
// This complements test_lis_client.test.ts which exercises POST /lis/import
// + happy /audit /stats; this test focuses on the *filter* contract.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

import { startMockServer, type MockServerHandle } from "../../src/lis/mock-server.js";
import { lisImport } from "../../src/lis/client.js";
import type { LisImportBody } from "../../src/lis/types.js";

const BASE_BODY: LisImportBody = {
  received_at: "2026-08-19T10:00:00Z",
  session_id: 1001,
  seq_range: [0, 3],
  payload_fnv: 0xa1b2c3d4,
  operator: "张技师",
  device_sn: "BC-6800-A07",
  sample_id: "LAB2024081500123",
  payload_b64: Buffer.from('{"sample_id":"LAB2024081500123"}').toString("base64"),
};

describe("LIS mock audit + stats query API", () => {
  let mock: MockServerHandle;
  let tmpDb: string;

  beforeAll(async () => {
    tmpDb = join(tmpdir(), `lab-qr-airgap-audit-${Date.now()}.sqlite`);
    mock = await startMockServer({
      port: 7182,
      dbPath: tmpDb,
      logger: () => undefined,
    });

    // 1) Real lis_written session via POST /lis/import — operator 张技师.
    await lisImport(BASE_BODY, {
      baseUrl: mock.url,
      bearer: "test-bearer",
      maxAttempts: 1,
      sleeper: async () => undefined,
    });

    // 2) Direct DB seed for the remaining two sessions so we can land them
    //    in draft and rejected states (the import endpoint always writes
    //    status='lis_written').
    const dbDirect = new Database(tmpDb);

    dbDirect
      .prepare(
        `INSERT INTO sessions
           (session_id, total_len, payload_fnv, status, created_at, operator, device_sn, sample_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(2002, 386, 0x12345678, "draft", "2026-08-19T09:00:00Z", "李技师", "BC-6800-A07", "LAB2024081500222");

    dbDirect
      .prepare(
        `INSERT INTO sessions
           (session_id, total_len, payload_fnv, status, created_at, operator, device_sn, sample_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(3003, 386, 0xdeadbeef, "rejected", "2026-08-19T11:30:00Z", "王复核", "BC-6800-A07", "LAB2024081500333");

    // Audit rows for the seeded sessions, each tagged with a distinct
    // event + reason so filter assertions are unambiguous.
    dbDirect
      .prepare(
        `INSERT INTO audit (session_id, event, payload_json, occurred_at, operator, reason)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(2002, "scan_received", '{"note":"scanned but not confirmed"}', "2026-08-19T09:00:05Z", "李技师", null);

    dbDirect
      .prepare(
        `INSERT INTO audit (session_id, event, payload_json, occurred_at, operator, reason)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(3003, "manual_reject", '{"note":"样本号与仪器不一致"}', "2026-08-19T11:31:00Z", "王复核", "manual_reject");

    // Backfill an audit row for the lis_written session as well — the
    // POST already inserts one, but having an explicit one with a known
    // operator makes the operator filter easier to assert.
    dbDirect
      .prepare(
        `INSERT INTO audit (session_id, event, payload_json, occurred_at, operator, reason)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(1001, "lis_written", '{"note":"backfill"}', "2026-08-19T10:00:01Z", "张技师", null);

    dbDirect.close();
  });

  afterAll(async () => {
    await mock.close();
    await rm(tmpDb, { force: true });
  });

  it("/audit?status=lis_written returns only lis_written sessions' audit rows", async () => {
    const audit = await fetchJson<{ count: number; items: Array<{ session_id: number; event: string }> }>(
      `${mock.url}/audit?status=lis_written`,
    );
    expect(audit.count).toBeGreaterThanOrEqual(1);
    expect(audit.items.every((r) => r.event === "lis_written")).toBe(true);
    // ALL filtered rows must belong to the lis_written session (sid=1001).
    expect(audit.items.every((r) => r.session_id === 1001)).toBe(true);
  });

  it("/audit?operator=张技师 returns only 张技师's rows", async () => {
    const audit = await fetchJson<{ count: number; items: Array<{ session_id: number; operator: string | null }> }>(
      `${mock.url}/audit?operator=张技师`,
    );
    expect(audit.count).toBeGreaterThanOrEqual(1);
    expect(audit.items.every((r) => r.operator === "张技师")).toBe(true);
  });

  it("/audit?operator=王复核 returns only the manual_reject row", async () => {
    const audit = await fetchJson<{ count: number; items: Array<{ session_id: number; event: string }> }>(
      `${mock.url}/audit?operator=王复核`,
    );
    expect(audit.count).toBe(1);
    expect(audit.items[0].event).toBe("manual_reject");
    expect(audit.items[0].session_id).toBe(3003);
  });

  it("/audit?since filters by occurred_at lower bound", async () => {
    // Cutoff between 李技师's row (09:00:05Z) and 张技师's row (10:00:01Z).
    const audit = await fetchJson<{ count: number; items: Array<{ operator: string | null }> }>(
      `${mock.url}/audit?since=2026-08-19T09:30:00Z`,
    );
    expect(audit.items.every((r) => r.operator !== "李技师")).toBe(true);
    expect(audit.count).toBeGreaterThanOrEqual(2); // 张技师 + 王复核
  });

  it("/audit combined filter (status + operator) returns intersection", async () => {
    const audit = await fetchJson<{ count: number; items: Array<{ session_id: number; event: string }> }>(
      `${mock.url}/audit?status=lis_written&operator=张技师`,
    );
    expect(audit.count).toBeGreaterThanOrEqual(1);
    expect(audit.items.every((r) => r.session_id === 1001 && r.event === "lis_written")).toBe(true);
  });

  it("/audit?status=garbage returns 400 with whitelist error", async () => {
    const res = await fetch(`${mock.url}/audit?status=garbage`);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { ok: false; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/status: unknown value/);
    expect(body.error).toMatch(/draft|pending_confirm|lis_written|rejected/);
  });

  it("/stats returns all 4 status buckets (zero-filled)", async () => {
    const stats = await fetchJson<{ total: number; by_status: Record<string, number> }>(
      `${mock.url}/stats`,
    );
    // All four enum states must be present, even if 0.
    expect(stats.by_status).toHaveProperty("draft");
    expect(stats.by_status).toHaveProperty("pending_confirm");
    expect(stats.by_status).toHaveProperty("lis_written");
    expect(stats.by_status).toHaveProperty("rejected");

    expect(stats.by_status.lis_written).toBeGreaterThanOrEqual(1);
    expect(stats.by_status.draft).toBe(1);
    expect(stats.by_status.rejected).toBe(1);
    expect(stats.by_status.pending_confirm).toBe(0);

    expect(stats.total).toBeGreaterThanOrEqual(3);
    // Total must equal sum of buckets.
    const sum = Object.values(stats.by_status).reduce((a, b) => a + b, 0);
    expect(stats.total).toBe(sum);
  });

  it("/audit?limit=1 caps the page size to 1 row", async () => {
    const audit = await fetchJson<{ count: number; items: unknown[] }>(
      `${mock.url}/audit?limit=1`,
    );
    expect(audit.count).toBe(1);
    expect(audit.items.length).toBe(1);
  });

  it("/audit without filters returns all rows ordered DESC", async () => {
    const audit = await fetchJson<{ count: number; items: Array<{ occurred_at: string }> }>(
      `${mock.url}/audit?limit=50`,
    );
    expect(audit.count).toBeGreaterThanOrEqual(3);
    // DESC ordering on occurred_at means index N must be ≤ index N+1.
    for (let i = 1; i < audit.items.length; i++) {
      expect(audit.items[i - 1].occurred_at >= audit.items[i].occurred_at).toBe(true);
    }
  });
});

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`unexpected status ${res.status} from ${url}`);
  }
  return (await res.json()) as T;
}
