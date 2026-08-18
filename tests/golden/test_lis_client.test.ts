// LIS client + mock substitute integration test.
//
// Covers three scenarios that are the contract for the rest of the
// product:
//   1. happy path — POST returns 200 → lisImport resolves
//   2. permanent failure — 500 three times → LisImportError(retry_exhausted)
//   3. transient recovery — 500, 200 → resolves on the second attempt
//
// The mock server is started on a random port via 127.0.0.1 to avoid
// colliding with anything else running on the default 7100.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BACKOFF_MS,
  LisImportError,
  MAX_ATTEMPTS,
  lisImport,
} from "../../src/lis/client.js";
import { startMockServer, type MockServerHandle } from "../../src/lis/mock-server.js";
import type { LisImportBody } from "../../src/lis/types.js";

const VALID_BODY: LisImportBody = {
  received_at: "2026-08-19T00:00:00Z",
  session_id: 4242,
  seq_range: [0, 7],
  payload_fnv: 0x12345678,
  operator: "张技师",
  device_sn: "BC-6800-A07",
  sample_id: "LAB2024081500123",
  payload_b64: Buffer.from('{"sample_id":"LAB2024081500123"}').toString("base64"),
};

describe("LIS client + mock substitute", () => {
  let mock: MockServerHandle;
  let tmpDb: string;

  beforeAll(async () => {
    tmpDb = join(tmpdir(), `lab-qr-airgap-lis-${Date.now()}.sqlite`);
    mock = await startMockServer({
      port: 7181,
      dbPath: tmpDb,
      logger: () => undefined, // silence during tests
    });
  });

  afterAll(async () => {
    await mock.close();
    await rm(tmpDb, { force: true });
  });

  it("happy path: returns lis_sample_id and lands the session in SQLite", async () => {
    const res = await lisImport(VALID_BODY, {
      baseUrl: mock.url,
      bearer: "test-bearer",
      maxAttempts: 1,
      sleeper: async () => undefined, // skip backoff
    });
    expect(res.ok).toBe(true);
    expect(res.lis_sample_id).toMatch(/^LIS-4242-/);

    const detail = await fetchJson<{ session: { session_id: number; status: string }; frames: unknown[] }>(
      `${mock.url}/sessions/4242`,
    );
    expect(detail.session.session_id).toBe(4242);
    expect(detail.session.status).toBe("lis_written");
    expect(detail.frames.length).toBe(8);
  });

  it("retries up to MAX_ATTEMPTS on 5xx then throws retry_exhausted", async () => {
    const flaky = await startFlakyServer({
      responses: [
        { status: 500 },
        { status: 500 },
        { status: 500 },
      ],
    });
    try {
      const sleeps: number[] = [];
      let caught: unknown;
      try {
        await lisImport(VALID_BODY, {
          baseUrl: flaky.url,
          maxAttempts: MAX_ATTEMPTS,
          backoffMs: [5, 5, 5], // tiny sleeps for speed
          sleeper: async (ms) => {
            sleeps.push(ms);
          },
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(LisImportError);
      const e = caught as LisImportError;
      expect(e.category).toBe("retry_exhausted");
      expect(e.attempts).toBe(MAX_ATTEMPTS);
      expect(e.httpStatus).toBe(500);
      // We sleep after attempts 1 and 2 (third failure propagates).
      expect(sleeps).toEqual([5, 5]);
    } finally {
      await flaky.close();
    }
  });

  it("recovers when second attempt succeeds (transient 5xx)", async () => {
    const flaky = await startFlakyServer({
      responses: [
        { status: 500 },
        { status: 200, body: JSON.stringify({ ok: true, lis_sample_id: "LIS-RECOVER-1" }) },
      ],
    });
    try {
      const res = await lisImport(VALID_BODY, {
        baseUrl: flaky.url,
        maxAttempts: MAX_ATTEMPTS,
        backoffMs: [1, 1, 1],
        sleeper: async () => undefined,
      });
      expect(res.ok).toBe(true);
      expect(res.lis_sample_id).toBe("LIS-RECOVER-1");
    } finally {
      await flaky.close();
    }
  });

  it("never retries 4xx (client errors are permanent)", async () => {
    const flaky = await startFlakyServer({
      responses: [
        { status: 400, body: JSON.stringify({ ok: false, error: "bad request" }) },
        { status: 200, body: JSON.stringify({ ok: true, lis_sample_id: "LIS-SHOULD-NOT-RUN" }) },
      ],
    });
    try {
      let caught: unknown;
      try {
        await lisImport(VALID_BODY, {
          baseUrl: flaky.url,
          maxAttempts: MAX_ATTEMPTS,
          backoffMs: [1, 1, 1],
          sleeper: async () => undefined,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(LisImportError);
      const e = caught as LisImportError;
      expect(e.category).toBe("http_4xx");
      expect(e.httpStatus).toBe(400);
      expect(e.attempts).toBe(1);
    } finally {
      await flaky.close();
    }
  });

  it("exposes audit + stats endpoints on the mock substitute", async () => {
    // Seed two more sessions so the audit/stats have multiple rows.
    for (const id of [7777, 8888]) {
      await lisImport({ ...VALID_BODY, session_id: id }, {
        baseUrl: mock.url,
        bearer: "test-bearer",
        maxAttempts: 1,
        sleeper: async () => undefined,
      });
    }
    const audit = await fetchJson<{ count: number; items: Array<{ event: string }> }>(
      `${mock.url}/audit?limit=20`,
    );
    expect(audit.count).toBeGreaterThanOrEqual(3);
    expect(audit.items.every((row) => row.event === "lis_written")).toBe(true);

    const stats = await fetchJson<{ total: number; by_status: Record<string, number> }>(
      `${mock.url}/stats`,
    );
    expect(stats.total).toBeGreaterThanOrEqual(3);
    expect(stats.by_status.lis_written).toBeGreaterThanOrEqual(3);
  });
});

interface FlakyResponse {
  status: number;
  body?: string;
}

interface FlakyHandle {
  url: string;
  close: () => Promise<void>;
}

async function startFlakyServer(opts: { responses: FlakyResponse[] }): Promise<FlakyHandle> {
  const port = 7200 + Math.floor(Math.random() * 200);
  let cursor = 0;
  const calls: number[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const next = opts.responses[cursor] ?? { status: 500 };
      cursor++;
      calls.push(next.status);
      // Drain body so the client doesn't see a hanging connection.
      for await (const _ of req);
      const text = next.body ?? JSON.stringify({ ok: false, error: `flaky ${next.status}` });
      res.writeHead(next.status, {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(text),
      });
      res.end(text);
    })();
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", () => resolve()));
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`unexpected status ${res.status} from ${url}`);
  }
  return (await res.json()) as T;
}

// Reference BACKOFF_MS to silence unused-import lint when only re-exported.
void BACKOFF_MS;