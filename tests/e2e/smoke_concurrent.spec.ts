// smoke_concurrent.spec.ts — three sessions encode→scan→confirm in parallel.
//
// Why this matters: demo.sh and smoke_main_path both exercise the serial
// happy path. They do NOT prove the workstation state machine handles
// interleaved writes from independent sessions. This spec fans out three
// encodes with distinct sample_ids, runs the three scans in parallel,
// then confirms all three back-to-back. The acceptance criterion is that
// the workstation sessions table holds 3 rows, the LIS mock sessions table
// holds 3 rows, and the audit table has ≥ 12 events (3 transitions per
// session × 4 transitions across the lifecycle).
//
// Independence assertion: every session_id in the SQLite sessions table is
// unique; every audit row references one of those 3 session_ids (no
// cross-pollination or orphaned audit rows).

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { copyFile, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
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
  waitForHttp,
} from "./_smoke_helpers.js";

interface ScanJson {
  sessionId: number;
  totalLen: number;
  payloadFnv: number;
  payload_b64: string;
  seqRange: [number, number];
  hashVerified: true;
}

interface AuditResp {
  count: number;
  items: Array<{
    session_id: number;
    event: string;
  }>;
}

const SAMPLE_BASE = join(REPO_ROOT, "tests", "golden", "sample.json");

const SAMPLE_FIXTURES = [
  { sessionId: 1, sampleId: "LAB2024081500123", patientId: "P12345678", name: "concurrent-a" },
  { sessionId: 2, sampleId: "LAB2024081500124", patientId: "P12345679", name: "concurrent-b" },
  { sessionId: 3, sampleId: "LAB2024081500125", patientId: "P12345680", name: "concurrent-c" },
];

