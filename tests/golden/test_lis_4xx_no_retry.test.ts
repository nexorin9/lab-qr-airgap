// 4xx no-retry + 5xx bounded retry tests for the LIS client.
//
// These are the policy tests for the failure handling introduced in
// Task 8 (timeout + backoff + 4xx-no-retry) and consolidated in
// Task 23 (circuit breaker + audit classifier). The contract under
// test:
//
//   - 4xx (400, 401, 422, 403) → NEVER retried; attempts == 1
//   - 5xx (500, 502, 503, 504) → retried up to MAX_ATTEMPTS-1 times
//   - 5xx exhaustion → LisImportError(retry_exhausted)
//   - 4xx → LisImportError(http_4xx)
//
// Each scenario uses a flaky server that records the call count so the
// test can assert "the client gave up after N attempts" without
// depending on the breaker's state.

import { describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import {
  BACKOFF_MS,
  LisImportError,
  MAX_ATTEMPTS,
  lisImport,
} from "../../src/lis/client.js";
import { CircuitBreaker } from "../../src/lis/circuit_breaker.js";
import type { LisImportBody } from "../../src/lis/types.js";

const VALID_BODY: LisImportBody = {
  received_at: "2026-08-19T00:00:00Z",
  session_id: 6262,
  seq_range: [0, 7],
  payload_fnv: 0xfeedface,
  operator: "李医师",
  payload_b64: Buffer.from('{"sample_id":"LAB-Y"}').toString("base64"),
};

interface FlakyHandle {
  url: string;
  calls: number;
  close: () => Promise<void>;
}

async function startServer(
  port: number,
  responses: Array<{ status: number; body?: string }>,
): Promise<FlakyHandle> {
  let cursor = 0;
  const calls: number[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const next = responses[cursor] ?? { status: 500 };
      cursor++;
      calls.push(next.status);
      for await (const _ of req);
      const text = next.body ?? JSON.stringify({ ok: false, error: `synth ${next.status}` });
      res.writeHead(next.status, {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(text),
      });
      res.end(text);
    })();
  });
  await new Promise<void>((resolve) =>
    server.listen(port, "127.0.0.1", () => resolve()),
  );
  return {
    url: `http://127.0.0.1:${port}`,
    get calls() {
      return calls.length;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

describe("lisImport — 4xx never retries", () => {
  const STATUSES = [400, 401, 403, 422];

  for (const status of STATUSES) {
    it(`status ${status} → exactly 1 attempt, throws http_4xx`, async () => {
      const srv = await startServer(7400 + status, [
        { status, body: JSON.stringify({ ok: false, error: "rejected" }) },
        { status: 200, body: JSON.stringify({ ok: true, lis_sample_id: "SHOULD-NOT-RUN" }) },
      ]);
      try {
        let caught: unknown;
        try {
          await lisImport(VALID_BODY, {
            baseUrl: srv.url,
            maxAttempts: MAX_ATTEMPTS,
            backoffMs: [1, 1, 1],
            sleeper: async () => undefined,
            circuitBreaker: new CircuitBreaker({ threshold: 100 }), // isolate
          });
        } catch (e) {
          caught = e;
        }
        expect(caught).toBeInstanceOf(LisImportError);
        const err = caught as LisImportError;
        expect(err.category).toBe("http_4xx");
        expect(err.httpStatus).toBe(status);
        expect(err.attempts).toBe(1);
        expect(srv.calls).toBe(1);
      } finally {
        await srv.close();
      }
    });
  }

  it("does not sleep between 4xx attempts (no backoff)", async () => {
    const srv = await startServer(7450, [
      { status: 401 },
    ]);
    const sleeps: number[] = [];
    try {
      await lisImport(VALID_BODY, {
        baseUrl: srv.url,
        maxAttempts: MAX_ATTEMPTS,
        backoffMs: [7, 7, 7],
        sleeper: async (ms) => {
          sleeps.push(ms);
        },
        circuitBreaker: new CircuitBreaker({ threshold: 100 }),
      }).catch(() => undefined);
      expect(sleeps).toEqual([]);
    } finally {
      await srv.close();
    }
  });
});

describe("lisImport — 5xx bounded retry", () => {
  it("500 → retries up to MAX_ATTEMPTS, then retry_exhausted", async () => {
    const srv = await startServer(7460, [
      { status: 500 },
      { status: 500 },
      { status: 500 },
    ]);
    const sleeps: number[] = [];
    try {
      let caught: unknown;
      try {
        await lisImport(VALID_BODY, {
          baseUrl: srv.url,
          maxAttempts: MAX_ATTEMPTS,
          backoffMs: [3, 5, 9],
          sleeper: async (ms) => {
            sleeps.push(ms);
          },
          circuitBreaker: new CircuitBreaker({ threshold: 100 }),
        });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(LisImportError);
      const err = caught as LisImportError;
      expect(err.category).toBe("retry_exhausted");
      expect(err.attempts).toBe(MAX_ATTEMPTS);
      expect(srv.calls).toBe(MAX_ATTEMPTS);
      // backoff after attempts 1 and 2 (3rd failure propagates immediately)
      expect(sleeps).toEqual([3, 5]);
    } finally {
      await srv.close();
    }
  });

  it("honours BACKOFF_MS default schedule when backoffMs not overridden", async () => {
    const srv = await startServer(7461, [
      { status: 502 },
      { status: 502 },
      { status: 502 },
    ]);
    const sleeps: number[] = [];
    try {
      await lisImport(VALID_BODY, {
        baseUrl: srv.url,
        maxAttempts: MAX_ATTEMPTS,
        sleeper: async (ms) => {
          sleeps.push(ms);
        },
        circuitBreaker: new CircuitBreaker({ threshold: 100 }),
      }).catch(() => undefined);
      expect(sleeps).toEqual([BACKOFF_MS[0], BACKOFF_MS[1]]);
    } finally {
      await srv.close();
    }
  });

  it("recovers on the second attempt (transient 5xx)", async () => {
    const srv = await startServer(7462, [
      { status: 503 },
      { status: 200, body: JSON.stringify({ ok: true, lis_sample_id: "LIS-RECOVER-2" }) },
    ]);
    try {
      const res = await lisImport(VALID_BODY, {
        baseUrl: srv.url,
        maxAttempts: MAX_ATTEMPTS,
        backoffMs: [1, 1, 1],
        sleeper: async () => undefined,
        circuitBreaker: new CircuitBreaker({ threshold: 100 }),
      });
      expect(res.ok).toBe(true);
      expect(res.lis_sample_id).toBe("LIS-RECOVER-2");
      expect(srv.calls).toBe(2);
    } finally {
      await srv.close();
    }
  });

  it("502 default 3 attempts → retry_exhausted on the 3rd 5xx", async () => {
    const srv = await startServer(7463, [
      { status: 502 },
      { status: 502 },
      { status: 502 },
    ]);
    try {
      let caught: unknown;
      try {
        await lisImport(VALID_BODY, {
          baseUrl: srv.url,
          maxAttempts: MAX_ATTEMPTS,
          backoffMs: [1, 1, 1],
          sleeper: async () => undefined,
          circuitBreaker: new CircuitBreaker({ threshold: 100 }),
        });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(LisImportError);
      const err = caught as LisImportError;
      expect(err.category).toBe("retry_exhausted");
      expect(err.httpStatus).toBe(502);
      expect(err.attempts).toBe(MAX_ATTEMPTS);
    } finally {
      await srv.close();
    }
  });
});

describe("lisImport — 4xx vs 5xx discrimination", () => {
  it("404 is treated as 4xx (no retry)", async () => {
    const srv = await startServer(7470, [
      { status: 404 },
      { status: 200, body: JSON.stringify({ ok: true, lis_sample_id: "NOPE" }) },
    ]);
    const sleeps: number[] = [];
    try {
      let caught: unknown;
      try {
        await lisImport(VALID_BODY, {
          baseUrl: srv.url,
          maxAttempts: MAX_ATTEMPTS,
          backoffMs: [1, 1, 1],
          sleeper: async (ms) => {
            sleeps.push(ms);
          },
          circuitBreaker: new CircuitBreaker({ threshold: 100 }),
        });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(LisImportError);
      expect((caught as LisImportError).category).toBe("http_4xx");
      expect(srv.calls).toBe(1);
      expect(sleeps).toEqual([]);
    } finally {
      await srv.close();
    }
  });

  it("parse_error on 2xx body is reported as parse_error and not retried", async () => {
    const srv = await startServer(7471, [
      { status: 200, body: "not-json" },
      { status: 200, body: JSON.stringify({ ok: true, lis_sample_id: "LIS-LATE" }) },
    ]);
    const sleeps: number[] = [];
    try {
      let caught: unknown;
      try {
        await lisImport(VALID_BODY, {
          baseUrl: srv.url,
          maxAttempts: MAX_ATTEMPTS,
          backoffMs: [1, 1, 1],
          sleeper: async (ms) => {
            sleeps.push(ms);
          },
          circuitBreaker: new CircuitBreaker({ threshold: 100 }),
        });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(LisImportError);
      expect((caught as LisImportError).category).toBe("parse_error");
      expect(srv.calls).toBe(1);
    } finally {
      await srv.close();
    }
  });
});
