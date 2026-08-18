// Tests for Task 26 — the audit.operator / audit.reason columns stay
// populated end-to-end through the API + state machine.
//
// Two paths under test:
//
//   1. confirm → transition pending_confirm → lis_written
//      leaves an audit row whose operator matches the SPA input
//      (张技师) and whose reason is null (success transitions don't
//      carry a failure reason).
//
//   2. reject from pending_confirm with reason='hash_mismatch'
//      leaves an audit row whose reason column matches the
//      reason passed in. The hash-mismatch path is the most visible
//      reason in production, so the test is opinionated about that
//      particular string.
//
// Both paths read the raw audit table directly via store.raw so we
// are testing what landed in SQLite, not what the SPA happened to
// display during the session.

import {
  afterAll,
  afterEach,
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
import {
  type LisImportBody,
  type LisImportResponse,
} from "../../src/lis/types.js";

interface ConfirmBody {
  sessionId: number;
  operator: string;
  payloadB64: string;
  payloadFnv: number;
  seqRange: readonly [number, number];
  totalLen: number;
  deviceSn?: string;
  sampleId?: string;
}

const VALID_PAYLOAD_B64 = Buffer.from(
  '{"sample_id":"LAB2024081500123","patient_id":"P12345","test_time":"2026-08-18T14:30:00Z","device_sn":"ROCHE-COBAS-001","items":[{"code":"WBC","value":6.8,"unit":"10^9/L","flag":"normal"}]}',
).toString("base64");

function validConfirmBody(overrides: Partial<ConfirmBody> = {}): ConfirmBody {
  return {
    sessionId: 100,
    operator: "张技师",
    payloadB64: VALID_PAYLOAD_B64,
    payloadFnv: 0xa1b2c3d4,
    seqRange: [0, 11],
    totalLen: 386,
    deviceSn: "ROCHE-COBAS-001",
    sampleId: "LAB2024081500123",
    ...overrides,
  };
}

function makeLISStub(opts: {
  responses: Array<{ status: number; body?: LisImportResponse }>;
  requestBodies: LisImportBody[];
  lisBaseUrl: string;
}): { fetcher: typeof fetch } {
  let callIdx = 0;
  const base = opts.lisBaseUrl.replace(/\/$/, "");
  return {
    fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (!url.startsWith(base)) {
        return new Response("not_found", { status: 404 });
      }
      if (init?.body && typeof init.body === "string") {
        opts.requestBodies.push(JSON.parse(init.body) as LisImportBody);
      }
      const r = opts.responses[callIdx++];
      if (!r) {
        return new Response("exhausted", { status: 500 });
      }
      const body = r.body ?? { ok: true, lis_sample_id: `LIS-${callIdx}` };
      return new Response(JSON.stringify(body), {
        status: r.status,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch,
  };
}

interface AuditRowQuery {
  session_id: number;
  event: string;
  payload_json: string;
  occurred_at: string;
  operator: string | null;
  reason: string | null;
}

function readAuditRows(store: StoreHandle, sessionId: number): AuditRowQuery[] {
  return store.raw
    .prepare(
      `SELECT session_id, event, payload_json, occurred_at, operator, reason
       FROM audit WHERE session_id = ? ORDER BY id ASC`,
    )
    .all(sessionId) as AuditRowQuery[];
}

describe("audit operator / reason fields (Task 26)", () => {
  let dir: string;
  let store: StoreHandle;
  let api: ApiServerHandle;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "lab-qr-airgap-audit-fields-"));
    const dbPath = join(dir, "audit.sqlite");
    store = openDatabase(dbPath);
    const { fetcher } = makeLISStub({
      lisBaseUrl: "http://lis.stub",
      responses: [{ status: 200, body: { ok: true, lis_sample_id: "LIS-AUDIT-001" } }],
      requestBodies: [],
    });
    api = await startApiServer({
      port: 7301,
      dbPath,
      store,
      logger: () => undefined,
      lisBaseUrl: "http://lis.stub",
      lisBearer: "test-bearer",
      lisFetcher: fetcher,
    });
  });

  afterAll(async () => {
    await api.close();
    rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    // Wipe per-test rows so each case is independent. We don't re-open the
    // store — that would race with the live API server.
    store.raw.exec("DELETE FROM audit");
    store.raw.exec("DELETE FROM frames");
    store.raw.exec("DELETE FROM sessions");
  });

  afterEach(() => {
    // No-op: beforeEach handles cleanup so assertions on a clean DB.
  });

  it("confirm → lis_written writes audit rows with operator='张技师' and reason=null", async () => {
    // Lazy-insert the session via the confirm path so we exercise the
    // same code branch the SPA uses.
    const res = await fetch(`${api.url}/api/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validConfirmBody({ sessionId: 1001, operator: "张技师" })),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; status: string };
    expect(body.ok).toBe(true);
    expect(body.status).toBe("lis_written");

    const rows = readAuditRows(store, 1001);
    // Two transition rows: draft → pending_confirm, then pending_confirm →
    // lis_written. Both must carry the operator and null reason.
    const transitions = rows.filter((r) => r.event.startsWith("transition:"));
    expect(transitions.length).toBeGreaterThanOrEqual(2);
    for (const tr of transitions) {
      expect(tr.operator).toBe("张技师");
      expect(tr.reason).toBeNull();
    }
  });

  it("reject with reason='hash_mismatch' lands audit row with reason=hash_mismatch", async () => {
    // Seed the session + drive it into pending_confirm via the API.
    store.insertSession({
      session_id: 2002,
      total_len: 386,
      payload_fnv: 0xa1b2c3d4,
      sample_id: "LAB-REJECT-1",
      device_sn: "R-1",
    });
    store.setStatus(2002, "pending_confirm", null);

    const res = await fetch(`${api.url}/api/reject`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: 2002,
        operator: "复核员A",
        reason: "hash_mismatch",
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      status: string;
      reason: string;
      operator: string;
    };
    expect(body.ok).toBe(true);
    expect(body.status).toBe("rejected");
    expect(body.reason).toBe("hash_mismatch");
    expect(body.operator).toBe("复核员A");

    const rows = readAuditRows(store, 2002);
    const rejectTransition = rows.find(
      (r) => r.event === "transition:pending_confirm->rejected",
    );
    expect(rejectTransition).toBeDefined();
    expect(rejectTransition!.operator).toBe("复核员A");
    expect(rejectTransition!.reason).toBe("hash_mismatch");
    // payload_json must also carry the reason so the audit-export pipeline
    // (Task 24 / 28) has both the column AND the embedded field.
    const parsed = JSON.parse(rejectTransition!.payload_json) as {
      reason?: string;
      operator?: string;
    };
    expect(parsed.reason).toBe("hash_mismatch");
    expect(parsed.operator).toBe("复核员A");
  });

  it("reject with reason='missing_field' is recorded distinctly from hash_mismatch", async () => {
    store.insertSession({
      session_id: 3003,
      total_len: 386,
      payload_fnv: 0xa1b2c3d4,
      sample_id: "LAB-REJECT-2",
      device_sn: "R-2",
    });
    store.setStatus(3003, "pending_confirm", null);

    const res = await fetch(`${api.url}/api/reject`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: 3003,
        operator: "复核员B",
        reason: "missing_field",
      }),
    });
    expect(res.status).toBe(200);

    const rows = readAuditRows(store, 3003);
    const reject = rows.find(
      (r) => r.event === "transition:pending_confirm->rejected",
    );
    expect(reject!.reason).toBe("missing_field");
    expect(reject!.reason).not.toBe("hash_mismatch");
  });

  it("appendAudit positional form writes operator + reason columns", () => {
    // Direct exercise of the new positional signature (sqlite.ts).
    store.insertSession({
      session_id: 4004,
      total_len: 1,
      payload_fnv: 1,
    });
    store.appendAudit(
      4004,
      "lis_retry_exhausted",
      { attempts: 3 },
      "张技师",
      "lis_retry_exhausted",
    );

    const row = store.raw
      .prepare(
        `SELECT event, operator, reason, payload_json FROM audit WHERE session_id = ?`,
      )
      .get(4004) as
      | { event: string; operator: string; reason: string; payload_json: string }
      | undefined;
    expect(row).toBeDefined();
    expect(row!.event).toBe("lis_retry_exhausted");
    expect(row!.operator).toBe("张技师");
    expect(row!.reason).toBe("lis_retry_exhausted");
    // payload object is auto-stringified into payload_json.
    expect(JSON.parse(row!.payload_json)).toEqual({ attempts: 3 });
  });

  it("appendAudit positional form accepts payload as string and stays distinct", () => {
    store.insertSession({
      session_id: 5005,
      total_len: 1,
      payload_fnv: 1,
    });
    const customPayload = JSON.stringify({ raw: "raw-string-payload" });
    store.appendAudit(5005, "lis_client_error", customPayload, "复核员C", "lis_client_error");

    const row = store.raw
      .prepare(`SELECT operator, reason, payload_json FROM audit WHERE session_id = ?`)
      .get(5005) as
      | { operator: string; reason: string; payload_json: string }
      | undefined;
    expect(row).toBeDefined();
    expect(row!.operator).toBe("复核员C");
    expect(row!.reason).toBe("lis_client_error");
    expect(row!.payload_json).toBe(customPayload);
  });
});
