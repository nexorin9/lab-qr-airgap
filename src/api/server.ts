// Workstation API server — the single integration point between the
// browser SPA, the workstation SQLite audit log, and the LIS HTTP boundary.
//
// Why a dedicated server:
//   - the SPA does not hold LIS credentials (it never sees LIS_BEARER);
//   - the workstation SQLite + 4-state machine live in a Node process so
//     better-sqlite3 can be used synchronously;
//   - audit / retry / circuit-break policy is a single file the rest of
//     the product depends on, not scattered across fetch calls in React.
//
// Endpoints (this task):
//   POST /api/confirm    human-confirmed: peel + hash OK → POST LIS →
//                        transition pending_confirm → lis_written
//                        (or keep at pending_confirm + audit retry_exhausted
//                        on LIS failure, so the operator can retry later).
//   POST /api/reject     human-rejected: transition pending_confirm →
//                        rejected with operator-supplied reason.
//   GET  /api/sessions/:id  current status + audit trail for the reviewer.
//   GET  /api/audit      recent audit rows (Task 26 will add filters).
//   GET  /api/healthz    200 with uptime; used by compose healthcheck.
//
// The LIS import call goes through src/lis/client.ts which already
// implements 5s timeout + 200/400/800ms backoff + 4xx-no-retry. Task 23
// will swap in circuit-breaker; for now the client is enough because the
// reviewer is in the loop and can simply retry the confirm button.
//
// Failure semantics:
//   - LIS unreachable after retries  → 200 { ok:false, status:'pending_confirm',
//     reason:'lis_unreachable', attempts }  → SPA keeps the panel up.
//   - Invalid state transition       → 409 { ok:false, error:'invalid_state',
//     reason, current_status }.
//   - LIS 4xx (e.g. bad bearer)      → 502 { ok:false, error:'lis_client_error',
//     reason, http_status }  → SPA surfaces it and asks operator to call
//     information科.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";

import {
  lisImport,
  LisImportError,
  CircuitOpenError,
} from "../lis/client.js";
import type {
  LisImportBody,
  LisImportResponse,
} from "../lis/types.js";
import { openDatabase, type StoreHandle } from "../store/sqlite.js";
import {
  InvalidTransitionError,
  transition,
} from "../store/state.js";
import { exitWithError, ExitCode, CliExitError } from "../cli/errors.js";
import {
  mapErrorToAuditCategory,
  mapErrorToAuditEvent,
  mapErrorToHttpStatus,
  mapErrorToUiText,
} from "../lis/audit_classifier.js";
import {
  buildAuditQuery,
  buildSessionQuery,
  normalizeAuditFilters,
  normalizeSessionFilters,
  InvalidAuditQueryError,
  SESSION_LIST_DEFAULT_LIMIT,
  SESSION_LIST_MAX_LIMIT,
} from "../lis/query.js";
import {
  DEFAULT_API_PORT,
  DEFAULT_SQLITE_PATH,
} from "../config/defaults.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

export interface ApiServerOptions {
  port?: number;
  dbPath?: string;
  /** Override LIS endpoint; default reads LIS_BASE_URL. */
  lisBaseUrl?: string;
  /** Override LIS bearer; default reads LIS_BEARER. */
  lisBearer?: string;
  logger?: (msg: string) => void;
  /** Inject SQLite for tests. */
  store?: StoreHandle;
  /** Inject the LIS fetch seam (Task 23 will reuse this). */
  lisFetcher?: typeof fetch;
}

export interface ApiServerHandle {
  port: number;
  url: string;
  close: () => Promise<void>;
  dbPath: string;
}

// Defaults are sourced from src/config/defaults.ts so a single change to
// the table updates both the loadEnv() fallback and the raw process.env
// path that tests / scripts use before loadEnv runs.
const DEFAULT_PORT = DEFAULT_API_PORT;
const DEFAULT_DB = join(process.cwd(), DEFAULT_SQLITE_PATH);

// --- Request shape --------------------------------------------------------

interface ConfirmRequestBody {
  sessionId: number;
  operator: string;
  payloadB64: string;
  payloadFnv: number;
  seqRange: readonly [number, number];
  totalLen: number;
  deviceSn?: string;
  sampleId?: string;
}

interface RejectRequestBody {
  sessionId: number;
  operator: string;
  reason: string;
}

