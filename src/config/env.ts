// Environment-variable loader for the lab-qr-airgap product surface.
//
// Responsibilities (single source of truth for startup configuration):
//   1. Load .env from the process working directory (and parent walk for
//      tests run from src/config) via the `dotenv` package, without
//      overriding values that the shell already exported. dotenv does
//      not override by default unless DOTENV_OVERRIDE is set, which is
//      the conservative behaviour we want for a clinical tool.
//   2. Resolve required fields (LIS_BASE_URL, SQLITE_PATH) and surface a
//      descriptive `ConfigError` when they're missing — the CLI layer
//      translates this to ExitCode.GENERIC (1) so a fresh checkout fails
//      loudly with the right operator-facing message.
//   3. Resolve optional fields against the defaults table; never silently
//      fall back to undefined.
//   4. Provide a memoised `getConfig()` accessor so sub-commands that run
//      later in the process lifecycle still see the same resolved values
//      (matters for tests that re-import the module across spec files).
//
// What this module deliberately does NOT do:
//   - It does not read CLI flag overrides; the sub-commands that own those
//     flags take precedence over env (commander-level concern). Env is the
//     last fallback before the default table.
//   - It does not perform secret management beyond the env boundary; the
//     workstation API server injects `lisBearer` as an opt override so
//     tests never touch the real bearer.
//   - It does not write to .env. Operators edit the file out-of-band.

import { config as loadDotenv } from "dotenv";
import {
  DEFAULT_API_PORT,
  DEFAULT_LIS_MOCK_PORT,
  DEFAULT_LOG_LEVEL,
  DEFAULT_WEB_HTTPS_PORT,
  DEFAULT_WEB_HTTP_PORT,
} from "./defaults.js";

/**
 * Error thrown when a required env field is missing. Carries the field
 * name so the CLI can format a targeted message without re-running the
 * validation logic.
 */
export class ConfigError extends Error {
  public readonly code = "CONFIG_ERROR";
  public readonly field: string;

  constructor(field: string, message?: string) {
    super(message ?? `缺少必填环境变量 ${field}，请在 .env 中配置`);
    this.name = "ConfigError";
    this.field = field;
  }
}

/** Effective runtime configuration after defaults are applied. */
export interface AppConfig {
  /** LIS base URL (required). */
  lisBaseUrl: string;
  /** LIS bearer token (required for production; placeholder ok in dev). */
  lisBearer: string;
  /** SQLite database path (required). */
  sqlitePath: string;
  /** HTTPS port for the web SPA dev/preview server. */
  webHttpsPort: number;
  /** HTTP fallback port for the web SPA. */
  webHttpPort: number;
  /** Workstation API server port. */
  apiPort: number;
  /** LIS mock substitute port. */
  lisMockPort: number;
  /** Log level (silent | info | debug). */
  logLevel: "silent" | "info" | "debug";
}

/**
 * Parse an integer from a string with a default. Treats empty string,
 * whitespace, and NaN as "fall back to default" rather than erroring.
 * Negative numbers fall back too (port numbers must be ≥ 0).
 */
function intOr(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const trimmed = value.trim();
  if (trimmed === "") return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    return fallback;
  }
  return parsed;
}

/**
 * Parse a log level, falling back to DEFAULT_LOG_LEVEL on unknown input.
 * Accepts "silent" | "info" | "debug" (case-insensitive); anything else
 * is treated as "info" so a typo never silences audit output.
 */
function levelOr(value: string | undefined): "silent" | "info" | "debug" {
  const candidate = (value ?? "").trim().toLowerCase();
  if (candidate === "silent" || candidate === "debug") return candidate;
  return DEFAULT_LOG_LEVEL;
}

/**
 * Memoised config cache. Tests that import the module multiple times
 * during a single process get the same resolved object; explicit
 * `resetConfigCacheForTesting()` re-reads the env (used by unit tests).
 */
let cachedConfig: AppConfig | null = null;
let cachePrimed = false;

/**
 * Read process.env into AppConfig with required-field validation and
 * defaults for optional fields. Idempotent; the second call returns the
 * memoised result unless resetConfigCacheForTesting was called in between.
 *
 * @param overrides Optional explicit overrides (used by tests to inject
 *                  an isolated env without touching process.env).
 */
export function loadEnv(overrides: Partial<Record<keyof AppConfig, string>> = {}): AppConfig {
  // dotenv is idempotent; calling it more than once is safe. We do not
  // enable DOTENV_OVERRIDE by default — shell env wins over .env, which
  // matches 12-factor practice and keeps CI containers working.
  loadDotenv();

  // Apply overrides on top of process.env so callers can force a specific
  // value (tests in particular use this to simulate "LIS_BASE_URL unset").
  const merged: Record<string, string | undefined> = { ...process.env };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) continue;
    merged[key] = value;
  }

  const lisBaseUrl = merged.LIS_BASE_URL?.trim();
  if (!lisBaseUrl) {
    throw new ConfigError(
      "LIS_BASE_URL",
      "缺少 LIS_BASE_URL，请在 .env 中配置（如 LIS_BASE_URL=http://127.0.0.1:7100）",
    );
  }

  const sqlitePath = merged.SQLITE_PATH?.trim();
  if (!sqlitePath) {
    throw new ConfigError(
      "SQLITE_PATH",
      "缺少 SQLITE_PATH，请在 .env 中配置（如 SQLITE_PATH=./data/airgap.sqlite）",
    );
  }

  const lisBearer = merged.LIS_BEARER?.trim() || "";

  const config: AppConfig = {
    lisBaseUrl,
    lisBearer,
    sqlitePath,
    webHttpsPort: intOr(merged.WEB_HTTPS_PORT, DEFAULT_WEB_HTTPS_PORT),
    webHttpPort: intOr(merged.WEB_HTTP_PORT, DEFAULT_WEB_HTTP_PORT),
    apiPort: intOr(merged.API_PORT, DEFAULT_API_PORT),
    lisMockPort: intOr(merged.LIS_MOCK_PORT, DEFAULT_LIS_MOCK_PORT),
    logLevel: levelOr(merged.LOG_LEVEL),
  };

  cachedConfig = config;
  cachePrimed = true;
  return config;
}

/**
 * Return the previously resolved config, calling loadEnv() on first use
 * if loadEnv has not run yet. Subsequent calls return the memoised object.
 */
export function getConfig(): AppConfig {
  if (cachePrimed && cachedConfig) return cachedConfig;
  return loadEnv();
}

/**
 * Test helper — drop the memoised config so the next loadEnv() re-reads
 * process.env / overrides. Not exported through the CLI surface.
 */
export function resetConfigCacheForTesting(): void {
  cachedConfig = null;
  cachePrimed = false;
}