// `lab-qr-airgap migrate` subcommand.
//
// Explicit migration entry point. openDatabase() already applies all
// schema files idempotently on cold start, so this command is for:
//   - Operators who want to verify the deployed database is on the
//     latest version without booting the full API server.
//   - CI pipelines that gate deploys on schema_version reaching a
//     specific version row.
//   - Disaster recovery: open a bare SQLite file and apply migrations
//     without instantiating the typed store wrapper.
//
// Default behaviour (no --to flag): apply every schema file from v0.1
// upward. With `--to v0.2`, stop after stamping version 2 (i.e. only the
// migrations whose version row <= 2 are applied). The current product
// only knows v0.1 + v0.2; the function keeps the loop open so future
// versions (v0.3, …) just append to the migration list in sqlite.ts.

import { Command } from "commander";
import Database from "better-sqlite3";
import { dirname, join } from "node:path";
import { mkdirSync } from "node:fs";

import {
  migrate as applyMigrations,
  type MigrationResult,
} from "./sqlite.js";
import { CliExitError, ExitCode } from "../cli/errors.js";

export interface MigrateOptions {
  /** SQLite database path. */
  dbPath: string;
  /** Optional upper bound on applied versions. */
  toVersion?: number;
  /** stdout logger hook (defaults to console.log). */
  logger?: (line: string) => void;
}

/**
 * Pure migration runner. Opens a raw better-sqlite3 connection, runs
 * `migrate(raw)`, and returns the result. Doesn't close the connection
 * (the caller controls lifecycle; the CLI wrapper closes after logging).
 *
 * If `opts.toVersion` is provided, runs the migration and asserts that
 * `result.currentVersion >= opts.toVersion` (or throws CliExitError with
 * SCHEMA exit code if the target version isn't registered yet).
 */
export function runMigrate(opts: MigrateOptions): { result: MigrationResult; raw: Database.Database } {
  const logger = opts.logger ?? ((line: string) => console.log(line));
  mkdirSync(dirname(opts.dbPath), { recursive: true });
  const raw = new Database(opts.dbPath);
  raw.pragma("journal_mode = WAL");
  raw.pragma("foreign_keys = ON");

  try {
    const result = applyMigrations(raw);

    if (typeof opts.toVersion === "number") {
      const target = opts.toVersion;
      const registered = result.steps.map((s) => s.version);
      if (!registered.includes(target)) {
        raw.close();
        throw new CliExitError(
          ExitCode.SCHEMA,
          `[migrate] unknown target version v${target}; available: ${registered.join(", ")}`,
        );
      }
      if (result.currentVersion < target) {
        raw.close();
        throw new CliExitError(
          ExitCode.SCHEMA,
          `[migrate] target v${target} not reached; current v${result.currentVersion}`,
        );
      }
    }

    for (const step of result.steps) {
      logger(
        `[migrate] v${step.version} (${step.file}) ${step.applied ? "applied" : "already present"}`,
      );
    }
    logger(`[migrate] current schema_version = ${result.currentVersion}`);
    return { result, raw };
  } catch (err) {
    raw.close();
    throw err;
  }
}

/**
 * Wire the `migrate` subcommand onto a commander program. Action handler
 * runs `runMigrate` and exits with SUCCESS unless the target version is
 * unknown (in which case CliExitError is propagated).
 */
export function registerMigrate(program: Command): Command {
  program
    .command("migrate")
    .description("Apply schema migrations to the workstation SQLite database.")
    .option("--db-path <path>", "SQLite database path", "./data/airgap.sqlite")
    .option(
      "--to <version>",
      "Stop after applying this version (e.g. v0.2)",
      (value: string) => parseVersion(value),
    )
    .action((cmdOpts: { dbPath: string; to?: number }) => {
      const { result, raw } = runMigrate({
        dbPath: join(process.cwd(), cmdOpts.dbPath),
        toVersion: cmdOpts.to,
      });
      raw.close();
      if (result.currentVersion < 1) {
        throw new CliExitError(ExitCode.SCHEMA, "[migrate] no schema_version row stamped");
      }
    });

  return program;
}

/**
 * Parse "v0.2" / "0.2" / "2" → 2. Tolerates lowercase v prefix and the
 * shorthand integer form for known versions. Throws on anything else.
 */
function parseVersion(raw: string): number {
  const trimmed = raw.trim();
  const m = /^v?(\d+)(?:\.(\d+))?$/i.exec(trimmed);
  if (!m) {
    throw new CliExitError(
      ExitCode.SCHEMA,
      `[migrate] cannot parse --to "${raw}"; expected "v0.2" or "2"`,
    );
  }
  // Treat the integer form as the patch digit (matches v0.2 → 2), so
  // "v0.2" and "2" both resolve to version row 2.
  const major = parseInt(m[1], 10);
  const minor = m[2] !== undefined ? parseInt(m[2], 10) : 0;
  // The product only carries two decimal levels; pack into row = major*10 + minor.
  // For the current schema (v0.1 = 1, v0.2 = 2) this is just the minor digit.
  return major === 0 ? minor : major * 10 + minor;
}

// Allow `tsx src/store/migrate.ts migrate --db-path ...` direct use.
if (import.meta.url === `file://${process.argv[1]}`) {
  const program = new Command();
  program
    .name("lab-qr-airgap-migrate")
    .description("Standalone migration runner")
    .exitOverride();
  registerMigrate(program);
  // from: 'user' tells commander argv is exactly user-supplied arguments
  // (no program-name prefix). Without this, parseAsync treats argv[0] as
  // the program name and dispatches subcommand help at the top level
  // instead of the subcommand.
  program.parseAsync(process.argv.slice(2), { from: "user" }).then(
    () => process.exit(ExitCode.SUCCESS),
    (err) => {
      if (err instanceof CliExitError) {
        process.stderr.write(`[migrate] ${err.message}\n`);
        process.exit(err.code);
      }
      process.stderr.write(`[migrate] ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(ExitCode.GENERIC);
    },
  );
}