interface AuditEntryRow {
  event: string;
  operator: string | null;
  reason: string | null;
  occurred_at: string;
}

// --- Server start ---------------------------------------------------------

export async function startApiServer(opts: ApiServerOptions = {}): Promise<ApiServerHandle> {
  const port = opts.port ?? DEFAULT_PORT;
  const dbPath = opts.dbPath ?? DEFAULT_DB;
  const log = opts.logger ?? ((msg: string) => console.log(`[api] ${msg}`));
  const store = opts.store ?? openDatabase(dbPath);
  const lisFetcher = opts.lisFetcher;
  const isInjectedStore = opts.store !== undefined;

  // Ensure DB parent exists only when we own the DB.
  if (!isInjectedStore) {
    mkdirSync(dirname(dbPath), { recursive: true });
  }

  const lisBaseUrl = opts.lisBaseUrl ?? process.env.LIS_BASE_URL ?? "http://127.0.0.1:7100";
  const lisBearer = opts.lisBearer ?? process.env.LIS_BEARER ?? "";

  const server = createServer((req, res) => {
    void handle(req, res, store, { lisBaseUrl, lisBearer, log, lisFetcher });
  });

  await new Promise<void>((resolve) => {
    server.listen(port, "127.0.0.1", () => resolve());
  });

  log(`listening on http://127.0.0.1:${port} (db=${dbPath})`);
  log(`LIS upstream: ${lisBaseUrl}`);
  log(`log level: ${process.env.LOG_LEVEL ?? "info"}`);

  return {
    port,
    url: `http://127.0.0.1:${port}`,
    dbPath,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          if (!isInjectedStore) store.close();
          resolve();
        });
      }),
  };
}

// --- Per-request dispatch --------------------------------------------------

interface HandleCtx {
  lisBaseUrl: string;
  lisBearer: string;
  log: (msg: string) => void;
  lisFetcher?: typeof fetch;
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  store: StoreHandle,
  ctx: HandleCtx,
): Promise<void> {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    const method = req.method ?? "GET";

    if (method === "GET" && url.pathname === "/api/healthz") {
      respond(res, 200, { ok: true, uptime: process.uptime() });
      return;
    }

    if (method === "GET" && url.pathname === "/api/audit") {
      handleAuditList(res, store, url);
      return;
    }

    if (method === "GET" && url.pathname === "/api/sessions") {
      handleSessionList(res, store, url);
      return;
    }

    const sessionMatch = /^\/api\/sessions\/(\d+)$/.exec(url.pathname);
    if (method === "GET" && sessionMatch) {
      handleSessionDetail(res, store, Number(sessionMatch[1]));
      return;
    }

    if (method === "POST" && url.pathname === "/api/confirm") {
      await handleConfirm(req, res, store, ctx);
      return;
    }

    if (method === "POST" && url.pathname === "/api/reject") {
      await handleReject(req, res, store);
      return;
    }

    respond(res, 404, { ok: false, error: "not_found", path: url.pathname });
  } catch (err) {
    ctx.log(`error: ${(err as Error).message}`);
    respond(res, 500, { ok: false, error: "internal_error", message: (err as Error).message });
  }
}

// --- Confirm: peel + hash verified → LIS POST → status advance -----------

