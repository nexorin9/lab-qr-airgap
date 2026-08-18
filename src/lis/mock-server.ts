// LIS mock substitute — a node:http server that imitates the LIS REST
// surface so the workstation can integrate end-to-end without a real LIS.
//
// This is a verification aid, NOT the product boundary. The formal LIS
// contract lives in `spec.md` → `## LIS 接口规范`; a production deployment
// swaps this for the hospital's real LIS endpoint via LIS_BASE_URL.
//
// Endpoints:
//   POST /lis/import        → land payload in SQLite, return { ok, lis_sample_id }
//   GET  /sessions/:id      → session row + its frames (frame-range evidence)
//   GET  /audit             → recent audit rows (operator/reason filters applied later)
//   GET  /stats             → session status counters for the status page
//   GET  /healthz           → 200 OK with uptime; used by compose healthcheck
//
// SQLite schema is the minimal shape that downstream Tasks (state machine,
// audit filters) will reuse. Columns match spec.md → `## SQLite 留痕`.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname as pathDirname } from "node:path";
import { Command } from "commander";

import type {
  LisAuditEntry,
  LisFrameEntry,
  LisImportBody,
  LisImportResponse,
  LisSession,
  LisSessionDetailResponse,
} from "./types.js";
import { exitWithError, ExitCode, CliExitError } from "../cli/errors.js";
import {
  AUDIT_STATUSES,
  InvalidAuditQueryError,
  buildAuditQuery,
  buildStatsQuery,
  normalizeAuditFilters,
} from "./query.js";
import { DEFAULT_LIS_MOCK_PORT } from "../config/defaults.js";

const __dirname = pathDirname(fileURLToPath(import.meta.url));
const DEFAULT_PORT = DEFAULT_LIS_MOCK_PORT;
const DEFAULT_DB = join(process.cwd(), "data", "lis-mock.sqlite");
const MAX_AUDIT_ROWS = 500;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id   INTEGER NOT NULL UNIQUE,
  total_len    INTEGER NOT NULL,
  payload_fnv  INTEGER NOT NULL,
  status       TEXT    NOT NULL DEFAULT 'lis_written',
  created_at   TEXT    NOT NULL,
  operator     TEXT,
  device_sn    TEXT,
  sample_id    TEXT
);

CREATE TABLE IF NOT EXISTS frames (
  session_id        INTEGER NOT NULL,
  seq               INTEGER NOT NULL,
  k                 INTEGER NOT NULL,
  block_len         INTEGER NOT NULL,
  payload_fnv_raw   INTEGER NOT NULL,
  received_at       TEXT    NOT NULL,
  PRIMARY KEY (session_id, seq)
);

CREATE TABLE IF NOT EXISTS audit (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id    INTEGER NOT NULL,
  event         TEXT    NOT NULL,
  payload_json  TEXT    NOT NULL,
  occurred_at   TEXT    NOT NULL,
  operator      TEXT,
  reason        TEXT
);
`;

export interface MockServerHandle {
  port: number;
  url: string;
  close: () => Promise<void>;
  dbPath: string;
}

export interface MockServerOptions {
  port?: number;
  dbPath?: string;
  logger?: (msg: string) => void;
}

export async function startMockServer(
  opts: MockServerOptions = {},
): Promise<MockServerHandle> {
  const port = opts.port ?? (Number(process.env.LIS_MOCK_PORT) || DEFAULT_PORT);
  const dbPath = opts.dbPath ?? process.env.LIS_MOCK_DB ?? DEFAULT_DB;
  const log = opts.logger ?? ((msg: string) => console.log(`[lis-mock] ${msg}`));

  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.exec(SCHEMA);

  const insertSession = db.prepare(`
    INSERT INTO sessions (session_id, total_len, payload_fnv, status, created_at, operator, device_sn, sample_id)
    VALUES (@session_id, @total_len, @payload_fnv, @status, @created_at, @operator, @device_sn, @sample_id)
    ON CONFLICT(session_id) DO UPDATE SET
      total_len   = excluded.total_len,
      payload_fnv = excluded.payload_fnv,
      operator    = excluded.operator,
      device_sn   = excluded.device_sn,
      sample_id   = excluded.sample_id
  `);

  const insertFrame = db.prepare(`
    INSERT INTO frames (session_id, seq, k, block_len, payload_fnv_raw, received_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id, seq) DO NOTHING
  `);

  const insertAudit = db.prepare(`
    INSERT INTO audit (session_id, event, payload_json, occurred_at, operator, reason)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  const server = createServer((req, res) => {
    void handle(req, res, db, insertSession, insertFrame, insertAudit, log);
  });

  await new Promise<void>((resolve) => {
    server.listen(port, "127.0.0.1", () => resolve());
  });

  log(`listening on http://127.0.0.1:${port} (db=${dbPath})`);
  log(`log level: ${process.env.LOG_LEVEL ?? "info"}`);

  return {
    port,
    url: `http://127.0.0.1:${port}`,
    dbPath,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => {
          db.close();
          if (err) reject(err);
          else resolve();
        });
      }),
  };
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  db: Database.Database,
  insertSession: Database.Statement,
  insertFrame: Database.Statement,
  insertAudit: Database.Statement,
  log: (msg: string) => void,
): Promise<void> {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    const method = req.method ?? "GET";

    if (method === "GET" && url.pathname === "/healthz") {
      respond(res, 200, { ok: true, uptime: process.uptime() });
      return;
    }

    if (method === "GET" && url.pathname === "/stats") {
      respond(res, 200, statsQuery(db));
      return;
    }

    if (method === "POST" && url.pathname === "/lis/import") {
      await handleImport(req, res, db, insertSession, insertFrame, insertAudit, log);
      return;
    }

    const sessionMatch = /^\/sessions\/(\d+)$/.exec(url.pathname);
    if (method === "GET" && sessionMatch) {
      handleSessionDetail(res, db, Number(sessionMatch[1]));
      return;
    }

    if (method === "GET" && url.pathname === "/audit") {
      handleAuditList(res, db, url);
      return;
    }

    respond(res, 404, { ok: false, error: "not_found", path: url.pathname });
  } catch (err) {
    log(`error: ${(err as Error).message}`);
    respond(res, 500, { ok: false, error: "internal_error" });
  }
}

