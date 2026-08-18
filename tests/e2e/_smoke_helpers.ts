// Shared helpers for the three e2e smoke specs.
//
// Why a separate helper file: smoke_main_path / smoke_concurrent /
// smoke_failure_path all need the same four primitives —
//   - spawn a child process and capture stdout/stderr/exitCode
//   - wait for an HTTP endpoint to come up (mock-lis / api)
//   - wait for a child process to exit
//   - pick a free TCP port so parallel specs don't collide
//
// Without this file each spec would re-implement the dance and one drift
// would break the others. Centralising here means smoke specs stay focused
// on their own assertion shape.

import { spawn } from "node:child_process";
import http from "node:http";
import https from "node:https";
import { createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdirSync } from "node:fs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export const REPO_ROOT = resolve(__dirname, "..", "..");

export interface SpawnResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Spawn a child process and wait for it to exit. Used for the encode / scan
 * CLIs which finish in a few seconds and report through exit codes.
 */
export function runCli(
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<SpawnResult> {
  return new Promise((resolveRun, rejectRun) => {
    const proc = spawn("npx", ["tsx", ...args], {
      cwd: opts.cwd ?? REPO_ROOT,
      env: { ...process.env, NODE_NO_WARNINGS: "1", ...opts.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    proc.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    proc.on("error", rejectRun);
    proc.on("close", (code) => {
      resolveRun({ code, stdout, stderr });
    });
  });
}

export interface DaemonHandle {
  pid: number;
  /** Promise that resolves once the child exits. */
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** For tests that want to peek at stdout/stderr live. */
  stdout: NodeJS.ReadableStream;
  stderr: NodeJS.ReadableStream;
  /** Best-effort kill (SIGTERM, then SIGKILL after 2s). */
  kill: () => Promise<void>;
}

/**
 * Spawn a long-lived child (mock-lis, api). Returns immediately; the caller
 * waits on `exited` if it needs to.
 */
export function spawnDaemon(
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): DaemonHandle {
  const proc = spawn("npx", ["tsx", ...args], {
    cwd: opts.cwd ?? REPO_ROOT,
    env: { ...process.env, NODE_NO_WARNINGS: "1", ...opts.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolveExit) => {
      proc.on("close", (code, signal) => resolveExit({ code, signal }));
    },
  );
  // Surface unexpected exits so smoke failures aren't mysterious.
  proc.on("exit", (code, signal) => {
    if (code !== null && code !== 0 && signal === null) {
      // Best-effort: most consumers will await waitForHttp and bail loudly.
      // eslint-disable-next-line no-console
      console.error(`[smoke-daemon] unexpected exit code=${code} signal=${signal} args=${args.join(" ")}`);
    }
  });
  return {
    pid: proc.pid ?? 0,
    exited,
    stdout: proc.stdout!,
    stderr: proc.stderr!,
    kill: async () => {
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      proc.kill("SIGTERM");
      const force = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) {
          proc.kill("SIGKILL");
        }
      }, 2_000);
      try {
        await exited;
      } finally {
        clearTimeout(force);
      }
    },
  };
}

/**
 * Probe an HTTP endpoint until it returns a non-5xx status, or until the
 * deadline. Used to gate tests on `LIS mock listening` / `API healthz`.
 */
export async function waitForHttp(url: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = 0;
  let lastError: string | null = null;
  while (Date.now() < deadline) {
    try {
      const status = await probeStatus(url);
      lastStatus = status;
      if (status > 0 && status < 500) return;
      lastError = null;
    } catch (err) {
      lastError = (err as Error).message;
      lastStatus = 0;
    }
    await sleep(150);
  }
  throw new Error(
    `waitForHttp(${url}) timed out (last status=${lastStatus}, last error=${lastError ?? "n/a"})`,
  );
}

function probeStatus(url: string): Promise<number> {
  return new Promise((resolveProbe, rejectProbe) => {
    const u = new URL(url);
    const lib = u.protocol === "https:" ? https : http;
    const r = lib.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === "https:" ? 443 : 80),
        path: u.pathname + u.search,
        method: "GET",
      },
      (res: { statusCode?: number }) => {
        res.resume();
        resolveProbe(res.statusCode ?? 0);
      },
    );
    r.setTimeout(2_000, () => {
      r.destroy();
      rejectProbe(new Error("probe timeout"));
    });
    r.on("error", (err) => {
      // Surface the underlying cause so smoke failures aren't mysterious.
      rejectProbe(new Error(`probe error: ${err.message}`));
    });
    r.end();
  });
}

/**
 * Pick a random free TCP port. The race is benign for a smoke test —
 * the worst case is one of N parallel specs collides, and we retry once.
 */
export async function pickFreePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createServer();
    srv.on("error", rejectPort);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        rejectPort(new Error("could not read server address"));
        return;
      }
      const port = (addr as { port: number }).port;
      srv.close(() => resolvePort(port));
    });
  });
}

/**
 * Make sure a directory exists before a daemon writes to it.
 */
export function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true });
}

/**
 * JSON helper that fails loudly on parse error so the test message includes
 * the actual response body, not a vague "undefined".
 */
export async function readJson<T>(res: Response): Promise<T> {
  const text = await res.text();
  try {
    return JSON.parse(text) as T;
  } catch (err) {
    throw new Error(`non-JSON response: ${text.slice(0, 200)} (${(err as Error).message})`);
  }
}

/**
 * Build the JSON body the workstation /api/confirm expects. Mirrors the
 * shape produced by src/scanner/cli.ts so smoke tests match the production
 * client contract.
 */
export function buildConfirmBody(args: {
  sessionId: number;
  operator: string;
  payloadB64: string;
  payloadFnv: number;
  seqRange: [number, number];
  totalLen: number;
  sampleId?: string;
  deviceSn?: string;
}): string {
  return JSON.stringify(args);
}

/** Resolve a tmpfile inside lab-qr-airgap/tmp/, ensuring it exists. */
export function tmpDir(name: string): string {
  const dir = join(REPO_ROOT, "tmp", name);
  ensureDir(dir);
  return dir;
}