async function handleConfirm(
  req: IncomingMessage,
  res: ServerResponse,
  store: StoreHandle,
  ctx: HandleCtx,
): Promise<void> {
  let body: ConfirmRequestBody;
  try {
    body = await readJson<ConfirmRequestBody>(req);
  } catch (err) {
    respond(res, 400, { ok: false, error: "invalid_json", message: (err as Error).message });
    return;
  }
  const validation = validateConfirmBody(body);
  if (!validation.ok) {
    respond(res, 400, { ok: false, error: "invalid_body", reason: validation.reason });
    return;
  }

  const session = store.getSession(body.sessionId);
  if (!session) {
    // Lazy insert — the scanner SPA sometimes confirms before the peel
    // path has had a chance to seed the session row. The LIS write is
    // still gated by hash + frame-range, so seeding here is safe.
    store.insertSession({
      session_id: body.sessionId,
      total_len: body.totalLen,
      payload_fnv: body.payloadFnv,
      status: "draft",
      operator: body.operator,
      sample_id: body.sampleId,
      device_sn: body.deviceSn,
    });
  } else if (session.status === "lis_written") {
    // Idempotent: a second confirm of an already-written session should
    // not write to LIS again. The reviewer sees the original lis_sample_id.
    respond(res, 200, {
      ok: true,
      status: "lis_written",
      session_id: body.sessionId,
      operator: session.operator ?? body.operator,
      lis_sample_id: session.final_reason ?? "lis_written",
      written_at: session.updated_at,
      idempotent: true,
    });
    return;
  } else if (session.status === "rejected") {
    respond(res, 409, {
      ok: false,
      error: "invalid_state",
      reason: "session_already_rejected",
      current_status: session.status,
    });
    return;
  }

  // Build the LIS import body — same shape the mock-server validates.
  const importBody: LisImportBody = {
    received_at: new Date().toISOString(),
    session_id: body.sessionId,
    seq_range: body.seqRange,
    payload_fnv: body.payloadFnv,
    operator: body.operator,
    device_sn: body.deviceSn,
    sample_id: body.sampleId,
    payload_b64: body.payloadB64,
  };

  let lisResult: LisImportResponse;
  try {
    lisResult = await lisImport(importBody, {
      baseUrl: ctx.lisBaseUrl,
      bearer: ctx.lisBearer,
      fetcher: ctx.lisFetcher,
    });
  } catch (err) {
    // Use the audit classifier to map the failure to category / event /
    // HTTP status. The classifier is the single source of truth for which
    // failures get which audit reason — Task 23 brought this in so the
    // circuit-open path lands on the same code path as 5xx and 4xx.
    const auditCategory = mapErrorToAuditCategory(err);
    const auditEvent = mapErrorToAuditEvent(err);
    const httpStatus = mapErrorToHttpStatus(err);
    const uiText = mapErrorToUiText(err);

    const detail = err instanceof LisImportError
      ? err
      : err instanceof CircuitOpenError
        ? (() => {
            const synth = new LisImportError(
              {
                category: "http_5xx",
                httpStatus: 503,
                attempts: 0,
                message: err.message,
              },
              0,
            );
            // Override to expose `circuit_open` semantics to the audit
            // trail. LisImportError.category is a union; we already
            // computed the audit category separately above so the
            // payload_json consumers read the classifier output, not this.
            (synth as { name: string }).name = "CircuitOpenError";
            return synth;
          })()
        : (() => {
            const synth = new LisImportError(
              {
                category: "network_error",
                httpStatus: null,
                attempts: 0,
                message:
                  (err as Error)?.message ?? "unknown LIS failure",
              },
              0,
            );
            (synth as { name: string }).name = "UnknownLisError";
            return synth;
          })();

    // Ensure the session exists (it might be a freshly inserted one).
    const current = store.getSession(body.sessionId);
    if (!current) {
      store.insertSession({
        session_id: body.sessionId,
        total_len: body.totalLen,
        payload_fnv: body.payloadFnv,
        status: "draft",
        operator: body.operator,
        sample_id: body.sampleId,
        device_sn: body.deviceSn,
      });
    }

    // If the session has not yet been peeled, walk draft → pending_confirm
    // so the audit trail captures the moment a reviewer tried to write.
    try {
      transition(store, body.sessionId, "draft", "pending_confirm", {
        operator: body.operator,
        reason: null,
      });
    } catch (e) {
      if (!(e instanceof InvalidTransitionError)) throw e;
    }

    store.appendAudit({
      session_id: body.sessionId,
      event: auditEvent,
      payload_json: JSON.stringify({
        category: auditCategory,
        httpStatus: detail.httpStatus,
        attempts: detail.attempts,
        message: detail.message,
        operator: body.operator,
        occurred_at: new Date().toISOString(),
      }),
      occurred_at: new Date().toISOString(),
      operator: body.operator,
      reason: auditCategory,
    });

    if (auditCategory === "client_error") {
      ctx.log(`confirm: session=${body.sessionId} LIS client_error → ${detail.message}`);
      respond(res, 502, {
        ok: false,
        error: "lis_client_error",
        reason: auditCategory,
        http_status: detail.httpStatus,
        message: detail.message,
        attempts: detail.attempts,
        ui_text: uiText,
      });
      return;
    }

    if (auditCategory === "circuit_open") {
      ctx.log(`confirm: session=${body.sessionId} LIS circuit_open`);
      respond(res, 503, {
        ok: false,
        error: "lis_circuit_open",
        reason: auditCategory,
        message: detail.message,
        ui_text: uiText,
      });
      return;
    }

    ctx.log(
      `confirm: session=${body.sessionId} LIS ${auditCategory} (${detail.attempts} attempts)`,
    );
    respond(res, 200, {
      ok: false,
      status: "pending_confirm",
      reason: auditCategory,
      attempts: detail.attempts,
      message: detail.message,
      ui_text: uiText,
      session_id: body.sessionId,
    });
    return;
  }

  // LIS accepted → advance draft/pending_confirm → lis_written.
  const current = store.getSession(body.sessionId);
  if (!current) {
    // Should not happen — we inserted above — but be defensive.
    respond(res, 500, { ok: false, error: "internal_error", message: "session vanished" });
    return;
  }
  if (current.status === "draft") {
    try {
      transition(store, body.sessionId, "draft", "pending_confirm", {
        operator: body.operator,
        reason: null,
      });
    } catch (e) {
      if (!(e instanceof InvalidTransitionError)) throw e;
    }
  }
  try {
    transition(store, body.sessionId, "pending_confirm", "lis_written", {
      operator: body.operator,
      reason: null,
    });
  } catch (e) {
    if (e instanceof InvalidTransitionError) {
      respond(res, 409, {
        ok: false,
        error: "invalid_state",
        reason: e.message,
        current_status: store.getSession(body.sessionId)?.status,
      });
      return;
    }
    throw e;
  }

  ctx.log(
    `confirm: session=${body.sessionId} → ${lisResult.lis_sample_id} (operator=${body.operator})`,
  );
  respond(res, 200, {
    ok: true,
    status: "lis_written",
    lis_sample_id: lisResult.lis_sample_id,
    session_id: body.sessionId,
    operator: body.operator,
    written_at: new Date().toISOString(),
  });
}