async function readJson<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) {
    throw new Error("empty body");
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
}

function handleImport(
  req: IncomingMessage,
  res: ServerResponse,
  db: Database.Database,
  insertSession: Database.Statement,
  insertFrame: Database.Statement,
  insertAudit: Database.Statement,
  log: (msg: string) => void,
): Promise<void> {
  return (async () => {
    let body: LisImportBody;
    try {
      body = await readJson<LisImportBody>(req);
    } catch (err) {
      respond(res, 400, { ok: false, error: `invalid_json: ${(err as Error).message}` });
      return;
    }
    if (
      typeof body.session_id !== "number" ||
      !Array.isArray(body.seq_range) ||
      body.seq_range.length !== 2 ||
      typeof body.payload_fnv !== "number" ||
      typeof body.operator !== "string" ||
      typeof body.payload_b64 !== "string"
    ) {
      respond(res, 400, { ok: false, error: "invalid_body" });
      return;
    }

    const now = new Date().toISOString();
    const tx = db.transaction(() => {
      insertSession.run({
        session_id: body.session_id,
        total_len: Math.floor((body.payload_b64.length * 3) / 4),
        payload_fnv: body.payload_fnv,
        status: "lis_written",
        created_at: body.received_at ?? now,
        operator: body.operator,
        device_sn: body.device_sn ?? null,
        sample_id: body.sample_id ?? null,
      });

      // Synthesize a single frame marker representing the seq range; real
      // frame rows will arrive once the scanner integration lands.
      const [seqFrom, seqTo] = body.seq_range;
      const blockLen = Math.max(1, Math.floor((body.payload_b64.length * 3) / 4 / Math.max(1, seqTo - seqFrom + 1)));
      for (let seq = seqFrom; seq <= seqTo; seq++) {
        insertFrame.run(
          body.session_id,
          seq,
          Math.max(1, seqTo - seqFrom + 1),
          blockLen,
          body.payload_fnv,
          now,
        );
      }

      insertAudit.run(
        body.session_id,
        "lis_written",
        JSON.stringify({ payload_fnv: body.payload_fnv, operator: body.operator }),
        now,
        body.operator,
        null,
      );
    });
    tx();

    const lisSampleId = `LIS-${body.session_id}-${Date.now().toString(36)}`;
    const response: LisImportResponse = { ok: true, lis_sample_id: lisSampleId };
    log(`imported session=${body.session_id} → ${lisSampleId} (operator=${body.operator})`);
    respond(res, 200, response);
  })();
}

function handleSessionDetail(
  res: ServerResponse,
  db: Database.Database,
  sessionId: number,
): void {
  const session = db
    .prepare<[number], LisSession>(
      `SELECT id, session_id, total_len, payload_fnv, status, created_at, operator, device_sn, sample_id
       FROM sessions WHERE session_id = ?`,
    )
    .get(sessionId);
  if (!session) {
    respond(res, 404, { ok: false, error: "session_not_found", session_id: sessionId });
    return;
  }
  const frames = db
    .prepare<[number], LisFrameEntry>(
      `SELECT session_id, seq, k, block_len, payload_fnv_raw, received_at
       FROM frames WHERE session_id = ? ORDER BY seq ASC`,
    )
    .all(sessionId);
  const payload: LisSessionDetailResponse = { session, frames };
  respond(res, 200, payload);
}

