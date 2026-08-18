// Circuit breaker tests — verify the breaker trips on consecutive
// failures, rejects calls fast while open, and recovers via a half-open
// probe after the cool-off window.
//
// The breaker is driven via a controllable clock (`now`) so the test
// stays fast and deterministic. Five failures (the default threshold)
// should trip the breaker; the next call should reject without touching
// the wire; after 30s a half-open probe is allowed; success closes the
// breaker.

import { describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import {
  CircuitBreaker,
  CircuitOpenError,
} from "../../src/lis/circuit_breaker.js";
import { lisImport, LisImportError } from "../../src/lis/client.js";
import type { LisImportBody } from "../../src/lis/types.js";

const VALID_BODY: LisImportBody = {
  received_at: "2026-08-19T00:00:00Z",
  session_id: 5151,
  seq_range: [0, 7],
  payload_fnv: 0xdeadbeef,
  operator: "张技师",
  payload_b64: Buffer.from('{"sample_id":"LAB-X"}').toString("base64"),
};

describe("CircuitBreaker (state machine)", () => {
  it("starts closed and lets the first call through", () => {
    const cb = new CircuitBreaker({ threshold: 5, openMs: 30_000 });
    expect(cb.getState()).toBe("closed");
    expect(cb.tryAcquire()).toBe(true);
    expect(cb.getFailures()).toBe(0);
  });

  it("trips open after threshold consecutive failures", () => {
    const cb = new CircuitBreaker({ threshold: 5, openMs: 30_000 });
    for (let i = 0; i < 5; i++) cb.recordFailure();
    expect(cb.getState()).toBe("open");
  });

  it("rejects calls with CircuitOpenError when open", () => {
    const cb = new CircuitBreaker({ threshold: 5, openMs: 30_000, now: () => 1_000_000 });
    for (let i = 0; i < 5; i++) cb.recordFailure();
    expect(() => cb.tryAcquire()).toThrow(CircuitOpenError);
    try {
      cb.tryAcquire();
    } catch (e) {
      const err = e as CircuitOpenError;
      expect(err.retryAfterMs).toBe(30_000);
      expect(err.failures).toBe(5);
    }
  });

  it("resets failure count on success and closes the breaker", () => {
    const cb = new CircuitBreaker({ threshold: 5, openMs: 30_000 });
    for (let i = 0; i < 4; i++) cb.recordFailure();
    expect(cb.getState()).toBe("closed");
    cb.recordSuccess();
    expect(cb.getState()).toBe("closed");
    expect(cb.getFailures()).toBe(0);
    for (let i = 0; i < 4; i++) cb.recordFailure();
    expect(cb.getState()).toBe("closed"); // 4 < 5, still closed
  });

  it("transitions open → half-open after openMs elapses", () => {
    let now = 1_000_000;
    const cb = new CircuitBreaker({ threshold: 5, openMs: 30_000, now: () => now });
    for (let i = 0; i < 5; i++) cb.recordFailure();
    expect(cb.getState()).toBe("open");
    now += 29_999;
    expect(cb.getState()).toBe("open");
    now += 1;
    expect(cb.getState()).toBe("half-open");
    expect(cb.tryAcquire()).toBe(true); // half-open probe allowed
  });

  it("re-opens on half-open failure and re-arms the cool-off", () => {
    let now = 1_000_000;
    const cb = new CircuitBreaker({ threshold: 5, openMs: 30_000, now: () => now });
    for (let i = 0; i < 5; i++) cb.recordFailure();
    now += 30_000;
    expect(cb.getState()).toBe("half-open");
    cb.tryAcquire(); // consume the probe
    cb.recordFailure(); // probe failed
    expect(cb.getState()).toBe("open");
    expect(cb.timeUntilHalfOpen()).toBe(30_000);
  });

  it("closes the breaker when half-open probe succeeds", () => {
    let now = 1_000_000;
    const cb = new CircuitBreaker({ threshold: 5, openMs: 30_000, now: () => now });
    for (let i = 0; i < 5; i++) cb.recordFailure();
    now += 30_000;
    expect(cb.getState()).toBe("half-open");
    cb.tryAcquire();
    cb.recordSuccess();
    expect(cb.getState()).toBe("closed");
    expect(cb.getFailures()).toBe(0);
  });

  it("timeUntilHalfOpen counts down monotonically", () => {
    let now = 1_000_000;
    const cb = new CircuitBreaker({ threshold: 1, openMs: 30_000, now: () => now });
    cb.recordFailure();
    expect(cb.timeUntilHalfOpen()).toBe(30_000);
    now += 10_000;
    expect(cb.timeUntilHalfOpen()).toBe(20_000);
    now += 25_000;
    expect(cb.timeUntilHalfOpen()).toBe(0);
  });

  it("reset() forces closed", () => {
    const cb = new CircuitBreaker({ threshold: 5 });
    for (let i = 0; i < 5; i++) cb.recordFailure();
    cb.reset();
    expect(cb.getState()).toBe("closed");
    expect(cb.getFailures()).toBe(0);
  });
});

describe("lisImport + circuit breaker integration", () => {
  it("trips the breaker after 5 consecutive 5xx and rejects the 6th call", async () => {
    // 5 calls of MAX_ATTEMPTS=3 each → 5 × 3 = 15 failures recorded
    // into the breaker. Threshold=5 means the breaker is open after the
    // second call (3 failures already). The 6th call should be rejected
    // by tryAcquire() without touching the wire.
    let callCount = 0;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      callCount++;
      void (async () => {
        for await (const _ of req);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "boom" }));
      })();
    });
    await listen(server, 7300);
    const url = `http://127.0.0.1:${server.address()!.port}`;

    const breaker = new CircuitBreaker({ threshold: 5, openMs: 30_000 });
    try {
      // Exhaust attempts to fill the breaker.
      for (let i = 0; i < 2; i++) {
        try {
          await lisImport(VALID_BODY, {
            baseUrl: url,
            maxAttempts: 3,
            backoffMs: [1, 1, 1],
            sleeper: async () => undefined,
            circuitBreaker: breaker,
          });
        } catch (e) {
          expect(e).toBeInstanceOf(LisImportError);
          expect((e as LisImportError).category).toBe("retry_exhausted");
        }
      }
      expect(breaker.getState()).toBe("open");
      // 6th call rejected by the breaker before any HTTP I/O.
      const callsBefore = callCount;
      let caught: unknown;
      try {
        await lisImport(VALID_BODY, {
          baseUrl: url,
          maxAttempts: 3,
          backoffMs: [1, 1, 1],
          sleeper: async () => undefined,
          circuitBreaker: breaker,
        });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(CircuitOpenError);
      expect(callCount).toBe(callsBefore); // no I/O happened
    } finally {
      await close(server);
    }
  });

  it("4xx counts as a failure and contributes to the breaker", async () => {
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      void (async () => {
        for await (const _ of req);
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "bad request" }));
      })();
    });
    await listen(server, 7301);
    const url = `http://127.0.0.1:${server.address()!.port}`;

    const breaker = new CircuitBreaker({ threshold: 5, openMs: 30_000 });
    try {
      for (let i = 0; i < 5; i++) {
        try {
          await lisImport(VALID_BODY, {
            baseUrl: url,
            maxAttempts: 1,
            sleeper: async () => undefined,
            circuitBreaker: breaker,
          });
        } catch (e) {
          // 4xx → LisImportError(http_4xx)
          expect(e).toBeInstanceOf(LisImportError);
        }
      }
      expect(breaker.getState()).toBe("open");
      let caught: unknown;
      try {
        await lisImport(VALID_BODY, {
          baseUrl: url,
          maxAttempts: 1,
          sleeper: async () => undefined,
          circuitBreaker: breaker,
        });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(CircuitOpenError);
    } finally {
      await close(server);
    }
  });

  it("half-open probe success closes the breaker", async () => {
    let now = 1_000_000;
    let mode: "fail" | "ok" = "fail";
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      void (async () => {
        for await (const _ of req);
        if (mode === "fail") {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "boom" }));
        } else {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ ok: true, lis_sample_id: "LIS-RECOVER-1" }),
          );
        }
      })();
    });
    await listen(server, 7302);
    const url = `http://127.0.0.1:${server.address()!.port}`;

    const breaker = new CircuitBreaker({
      threshold: 5,
      openMs: 30_000,
      now: () => now,
    });
    try {
      // Trip the breaker.
      for (let i = 0; i < 2; i++) {
        try {
          await lisImport(VALID_BODY, {
            baseUrl: url,
            maxAttempts: 3,
            backoffMs: [1, 1, 1],
            sleeper: async () => undefined,
            circuitBreaker: breaker,
          });
        } catch {
          // expected
        }
      }
      expect(breaker.getState()).toBe("open");

      // Advance clock past cool-off.
      now += 30_000;
      mode = "ok";

      const res = await lisImport(VALID_BODY, {
        baseUrl: url,
        maxAttempts: 1,
        sleeper: async () => undefined,
        circuitBreaker: breaker,
      });
      expect(res.lis_sample_id).toBe("LIS-RECOVER-1");
      expect(breaker.getState()).toBe("closed");
    } finally {
      await close(server);
    }
  });

  it("half-open probe failure re-opens for another cool-off", async () => {
    let now = 1_000_000;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      void (async () => {
        for await (const _ of req);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "still broken" }));
      })();
    });
    await listen(server, 7303);
    const url = `http://127.0.0.1:${server.address()!.port}`;

    const breaker = new CircuitBreaker({
      threshold: 5,
      openMs: 30_000,
      now: () => now,
    });
    try {
      for (let i = 0; i < 2; i++) {
        try {
          await lisImport(VALID_BODY, {
            baseUrl: url,
            maxAttempts: 3,
            backoffMs: [1, 1, 1],
            sleeper: async () => undefined,
            circuitBreaker: breaker,
          });
        } catch {
          // expected
        }
      }
      expect(breaker.getState()).toBe("open");
      now += 30_000;
      expect(breaker.getState()).toBe("half-open");

      let caught: unknown;
      try {
        await lisImport(VALID_BODY, {
          baseUrl: url,
          maxAttempts: 1,
          sleeper: async () => undefined,
          circuitBreaker: breaker,
        });
      } catch (e) {
        caught = e;
      }
      // The half-open probe fails → either LisImportError (5xx) or
      // CircuitOpenError (if breaker is now re-open). Either is OK as
      // long as the breaker is open again.
      expect(caught).toBeDefined();
      expect(breaker.getState()).toBe("open");
    } finally {
      await close(server);
    }
  });
});

function listen(server: import("node:http").Server, port: number): Promise<void> {
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => resolve());
  });
}

function close(server: import("node:http").Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}