// --- Reject: human-rejected from pending_confirm or draft -----------------

async function handleReject(
  req: IncomingMessage,
  res: ServerResponse,
  store: StoreHandle,
): Promise<void> {
  let body: RejectRequestBody;
  try {
    body = await readJson<RejectRequestBody>(req);
  } catch (err) {
    respond(res, 400, { ok: false, error: "invalid_json", message: (err as Error).message });
    return;
  }
  if (
    typeof body.sessionId !== "number" ||
    typeof body.operator !== "string" ||
    body.operator.trim().length === 0 ||
    typeof body.reason !== "string" ||
    body.reason.trim().length === 0
  ) {
    respond(res, 400, { ok: false, error: "invalid_body", reason: "missing_required_fields" });
    return;
  }

  const session = store.getSession(body.sessionId);
  if (!session) {
    respond(res, 404, { ok: false, error: "session_not_found", session_id: body.sessionId });
    return;
  }
  if (session.status === "rejected") {
    // Idempotent — keep the original reason + operator, do not overwrite.
    respond(res, 200, {
      ok: true,
      status: "rejected",
      session_id: body.sessionId,
      operator: session.operator ?? body.operator,
      reason: session.final_reason ?? body.reason,
      rejected_at: session.updated_at,
      idempotent: true,
    });
    return;
  }
  if (session.status === "lis_written") {
    respond(res, 409, {
      ok: false,
      error: "invalid_state",
      reason: "session_already_written_to_lis",
      current_status: session.status,
    });
    return;
  }

  try {
    transition(store, body.sessionId, session.status, "rejected", {
      operator: body.operator,
      reason: body.reason,
    });
  } catch (e) {
    if (e instanceof InvalidTransitionError) {
      respond(res, 409, {
        ok: false,
        error: "invalid_state",
        reason: e.message,
        current_status: store.getSession(body.sessionId)?.status,
      });
      return;
    }
    throw e;
  }

  respond(res, 200, {
    ok: true,
    status: "rejected",
    session_id: body.sessionId,
    operator: body.operator,
    reason: body.reason,
    rejected_at: new Date().toISOString(),
  });
}

// --- Audit + session detail queries --------------------------------------

function handleSessionDetail(
  res: ServerResponse,
  store: StoreHandle,
  sessionId: number,
): void {
  const session = store.getSession(sessionId);
  if (!session) {
    respond(res, 404, { ok: false, error: "session_not_found", session_id: sessionId });
    return;
  }
  const auditRows = store.raw
    .prepare(
      `SELECT event, operator, reason, occurred_at
       FROM audit WHERE session_id = ? ORDER BY id ASC`,
    )
    .all(sessionId) as AuditEntryRow[];
  respond(res, 200, { session, audit: auditRows });
}

