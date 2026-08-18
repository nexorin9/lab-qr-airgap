// Tests for GET /sessions/:id on the LIS mock substitute.
//
// Contract:
//   - existing sessionId → 200 with { session, frames[] } (frames JOINed
//     in ASC seq order)
//   - non-existing sessionId → 404 with { ok:false, error:"session_not_found" }
//   - malformed sessionId (non-digits in URL path) → matched by the router
//     regex /^\/sessions\/(\d+)$/ so falls through to 404 "not_found"

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startMockServer, type MockServerHandle } from "../../src/lis/mock-server.js";
import { lisImport } from "../../src/lis/client.js";
import type { LisImportBody } from "../../src/lis/types.js";

const BODY: LisImportBody = {
  received_at: "2026-08-19T12:00:00Z",
  session_id: 5050,
  seq_range: [0, 5],
  payload_fnv: 0xfedcba98,
  operator: "张技师",
  device_sn: "BC-6800-A07",
  sample_id: "LAB2024081500999",
  payload_b64: Buffer.from('{"sample_id":"LAB2024081500999"}').toString("base64"),
};

describe("LIS mock GET /sessions/:id", () => {
  let mock: MockServerHandle;
  let tmpDb: string;

  beforeAll(async () => {
    tmpDb = join(tmpdir(), `lab-qr-airgap-sess-${Date.now()}.sqlite`);
    mock = await startMockServer({
      port: 7183,
      dbPath: tmpDb,
      logger: () => undefined,
    });
    await lisImport(BODY, {
      baseUrl: mock.url,
      bearer: "test-bearer",
      maxAttempts: 1,
      sleeper: async () => undefined,
    });
  });

  afterAll(async () => {
    await mock.close();
    await rm(tmpDb, { force: true });
  });

  it("returns session + frames for existing sessionId", async () => {
    const detail = await fetchJson<{
      session: { session_id: number; status: string; operator: string | null; sample_id: string | null };
      frames: Array<{ session_id: number; seq: number; k: number; block_len: number; payload_fnv_raw: number }>;
    }>(`${mock.url}/sessions/5050`);

    expect(detail.session.session_id).toBe(5050);
    expect(detail.session.status).toBe("lis_written");
    expect(detail.session.operator).toBe("张技师");
    expect(detail.session.sample_id).toBe("LAB2024081500999");

    // seq_range was [0,5] → 6 frames synthesized by mock.
    expect(detail.frames.length).toBe(6);
    // ASC ordering guaranteed by ORDER BY seq ASC in mock-server.ts.
    for (let i = 1; i < detail.frames.length; i++) {
      expect(detail.frames[i - 1].seq).toBeLessThan(detail.frames[i].seq);
    }
    // All frames belong to this session.
    expect(detail.frames.every((f) => f.session_id === 5050)).toBe(true);
    // k values should all equal (seqTo - seqFrom + 1) = 6.
    expect(detail.frames.every((f) => f.k === 6)).toBe(true);
    // payload_fnv_raw mirrors the header.
    expect(detail.frames.every((f) => f.payload_fnv_raw === 0xfedcba98)).toBe(true);
  });

  it("returns 404 with session_not_found for unknown sessionId", async () => {
    const res = await fetch(`${mock.url}/sessions/999999`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { ok: false; error: string; session_id: number };
    expect(body.ok).toBe(false);
    expect(body.error).toBe("session_not_found");
    expect(body.session_id).toBe(999999);
  });

  it("returns 404 for malformed sessionId (non-numeric path segment)", async () => {
    // The router regex /^\/sessions\/(\d+)$/ rejects non-digits, so this
    // hits the catch-all 404 with error="not_found".
    const res = await fetch(`${mock.url}/sessions/abc`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { ok: false; error: string; path: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe("not_found");
  });
});

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`unexpected status ${res.status} from ${url}`);
  }
  return (await res.json()) as T;
}
