// smoke_main_path.spec.ts — end-to-end happy path.
//
// Pipeline:
//   1. Start LIS mock server on a free port.
//   2. Start the workstation API server pointed at the LIS mock.
//   3. Run `lab-qr-airgap encode` against tests/golden/sample.json → PNG dir.
//   4. Run `lab-qr-airgap scan --png-dir` → JSON with payloadB64 + payloadFnv.
//   5. POST /api/confirm with the scan result → expect ok:true + lis_sample_id.
//   6. GET /api/audit?limit=20 → expect the session_id to appear in events.
//   7. GET /sessions/:id on the LIS mock → expect status=lis_written.
//
// This is the same flow scripts/demo.sh runs from the shell, expressed as
// vitest assertions so it can run alongside the rest of the suite and
// surface failures with stack traces. demo.sh itself stays as the human
// entry point.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  REPO_ROOT,
  buildConfirmBody,
  ensureDir,
  pickFreePort,
  readJson,
  runCli,
  spawnDaemon,
  tmpDir,
  waitForHttp,
} from "./_smoke_helpers.js";

interface ScanJson {
  sessionId: number;
  totalLen: number;
  payloadFnv: number;
  payload_b64: string;
  seqRange: [number, number];
  framesDecoded: number;
  blocksSolved: number;
  k: number;
  blockLen: number;
  hashVerified: true;
}

interface ConfirmResp {
  ok: boolean;
  status: string;
  lis_sample_id?: string;
  session_id?: number;
  idempotent?: boolean;
  reason?: string;
  attempts?: number;
}

interface AuditResp {
  count: number;
  items: Array<{
    session_id: number;
    event: string;
    operator: string | null;
    reason: string | null;
    occurred_at: string;
  }>;
}

interface LisSession {
  session: {
    session_id: number;
    status: string;
    total_len: number;
    payload_fnv: number;
  };
  frames: Array<{
    seq: number;
    k: number;
    block_len: number;
    payload_fnv_raw: number;
    received_at: string;
  }>;
}

const SAMPLE = join(REPO_ROOT, "tests", "golden", "sample.json");

describe("smoke · main_path · end-to-end happy path", () => {
  let lisPort = 0;
  let apiPort = 0;
  let workDir = "";
  let pngDir = "";
  let scanJsonPath = "";
  let sqlitePath = "";
  let lisSqlitePath = "";

  let lis: Awaited<ReturnType<typeof spawnDaemon>> | undefined;
  let api: Awaited<ReturnType<typeof spawnDaemon>> | undefined;

  beforeAll(async () => {
    workDir = await mkdtemp(join(tmpdir(), "lab-qr-airgap-smoke-main-"));
    pngDir = join(workDir, "frames");
    scanJsonPath = join(workDir, "scan.json");
    sqlitePath = join(workDir, "airgap.sqlite");
    lisSqlitePath = join(workDir, "lis.sqlite");
    ensureDir(pngDir);

    lisPort = await pickFreePort();
    apiPort = await pickFreePort();

    // 1. LIS mock server (Task 8 + Task 24 audit endpoints).
    lis = spawnDaemon(
      ["src/lis/mock-server.ts", "mock-lis", "--port", String(lisPort), "--db-path", lisSqlitePath],
      { env: { LIS_MOCK_PORT: String(lisPort) } },
    );
    await waitForHttp(`http://127.0.0.1:${lisPort}/healthz`, 15_000);

    // 2. API server (Task 10 + Task 26 audit filtering).
    api = spawnDaemon(
      [
        "src/api/server.ts",
        "api",
        "--port",
        String(apiPort),
        "--db-path",
        sqlitePath,
        "--lis-base-url",
        `http://127.0.0.1:${lisPort}`,
        "--lis-bearer",
        "smoke-bearer",
      ],
      {
        env: {
          API_PORT: String(apiPort),
          SQLITE_PATH: sqlitePath,
          LIS_BASE_URL: `http://127.0.0.1:${lisPort}`,
          LIS_BEARER: "smoke-bearer",
        },
      },
    );
    await waitForHttp(`http://127.0.0.1:${apiPort}/api/healthz`, 15_000);
  }, 30_000);

  afterAll(async () => {
    // Kill daemons before removing sqlite files so better-sqlite3 doesn't
    // hit "database is locked" on WAL shutdown.
    await api?.kill();
    await lis?.kill();
    if (workDir) {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("encode → scan → confirm → audit one-shot happy path", async () => {
    // 3. encode → PNG frames (use a fixed sessionId so the smoke run is
    // deterministic across re-runs).
    const sessionId = 1;
    const encodeRes = await runCli([
      "src/encoder/cli.ts",
      "encode",
      "--in",
      SAMPLE,
      "--out",
      `png:${pngDir}`,
      "--session-id",
      String(sessionId),
      "--ecc",
      "L",
      "--fps",
      "120",
      "--stop-after",
      "12",
      "--bytes-per-frame",
      "512",
    ]);
    expect(encodeRes.code, encodeRes.stderr || encodeRes.stdout).toBe(0);
    expect(encodeRes.stdout).toMatch(/wrote \d+ frames/);

    // 4. scan → payload + fnv
    const scanRes = await runCli([
      "src/scanner/cli.ts",
      "scan",
      "--png-dir",
      pngDir,
      "--out-json",
      scanJsonPath,
    ]);
    expect(scanRes.code, scanRes.stderr || scanRes.stdout).toBe(0);
    const scan = JSON.parse(await readFile(scanJsonPath, "utf8")) as ScanJson;
    expect(scan.hashVerified).toBe(true);
    expect(scan.sessionId).toBe(sessionId);
    expect(scan.framesDecoded).toBeGreaterThan(0);

    // 5. confirm → LIS write
    const confirmBody = buildConfirmBody({
      sessionId: scan.sessionId,
      operator: "smoke-tester",
      payloadB64: scan.payload_b64,
      payloadFnv: scan.payloadFnv,
      seqRange: scan.seqRange,
      totalLen: scan.totalLen,
    });
    const confirmRes = await fetch(`http://127.0.0.1:${apiPort}/api/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: confirmBody,
    });
    const confirm = await readJson<ConfirmResp>(confirmRes);
    expect(confirm.ok, JSON.stringify(confirm)).toBe(true);
    expect(confirm.status).toBe("lis_written");
    expect(confirm.lis_sample_id).toMatch(/^LIS-/);

    // 6. audit row exists for the session
    const auditRes = await fetch(`http://127.0.0.1:${apiPort}/api/audit?limit=50`);
    const audit = await readJson<AuditResp>(auditRes);
    const sessionEvents = audit.items.filter((e) => e.session_id === sessionId);
    expect(sessionEvents.length).toBeGreaterThan(0);
    expect(sessionEvents.map((e) => e.event)).toContain("transition:draft->pending_confirm");
    expect(sessionEvents.map((e) => e.event)).toContain("transition:pending_confirm->lis_written");

    // 7. LIS mock reflects the write
    const lisRes = await fetch(`http://127.0.0.1:${lisPort}/sessions/${sessionId}`);
    const lisJson = await readJson<LisSession>(lisRes);
    expect(lisJson.session).toBeDefined();
    expect(lisJson.session.status).toBe("lis_written");
    expect(lisJson.session.session_id).toBe(sessionId);
    expect(lisJson.frames.length).toBeGreaterThan(0);
    expect(lisJson.frames[0]!.block_len).toBeGreaterThan(0);
  }, 120_000);
});

// Silence vitest's no-test-found warning for an empty describe when this
// file is filtered out via CLI. (Not strictly required but cheap.)
const _anchor = tmpDir;
void _anchor;