function handleAuditList(
  res: ServerResponse,
  store: StoreHandle,
  url: URL,
): void {
  // Task 26: /api/audit accepts ?status= ?since= ?operator= ?reason= ?limit=
  // filters. The workstation SQLite has the same audit / sessions schema as
  // src/lis/mock-server.ts, so we reuse src/lis/query.ts's filter normalizer
  // + SQL builder rather than carrying two divergent copies.
  let filters;
  try {
    filters = normalizeAuditFilters({
      status: url.searchParams.get("status"),
      since: url.searchParams.get("since"),
      operator: url.searchParams.get("operator"),
      reason: url.searchParams.get("reason"),
      limit: url.searchParams.get("limit"),
    });
  } catch (err) {
    if (err instanceof InvalidAuditQueryError) {
      respond(res, 400, { ok: false, error: "invalid_query", message: err.message });
      return;
    }
    throw err;
  }

  // /api/audit caps limit at 500 (broader than mock-server's MAX_AUDIT_ROWS)
  // because the workstation UI may need to render the full backlog during an
  // audit review. normalizeAuditFilters already enforces positive-integer; we
  // just upper-bound here.
  const cappedLimit = Math.min(
    500,
    Math.max(1, filters.limit ?? 50),
  );
  const built = buildAuditQuery({ ...filters, limit: cappedLimit });

  const stmt = store.raw.prepare(built.sql);
  const rows = stmt.all(...built.params) as Array<{
    session_id: number;
    event: string;
    payload_json: string;
    occurred_at: string;
    operator: string | null;
    reason: string | null;
  }>;
  respond(res, 200, { count: rows.length, items: rows });
}

// --- Session list (Task 28) ---------------------------------------------
//
// Powers the reviewer UI's batch view: paginated list with status filter
// + fuzzy search on sample_id. The query is split into a page query
// (LIMIT/OFFSET) and a total-count query (no LIMIT/OFFSET) so the UI can
// render "showing 1–50 of N" pagination without a second round-trip.
//
// Returned shape mirrors what the SPA needs to render a Material-style
// table without further joins:
//
//   { count: <page size>, total: <filtered total>,
//     items: [{ session_id, status, operator, sample_id, ... }],
//     limit, offset }

interface SessionListRow {
  session_id: number;
  status: "draft" | "pending_confirm" | "lis_written" | "rejected";
  operator: string | null;
  sample_id: string | null;
  device_sn: string | null;
  total_len: number;
  payload_fnv: number;
  created_at: string;
  updated_at: string;
  final_reason: string | null;
}

function handleSessionList(
  res: ServerResponse,
  store: StoreHandle,
  url: URL,
): void {
  let filters;
  try {
    filters = normalizeSessionFilters({
      status: url.searchParams.get("status"),
      q: url.searchParams.get("q"),
      limit: url.searchParams.get("limit"),
      offset: url.searchParams.get("offset"),
    });
  } catch (err) {
    if (err instanceof InvalidAuditQueryError) {
      respond(res, 400, { ok: false, error: "invalid_query", message: err.message });
      return;
    }
    throw err;
  }

  const limit = filters.limit ?? SESSION_LIST_DEFAULT_LIMIT;
  const offset = filters.offset ?? 0;
  // Cap again at the API boundary so callers passing >500 still get the
  // top N. normalizeSessionFilters also caps, but a defensive clamp here
  // means any future caller bypass (CLI / direct tests) cannot blow up.
  const cappedLimit = Math.min(SESSION_LIST_MAX_LIMIT, Math.max(1, limit));
  const cappedOffset = Math.max(0, offset);

  const built = buildSessionQuery({
    status: filters.status,
    q: filters.q,
    limit: cappedLimit,
    offset: cappedOffset,
  });

  const pageRows = store.raw
    .prepare(built.listSql)
    .all(...built.listParams) as SessionListRow[];
  const totalRow = store.raw
    .prepare(built.countSql)
    .get(...built.countParams) as { n: number };

  respond(res, 200, {
    count: pageRows.length,
    total: totalRow.n,
    items: pageRows,
    limit: cappedLimit,
    offset: cappedOffset,
  });
}