function handleAuditList(
  res: ServerResponse,
  db: Database.Database,
  url: URL,
): void {
  let filters;
  try {
    filters = normalizeAuditFilters({
      status: url.searchParams.get("status"),
      since: url.searchParams.get("since"),
      operator: url.searchParams.get("operator"),
      limit: url.searchParams.get("limit"),
    });
  } catch (err) {
    if (err instanceof InvalidAuditQueryError) {
      respond(res, 400, { ok: false, error: err.message });
      return;
    }
    throw err;
  }
  // Apply global cap (the user-supplied limit may not exceed MAX_AUDIT_ROWS).
  filters.limit = Math.min(MAX_AUDIT_ROWS, Math.max(1, filters.limit ?? 50));
  const built = buildAuditQuery(filters);
  const rows = db
    .prepare<unknown[], LisAuditEntry>(built.sql)
    .all(...built.params);
  respond(res, 200, { count: rows.length, items: rows });
}

function statsQuery(db: Database.Database): {
  total: number;
  by_status: Record<string, number>;
} {
  const { sql, params } = buildStatsQuery();
  const rows = db
    .prepare<unknown[], { status: string; n: number }>(sql)
    .all(...params);
  // Zero-fill all four enum states so dashboards never see undefined keys.
  const by_status: Record<string, number> = {};
  for (const s of AUDIT_STATUSES) by_status[s] = 0;
  let total = 0;
  for (const row of rows) {
    by_status[row.status] = (by_status[row.status] ?? 0) + row.n;
    total += row.n;
  }
  return { total, by_status };
}

function respond(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

// Allow `tsx src/lis/mock-server.ts` to run directly.
const isMain =
  typeof process !== "undefined" &&
  process.argv[1] &&
  fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  // Allow either `tsx src/lis/mock-server.ts mock-lis` or `tsx ... --port ...`
  // to start the server. If argv contains a known subcommand literal we strip
  // it; otherwise we feed all args to the commander program below.
  const args = process.argv.slice(2);
  const hasSubcommand = args[0] === "mock-lis";
  main(hasSubcommand ? args.slice(1) : args).catch((err) => {
    console.error("[lis-mock] failed to start:", err);
    process.exit(ExitCode.GENERIC);
  });
}

/**
 * Run the LIS mock server until SIGINT/SIGTERM. Returns the exit code on
 * graceful shutdown. Used by `registerMockLis(program)` and standalone main().
 */
export async function runMockServer(opts: MockServerOptions = {}): Promise<number> {
  const handle = await startMockServer(opts);

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`[lis-mock] received ${signal}, shutting down...`);
    await handle.close();
    process.exit(ExitCode.SUCCESS);
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });

  return new Promise<number>(() => {
    /* never resolves until signal */
  });
}

/** Register the `mock-lis` subcommand on a commander program. */
export function registerMockLis(program: Command): Command {
  return program
    .command("mock-lis")
    .description("启动 LIS 替身 HTTP 服务（7100 端口）")
    .option("--port <n>", "HTTP 端口", "7100")
    .option("--db-path <file>", "SQLite 路径")
    .helpOption("-h, --help", "显示 mock-lis 帮助")
    .action(async (cmdOpts: Record<string, unknown>) => {
      try {
        const port = cmdOpts.port ? Number(cmdOpts.port) : undefined;
        const code = await runMockServer({
          port: Number.isFinite(port) ? port : undefined,
          dbPath: cmdOpts.dbPath ? String(cmdOpts.dbPath) : undefined,
        });
        throw new CliExitError(code);
      } catch (err) {
        if (err instanceof CliExitError) throw err;
        exitWithError("mock-lis", err);
      }
    });
}

/** Standalone main: invoked via `tsx src/lis/mock-server.ts mock-lis [...]`. */
export async function main(argv: string[]): Promise<number> {
  const args = argv[0] === "mock-lis" ? argv.slice(1) : argv;

  const program = new Command("lab-qr-airgap mock-lis");
  program.description("启动 LIS 替身 HTTP 服务").exitOverride();
  registerMockLis(program);
  try {
    await program.parseAsync(["mock-lis", ...args], { from: "user" });
    return ExitCode.SUCCESS;
  } catch (err) {
    if (err instanceof CliExitError) {
      process.exit(err.code);
    }
    const code = (err as { code?: string }).code;
    if (
      code === "commander.help" ||
      code === "commander.helpDisplayed" ||
      code === "commander.version"
    ) {
      return ExitCode.SUCCESS;
    }
    if (err instanceof Error) {
      process.stderr.write(`[mock-lis] ${err.message}\n`);
    }
    return ExitCode.GENERIC;
  }
}