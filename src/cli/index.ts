// lab-qr-airgap unified CLI entry — registers all subcommands on a single
// commander program. Invoked by bin/lab-qr-airgap.
//
// Subcommands:
//   encode    把 JSON 检验记录编码为 QR PNG 帧序列
//   scan      从 PNG 序列还原 LabRecord（离线兜底）
//   api       启动工作站 API 服务（7101 端口）
//   mock-lis  启动 LIS 替身 HTTP 服务（7100 端口；dev/演示用）
//   migrate   应用工作站 SQLite schema 迁移（默认 v0.1 + v0.2）
//
// Exit codes (src/cli/errors.ts):
//   0  success
//   1  generic
//   2  schema validation failed
//   3  hash mismatch
//   4  LIS write failed
//   5  network unreachable

import { Command } from "commander";
import { registerEncode } from "../encoder/cli.js";
import { registerScan } from "../scanner/cli.js";
import { registerApi } from "../api/server.js";
import { registerMockLis } from "../lis/mock-server.js";
import { registerMigrate } from "../store/migrate.js";
import {
  ExitCode,
  exitWithError,
  CliExitError,
  type ExitCodeValue,
} from "./errors.js";
import { ConfigError, getConfig } from "../config/index.js";

const PROGRAM_VERSION = "0.1.0";

/**
 * Build a fresh commander program with all four subcommands registered.
 * Used by both the unified bin entry and unit tests.
 */
export function createProgram(): Command {
  const program = new Command();

  program
    .name("lab-qr-airgap")
    .description(
      "检验扫码单向回传系统 CLI：隔离网段仪器通过 QR 流把结构化检验记录回传到工作站并写入 LIS。\n\n" +
        "五个子命令：encode（编码 QR 流）/ scan（扫码还原）/ api（启动 API 服务）/ mock-lis（启动 LIS 替身）/ migrate（应用 SQLite schema 迁移）。",
    )
    .version(PROGRAM_VERSION);

  registerEncode(program);
  registerScan(program);
  registerApi(program);
  registerMockLis(program);
  registerMigrate(program);

  program.addHelpText(
    "after",
    `\nExit codes:
  0  success
  1  generic error
  2  schema validation failed
  3  hash mismatch (FNV-1a)
  4  LIS write failed (retries exhausted / 4xx / circuit-open)
  5  network unreachable

Examples:
  lab-qr-airgap encode --in tests/golden/sample.json --out png:./out
  lab-qr-airgap scan  --png-dir ./out
  lab-qr-airgap api    --port 7101
  lab-qr-airgap mock-lis --port 7100
  lab-qr-airgap migrate --db-path ./data/airgap.sqlite --to v0.2
`,
  );

  return program;
}

/**
 * Recognise commander "expected" exits that should be treated as success:
 *   - commander.help              — top-level --help
 *   - commander.helpDisplayed     — some sub-command help paths
 *   - commander.version           — --version
 */
function isCommanderExit(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: string }).code;
  return (
    code === "commander.help" ||
    code === "commander.helpDisplayed" ||
    code === "commander.version"
  );
}

/**
 * Sentinel thrown by the process.exit interceptor below. Caught at the
 * outer boundary; the captured exit code becomes runCli's return value.
 */
const PROCESS_EXIT_SENTINEL = "__lab_qr_airgap_process_exit__";

/**
 * Run commander against the given argv (without the program name prefix).
 * Returns the exit code (never throws to the caller). Commander v12 still
 * calls `process.exit()` in some help / version paths despite
 * `exitOverride()`, so we additionally stub process.exit and capture the
 * code there — this also makes the function safe under vitest's process.exit
 * interceptor.
 */
export async function runCli(argv: readonly string[]): Promise<number> {
  // Startup configuration validation. Sub-commands that don't actually
  // need LIS (e.g. `scan --png-dir`, `encode --in file.json`) would
  // otherwise demand LIS_BASE_URL up front; we skip validation when
  // the operator only asked for --help / --version at the top level,
  // and we skip it for `scan` (offline decode) and `migrate` (pure
  // local SQLite) — those sub-commands are explicitly safe to run on
  // a workstation that has no LIS yet.
  if (!shouldSkipEnvValidation(argv)) {
    try {
      // Touch the config so missing-required-field errors surface before
      // commander starts its argument parse (operators see the message
      // immediately, not after typing a half-formed sub-command).
      getConfig();
    } catch (err) {
      if (err instanceof ConfigError) {
        process.stderr.write(`[config] ${err.message}\n`);
        return ExitCode.GENERIC;
      }
      throw err;
    }
  }

  const program = createProgram();
  program.exitOverride();

  let capturedExitCode: number = ExitCode.SUCCESS;
  const originalExit = process.exit;
  process.exit = ((code?: number | string | null) => {
    const numeric =
      typeof code === "number" && Number.isFinite(code) ? code : ExitCode.SUCCESS;
    capturedExitCode = numeric;
    const sentinel = new Error(PROCESS_EXIT_SENTINEL);
    throw sentinel;
  }) as typeof process.exit;

  try {
    try {
      // from: 'user' tells commander that argv is exactly the user-supplied
      // arguments (no program-name prefix). Without this, parseAsync treats
      // argv[0] as the program name and dispatches subcommand help at the
      // top level instead of the subcommand.
      await program.parseAsync(argv as string[], { from: "user" });
      return capturedExitCode;
    } catch (err) {
      if (isCommanderExit(err)) {
        // commander has already printed help / version; do not emit a second
        // "[cli] (outputHelp)" line.
        return ExitCode.SUCCESS;
      }
      if (err instanceof CliExitError) {
        // action handler signalled a graceful exit (success or business error)
        return err.code;
      }
      if (err instanceof Error && err.message === PROCESS_EXIT_SENTINEL) {
        return capturedExitCode;
      }
      if (err instanceof Error) {
        process.stderr.write(`[cli] ${err.message}\n`);
      }
      return ExitCode.GENERIC;
    }
  } finally {
    process.exit = originalExit;
  }
}

/**
 * Sub-commands that do not require LIS configuration at startup.
 * `scan` decodes QR PNG frames offline (no network), `migrate` is a
 * pure local SQLite operation, and the help/version flags obviously
 * need no env. Anything else (`encode`, `api`, `mock-lis`, or unknown
 * subcommands) demands LIS_BASE_URL + SQLITE_PATH up front so the
 * operator gets a clean failure on a fresh checkout.
 *
 * The flag check scans the full argv (not just argv[0]) so that
 * `encode --help` / `api --version` also bypass env validation —
 * commander handles help/version before any action runs.
 */
function shouldSkipEnvValidation(argv: readonly string[]): boolean {
  if (argv.length === 0) return true;
  for (const arg of argv) {
    if (
      arg === "--help" ||
      arg === "-h" ||
      arg === "--version" ||
      arg === "-V"
    ) {
      return true;
    }
  }
  const first = argv[0];
  return first === "scan" || first === "migrate";
}

// Allow `tsx src/cli/index.ts` and `tsx src/cli/index.ts encode ...` direct use.
if (import.meta.url === `file://${process.argv[1]}`) {
  runCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      exitWithError("cli", err);
    },
  );
}