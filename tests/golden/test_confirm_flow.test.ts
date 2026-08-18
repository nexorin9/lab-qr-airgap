// Confirm / reject flow tests — the workstation API is the single bridge
// between the human reviewer (SPA), the workstation SQLite audit log, and
// the LIS HTTP boundary. These tests pin the contract:
//
//   1. happy path — confirm advances pending_confirm → lis_written, lands
//      an audit row with operator, and returns { ok, status, lis_sample_id }.
//   2. confirm rejects an already-written session idempotently (200 with
//      idempotent:true), so accidental double-clicks don't double-write to
//      LIS.
//   3. confirm on a rejected session returns 409 invalid_state, preserving
//      the audit trail.
//   4. LIS unreachable (5xx three times) keeps the session at
//      pending_confirm and writes a lis_retry_exhausted audit row — the
//      reviewer can retry the confirm button once LIS is back.
//   5. reject from pending_confirm lands an audit row with reason.
//   6. reject from draft works too (lazy-seeded when the scanner SPA
//      confirms a session it never peeled — defensive path).
//   7. session detail / audit listing round-trip the SQLite state.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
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

/**
 * Hand-rolled fetch stand-in: lets each test choose exactly what /lis/import
 * returns, without dragging in the mock-server's fixed port and audit shape.
 * The API server passes this through src/lis/client.ts → real AbortController
 * + backoff path, so we exercise the full retry machinery even in tests.
 *
 * `lisBaseUrl` is the URL the API server was configured to call (the
 * upstream LIS base). Anything NOT matching that base is treated as
 * unrelated and returns 404 — keeps the stub narrow.
 */