// --- Validation helpers --------------------------------------------------

function validateConfirmBody(body: unknown): { ok: true } | { ok: false; reason: string } {
  if (!body || typeof body !== "object") return { ok: false, reason: "body_not_object" };
  const b = body as Record<string, unknown>;
  if (typeof b.sessionId !== "number" || !Number.isInteger(b.sessionId)) {
    return { ok: false, reason: "sessionId_required_int" };
  }
  if (typeof b.operator !== "string" || b.operator.trim().length === 0) {
    return { ok: false, reason: "operator_required_nonempty" };
  }
  if (typeof b.payloadB64 !== "string" || b.payloadB64.length === 0) {
    return { ok: false, reason: "payloadB64_required" };
  }
  if (typeof b.payloadFnv !== "number" || !Number.isFinite(b.payloadFnv)) {
    return { ok: false, reason: "payloadFnv_required_number" };
  }
  if (!Array.isArray(b.seqRange) || b.seqRange.length !== 2) {
    return { ok: false, reason: "seqRange_required_pair" };
  }
  if (typeof b.totalLen !== "number" || !Number.isFinite(b.totalLen) || b.totalLen <= 0) {
    return { ok: false, reason: "totalLen_required_positive" };
  }
  return { ok: true };
}

async function readJson<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) throw new Error("empty body");
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
}

function respond(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

// --- CLI entry ------------------------------------------------------------

export interface ApiServerRunOptions {
  port?: number;
  dbPath?: string;
  lisBaseUrl?: string;
  lisBearer?: string;
}

/**
 * Run the API server until SIGINT/SIGTERM. Returns the exit code on graceful
 * shutdown. Used by both `registerApi(program)` and the standalone main().
 */
export async function runApiServer(opts: ApiServerRunOptions = {}): Promise<number> {
  const handle = await startApiServer({
    port: opts.port,
    dbPath: opts.dbPath,
    lisBaseUrl: opts.lisBaseUrl,
    lisBearer: opts.lisBearer,
  });

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`[api] received ${signal}, shutting down...`);
    await handle.close();
    process.exit(ExitCode.SUCCESS);
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });

  // 返回 Promise 让 commander action 保持事件循环存活
  return new Promise<number>(() => {
    /* never resolves until signal */
  });
}

/** Register the `api` subcommand on a commander program. */
export function registerApi(program: Command): Command {
  return program
    .command("api")
    .description("启动工作站 API 服务（7101 端口）")
    .option("--port <n>", "HTTP 端口", String(DEFAULT_PORT))
    .option("--db-path <file>", "SQLite 路径")
    .option("--lis-base-url <url>", "LIS upstream base URL")
    .option("--lis-bearer <token>", "LIS Bearer token")
    .helpOption("-h, --help", "显示 api 帮助")
    .action(async (cmdOpts: Record<string, unknown>) => {
      try {
        const port = cmdOpts.port ? Number(cmdOpts.port) : undefined;
        const code = await runApiServer({
          port: Number.isFinite(port) ? port : undefined,
          dbPath: cmdOpts.dbPath ? String(cmdOpts.dbPath) : undefined,
          lisBaseUrl: cmdOpts.lisBaseUrl ? String(cmdOpts.lisBaseUrl) : undefined,
          lisBearer: cmdOpts.lisBearer ? String(cmdOpts.lisBearer) : undefined,
        });
        throw new CliExitError(code);
      } catch (err) {
        if (err instanceof CliExitError) throw err;
        exitWithError("api", err);
      }
    });
}

/** Standalone main: invoked via `tsx src/api/server.ts api [--port ...]`. */
export async function main(argv: string[]): Promise<number> {
  const args = argv[0] === "api" ? argv.slice(1) : argv;

  const program = new Command("lab-qr-airgap api");
  program.description("启动工作站 API 服务").exitOverride();
  registerApi(program);
  try {
    await program.parseAsync(["api", ...args], { from: "user" });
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
      process.stderr.write(`[api] ${err.message}\n`);
    }
    return ExitCode.GENERIC;
  }
}

const isMain =
  typeof process !== "undefined" &&
  process.argv[1] &&
  fileURLToPath(import.meta.url) === process.argv[1];

if (isMain) {
  main(process.argv.slice(2)).catch((err) => {
    console.error("[api] failed to start:", err);
    process.exit(ExitCode.GENERIC);
  });
}