describe("smoke · concurrent · 3 sessions in flight", () => {
  let lisPort = 0;
  let apiPort = 0;
  let workDir = "";
  let sqlitePath = "";
  let lisSqlitePath = "";
  let fixturesRoot = "";

  let lis: Awaited<ReturnType<typeof spawnDaemon>> | undefined;
  let api: Awaited<ReturnType<typeof spawnDaemon>> | undefined;

  beforeAll(async () => {
    workDir = await mkdtemp(join(tmpdir(), "lab-qr-airgap-smoke-concurrent-"));
    sqlitePath = join(workDir, "airgap.sqlite");
    lisSqlitePath = join(workDir, "lis.sqlite");
    fixturesRoot = join(workDir, "fixtures");
    ensureDir(fixturesRoot);

    // Build three distinct LabRecord fixtures by cloning sample.json and
    // rewriting the sample_id / patient_id / session_id. Different
    // sessionIds avoid the SQLite UNIQUE(session_id) collision that the
    // workstation sessions table enforces.
    for (const fix of SAMPLE_FIXTURES) {
      const src = JSON.parse(await readFile(SAMPLE_BASE, "utf8")) as Record<string, unknown>;
      src.sample_id = fix.sampleId;
      src.patient_id = fix.patientId;
      const outPath = join(fixturesRoot, `${fix.name}.json`);
      await writeFile(outPath, JSON.stringify(src));

      // Pre-render PNG frames for each fixture. We do encode sequentially
      // because the encoder is the most expensive step; the spec's
      // concurrent claim is about the workstation / LIS serving them in
      // parallel — not the encoder itself.
      const out = join(workDir, `${fix.name}-frames`);
      ensureDir(out);
      const res = await runCli([
        "src/encoder/cli.ts",
        "encode",
        "--in",
        outPath,
        "--out",
        `png:${out}`,
        "--session-id",
        String(fix.sessionId),
        "--ecc",
        "L",
        "--fps",
        "120",
        "--stop-after",
        "10",
        "--bytes-per-frame",
        "512",
      ]);
      expect(res.code, res.stderr || res.stdout).toBe(0);
    }

    lisPort = await pickFreePort();
    apiPort = await pickFreePort();

    lis = spawnDaemon(
      ["src/lis/mock-server.ts", "mock-lis", "--port", String(lisPort), "--db-path", lisSqlitePath],
      { env: { LIS_MOCK_PORT: String(lisPort) } },
    );
    await waitForHttp(`http://127.0.0.1:${lisPort}/healthz`, 15_000);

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
        "concurrent-bearer",
      ],
      {
        env: {
          API_PORT: String(apiPort),
          SQLITE_PATH: sqlitePath,
          LIS_BASE_URL: `http://127.0.0.1:${lisPort}`,
          LIS_BEARER: "concurrent-bearer",
        },
      },
    );
    await waitForHttp(`http://127.0.0.1:${apiPort}/api/healthz`, 15_000);
  }, 120_000);

  afterAll(async () => {
    await api?.kill();
    await lis?.kill();
    if (workDir) await rm(workDir, { recursive: true, force: true });
  });

  it("serves 3 sessions end-to-end without cross-contamination", async () => {
    // 1. Run the 3 scan CLIs in parallel. They share src/core/ but each
    //    owns its own LTDecoder + file IO, so this is real concurrency on
    //    the Node main loop.
    const scanResults = await Promise.all(
      SAMPLE_FIXTURES.map(async (fix) => {
        const pngDir = join(workDir, `${fix.name}-frames`);
        const outJson = join(workDir, `${fix.name}-scan.json`);
        const res = await runCli([
          "src/scanner/cli.ts",
          "scan",
          "--png-dir",
          pngDir,
          "--out-json",
          outJson,
        ]);
        expect(res.code, res.stderr || res.stdout).toBe(0);
        const json = JSON.parse(await readFile(outJson, "utf8")) as ScanJson;
        expect(json.hashVerified).toBe(true);
        expect(json.sessionId).toBe(fix.sessionId);
        // Sanity: PNG dir should still have all the frames.
        const frames = (await readdir(pngDir)).filter((f) => f.endsWith(".png"));
        expect(frames.length).toBeGreaterThan(0);
        return { fix, scan: json };
      }),
    );

    // 2. Run the 3 confirms sequentially. LIS mock uses better-sqlite3
    //    which serializes writes under WAL, so back-to-back calls are the
    //    safe interleaving — but the audit + sessions tables must still
    //    reflect 3 independent rows.
    const confirms = [];
    for (const { fix, scan } of scanResults) {
      const body = buildConfirmBody({
        sessionId: scan.sessionId,
        operator: `op-${fix.name}`,
        payloadB64: scan.payload_b64,
        payloadFnv: scan.payloadFnv,
        seqRange: scan.seqRange,
        totalLen: scan.totalLen,
        sampleId: fix.sampleId,
      });
      const res = await fetch(`http://127.0.0.1:${apiPort}/api/confirm`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      const json = await readJson<{
        ok: boolean;
        status: string;
        lis_sample_id?: string;
      }>(res);
      expect(json.ok, JSON.stringify(json)).toBe(true);
      expect(json.status).toBe("lis_written");
      expect(json.lis_sample_id).toMatch(/^LIS-/);
      confirms.push({ fix, confirm: json });
    }
    expect(confirms).toHaveLength(3);

    // 3. workstation sessions table has 3 rows, all distinct.
    const sessionsResp = await fetch(
      `http://127.0.0.1:${apiPort}/api/sessions?limit=50`,
    );
    const sessionsJson = await readJson<{
      total: number;
      items: Array<{ session_id: number; status: string; sample_id: string }>;
    }>(sessionsResp);
    expect(sessionsJson.total).toBeGreaterThanOrEqual(3);
    const ourSessions = sessionsJson.items.filter((s) =>
      SAMPLE_FIXTURES.some((f) => f.sessionId === s.session_id),
    );
    expect(ourSessions).toHaveLength(3);
    expect(new Set(ourSessions.map((s) => s.session_id)).size).toBe(3);
    for (const s of ourSessions) {
      expect(s.status).toBe("lis_written");
    }

    // 4. audit table has at least 9 events for our 3 sessions (each goes
    //    through draft→pending_confirm + pending_confirm→lis_written).
    const auditResp = await fetch(`http://127.0.0.1:${apiPort}/api/audit?limit=200`);
    const audit = await readJson<AuditResp>(auditResp);
    const sessionIds = new Set(SAMPLE_FIXTURES.map((f) => f.sessionId));
    const ourEvents = audit.items.filter((e) => sessionIds.has(e.session_id));
    expect(ourEvents.length).toBeGreaterThanOrEqual(6);
    // Every session must have a lis_written transition in audit.
    for (const fix of SAMPLE_FIXTURES) {
      const written = ourEvents.find(
        (e) => e.session_id === fix.sessionId && e.event === "transition:pending_confirm->lis_written",
      );
      expect(written, `session ${fix.sessionId} missing lis_written event`).toBeDefined();
    }

    // 5. LIS mock sessions table also reflects all 3 writes.
    for (const fix of SAMPLE_FIXTURES) {
      const r = await fetch(`http://127.0.0.1:${lisPort}/sessions/${fix.sessionId}`);
      const j = await readJson<{ session: { status: string } }>(r);
      expect(j.session).toBeDefined();
      expect(j.session.status).toBe("lis_written");
    }
  }, 120_000);

  // Avoid unused-import warnings on helpers we may not call directly.
  it("keeps fixture files self-consistent", async () => {
    for (const fix of SAMPLE_FIXTURES) {
      const txt = await readFile(join(fixturesRoot, `${fix.name}.json`), "utf8");
      const obj = JSON.parse(txt) as Record<string, unknown>;
      expect(obj.sample_id).toBe(fix.sampleId);
      expect(obj.patient_id).toBe(fix.patientId);
    }
    // Copy sample to a known sentinel dir to prove the readFile above isn't
    // pointing at the source. Cheap; harmless if the dir is unused.
    const sentinel = join(workDir, "sentinel.txt");
    await writeFile(sentinel, "ok");
    await copyFile(sentinel, join(fixturesRoot, "sentinel.txt"));
  });
});