function makeLISStub(opts: {
  responses: Array<{ status: number; body?: LisImportResponse }>;
  requestBodies: LisImportBody[];
  lisBaseUrl: string;
}): { fetcher: typeof fetch } {
  let callIdx = 0;
  const base = opts.lisBaseUrl.replace(/\/$/, "");
  const stub: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    if (!url.startsWith(base)) {
      return new Response("not_found", { status: 404 });
    }
    if (init?.body) {
      opts.requestBodies.push(JSON.parse(String(init.body)) as LisImportBody);
    }
    const r = opts.responses[callIdx] ?? opts.responses[opts.responses.length - 1]!;
    callIdx++;
    if (r.status >= 200 && r.status < 300) {
      return new Response(JSON.stringify(r.body ?? { ok: true, lis_sample_id: "LIS-TEST" }), {
        status: r.status,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ ok: false, error: "boom" }), {
      status: r.status,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetcher: stub };
}

describe("api/server confirm/reject flow", () => {
  let dir: string;
  let api: ApiServerHandle;
  let store: StoreHandle;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "lab-qr-api-"));
    const dbPath = join(dir, "api.sqlite");
    store = openDatabase(dbPath);
    api = await startApiServer({
      port: 7291,
      dbPath,
      store,
      logger: () => undefined,
      lisBaseUrl: "http://lis.stub",
      lisBearer: "test-bearer",
    });
  });

  afterAll(async () => {
    await api.close();
    rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    // Clean sessions between tests so each one starts from an empty DB.
    store.raw.exec(`DELETE FROM audit; DELETE FROM frames; DELETE FROM sessions;`);
  });

  it("happy path: confirm advances pending_confirm → lis_written", async () => {
    const bodies: LisImportBody[] = [];
    const { fetcher } = makeLISStub({
      lisBaseUrl: "http://lis.stub",
      responses: [{ status: 200, body: { ok: true, lis_sample_id: "LIS-AAA" } }],
      requestBodies: bodies,
    });
    // Re-bind fetch by closing & restarting with the stub.
    await api.close();
    api = await startApiServer({
      port: 7291,
      dbPath: join(dir, "api.sqlite"),
      store,
      logger: () => undefined,
      lisBaseUrl: "http://lis.stub",
      lisBearer: "test-bearer",
      lisFetcher: fetcher,
    });

    // Seed a draft session so the API server doesn't auto-insert on confirm.
    store.insertSession({
      session_id: 100,
      total_len: 386,
      payload_fnv: 0xa1b2c3d4,
      sample_id: "LAB2024081500123",
      device_sn: "ROCHE-COBAS-001",
    });

    const res = await fetch(`${api.url}/api/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validConfirmBody()),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      status: string;
      lis_sample_id: string;
      operator: string;
    };
    expect(body.ok).toBe(true);
    expect(body.status).toBe("lis_written");
    expect(body.lis_sample_id).toBe("LIS-AAA");
    expect(body.operator).toBe("张技师");

    // LIS received exactly one POST with the right shape.
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.session_id).toBe(100);
    expect(bodies[0]!.operator).toBe("张技师");
    expect(bodies[0]!.payload_b64).toBe(VALID_PAYLOAD_B64);

    // SQLite state advanced through both transitions.
    const session = store.getSession(100);
    expect(session?.status).toBe("lis_written");
    expect(session?.operator).toBe("张技师");

    const audit = store.raw
      .prepare(`SELECT event, operator, reason FROM audit WHERE session_id = ? ORDER BY id ASC`)
      .all(100) as Array<{ event: string; operator: string | null; reason: string | null }>;
    expect(audit.map((r) => r.event)).toEqual([
      "transition:draft->pending_confirm",
      "transition:pending_confirm->lis_written",
    ]);
    expect(audit.every((r) => r.operator === "张技师")).toBe(true);
  });

  it("idempotent confirm: already-written session returns 200 without re-POSTing to LIS", async () => {
    const bodies: LisImportBody[] = [];
    const { fetcher } = makeLISStub({
      lisBaseUrl: "http://lis.stub",
      responses: [{ status: 200, body: { ok: true, lis_sample_id: "LIS-FIRST" } }],
      requestBodies: bodies,
    });
    await api.close();
    api = await startApiServer({
      port: 7291,
      dbPath: join(dir, "api.sqlite"),
      store,
      logger: () => undefined,
      lisBaseUrl: "http://lis.stub",
      lisBearer: "test-bearer",
      lisFetcher: fetcher,
    });

    store.insertSession({
      session_id: 200,
      total_len: 386,
      payload_fnv: 0xa1b2c3d4,
      sample_id: "LAB-DUP",
      device_sn: "ROCHE-COBAS-001",
    });

    const first = await fetch(`${api.url}/api/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validConfirmBody({ sessionId: 200, operator: "A" })),
    });
    expect(first.status).toBe(200);

    const second = await fetch(`${api.url}/api/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validConfirmBody({ sessionId: 200, operator: "B" })),
    });
    expect(second.status).toBe(200);
    const body = (await second.json()) as { ok: boolean; idempotent?: boolean; operator: string };
    expect(body.ok).toBe(true);
    expect(body.idempotent).toBe(true);
    expect(body.operator).toBe("A"); // original operator preserved

    // LIS only received ONE POST.
    expect(bodies).toHaveLength(1);
  });

  it("confirm on rejected session returns 409 invalid_state", async () => {
    store.insertSession({
      session_id: 300,
      total_len: 386,
      payload_fnv: 0xa1b2c3d4,
      sample_id: "LAB-R",
      device_sn: "R-1",
    });
    // Move into rejected.
    store.setStatus(300, "rejected", "manual_reject");
    store.appendAudit({
      session_id: 300,
      event: "manual_reject",
      payload_json: "{}",
      occurred_at: new Date().toISOString(),
      operator: "复核员",
      reason: "manual_reject",
    });

    const res = await fetch(`${api.url}/api/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validConfirmBody({ sessionId: 300 })),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { ok: boolean; error: string; current_status?: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe("invalid_state");
    expect(body.current_status).toBe("rejected");
  });

  it("LIS unreachable (5xx ×3): status stays pending_confirm + audit retry_exhausted", async () => {
    const { fetcher } = makeLISStub({
      lisBaseUrl: "http://lis.stub",
      responses: [{ status: 500 }, { status: 500 }, { status: 500 }],
      requestBodies: [],
    });
    await api.close();
    api = await startApiServer({
      port: 7291,
      dbPath: join(dir, "api.sqlite"),
      store,
      logger: () => undefined,
      lisBaseUrl: "http://lis.stub",
      lisBearer: "test-bearer",
      lisFetcher: fetcher,
    });

    store.insertSession({
      session_id: 400,
      total_len: 386,
      payload_fnv: 0xa1b2c3d4,
      sample_id: "LAB-LIS-DOWN",
      device_sn: "R-2",
    });

    const res = await fetch(`${api.url}/api/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validConfirmBody({ sessionId: 400 })),
    });
    expect(res.status).toBe(200); // the API still 200s — UI should retry
    const body = (await res.json()) as {
      ok: boolean;
      status: string;
      reason: string;
      attempts: number;
    };
    expect(body.ok).toBe(false);
    expect(body.status).toBe("pending_confirm");
    expect(body.reason).toBe("retry_exhausted");
    expect(body.attempts).toBe(3);

    // The session DID advance to pending_confirm (so it shows up in the
    // reviewer's queue) but NOT to lis_written.
    const session = store.getSession(400);
    expect(session?.status).toBe("pending_confirm");

    const audit = store.raw
      .prepare(`SELECT event, reason FROM audit WHERE session_id = ? ORDER BY id ASC`)
      .all(400) as Array<{ event: string; reason: string | null }>;
    expect(audit.map((r) => r.event)).toEqual([
      "transition:draft->pending_confirm",
      "lis_retry_exhausted",
    ]);
    expect(audit[1]!.reason).toBe("retry_exhausted");
  });

  it("LIS 4xx (bad bearer): API surfaces 502, status NOT advanced to lis_written", async () => {
    const { fetcher } = makeLISStub({
      lisBaseUrl: "http://lis.stub",
      responses: [{ status: 401, body: { ok: true, lis_sample_id: "should-not-be-used" } }],
      requestBodies: [],
    });
    await api.close();
    api = await startApiServer({
      port: 7291,
      dbPath: join(dir, "api.sqlite"),
      store,
      logger: () => undefined,
      lisBaseUrl: "http://lis.stub",
      lisBearer: "wrong",
      lisFetcher: fetcher,
    });

    store.insertSession({
      session_id: 500,
      total_len: 386,
      payload_fnv: 0xa1b2c3d4,
      sample_id: "LAB-401",
      device_sn: "R-3",
    });

    const res = await fetch(`${api.url}/api/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validConfirmBody({ sessionId: 500 })),
    });
    expect(res.status).toBe(502);
    const body = (await res.json()) as { ok: boolean; error: string; reason: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe("lis_client_error");
    expect(body.reason).toBe("client_error");

    const session = store.getSession(500);
    expect(session?.status).toBe("pending_confirm"); // advanced to pending_confirm but not lis_written
  });

  it("reject from pending_confirm lands audit row with reason", async () => {
    store.insertSession({
      session_id: 600,
      total_len: 386,
      payload_fnv: 0xa1b2c3d4,
      sample_id: "LAB-REJ",
      device_sn: "R-4",
    });
    store.setStatus(600, "pending_confirm", null);
    store.appendAudit({
      session_id: 600,
      event: "transition:draft->pending_confirm",
      payload_json: "{}",
      occurred_at: new Date().toISOString(),
      operator: "复核员",
      reason: null,
    });

    const res = await fetch(`${api.url}/api/reject`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: 600, operator: "复核员", reason: "missing_field" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; status: string; reason: string };
    expect(body.ok).toBe(true);
    expect(body.status).toBe("rejected");
    expect(body.reason).toBe("missing_field");

    const session = store.getSession(600);
    expect(session?.status).toBe("rejected");
    expect(session?.final_reason).toBe("missing_field");

    const audit = store.raw
      .prepare(`SELECT event, reason FROM audit WHERE session_id = ? ORDER BY id ASC`)
      .all(600) as Array<{ event: string; reason: string | null }>;
    expect(audit).toHaveLength(2);
    expect(audit[1]!.event).toBe("transition:pending_confirm->rejected");
    expect(audit[1]!.reason).toBe("missing_field");
  });

  it("reject from draft works (defensive: scanner SPA may never have peeled)", async () => {
    store.insertSession({
      session_id: 700,
      total_len: 386,
      payload_fnv: 0xa1b2c3d4,
      sample_id: "LAB-DRAFT-REJ",
      device_sn: "R-5",
    });

    const res = await fetch(`${api.url}/api/reject`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: 700, operator: "复核员", reason: "manual_reject" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; status: string };
    expect(body.status).toBe("rejected");
    expect(store.getSession(700)?.status).toBe("rejected");
  });

  it("session detail endpoint returns status + audit trail", async () => {
    store.insertSession({
      session_id: 800,
      total_len: 386,
      payload_fnv: 0xa1b2c3d4,
      sample_id: "LAB-DETAIL",
      device_sn: "R-6",
    });
    store.setStatus(800, "pending_confirm", null);
    store.appendAudit({
      session_id: 800,
      event: "transition:draft->pending_confirm",
      payload_json: JSON.stringify({ operator: "复核员" }),
      occurred_at: new Date().toISOString(),
      operator: "复核员",
      reason: null,
    });

    const res = await fetch(`${api.url}/api/sessions/800`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      session: { session_id: number; status: string };
      audit: Array<{ event: string }>;
    };
    expect(body.session.session_id).toBe(800);
    expect(body.session.status).toBe("pending_confirm");
    expect(body.audit).toHaveLength(1);
    expect(body.audit[0]!.event).toBe("transition:draft->pending_confirm");
  });

  it("session detail returns 404 for unknown id", async () => {
    const res = await fetch(`${api.url}/api/sessions/99999`);
    expect(res.status).toBe(404);
  });

  it("reject returns 400 when operator is missing", async () => {
    store.insertSession({
      session_id: 900,
      total_len: 386,
      payload_fnv: 0xa1b2c3d4,
      sample_id: "LAB-X",
      device_sn: "R-7",
    });
    const res = await fetch(`${api.url}/api/reject`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: 900, operator: "", reason: "manual_reject" }),
    });
    expect(res.status).toBe(400);
  });
});