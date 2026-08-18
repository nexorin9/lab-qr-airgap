// LIS HTTP client — POST {LIS_BASE_URL}/lis/import with exponential backoff
// and circuit-breaker protection.
//
// Failure semantics (mapped to LisClientError.category):
//   - timeout              → single 5s AbortController; not retried
//   - network_error        → DNS / socket reset / connection refused; retried
//   - http_4xx             → client error; NEVER retried (re-encoding wouldn't help)
//   - http_5xx             → server error; retried with backoff 200ms / 400ms / 800ms
//   - parse_error          → response body not parseable as LisImportResponse
//
// Retries: at most `MAX_ATTEMPTS` total attempts (default 3, includes the
// first try). After exhaustion the failure is propagated with category
// 'retry_exhausted' (audit_classifier picks that up downstream). The
// caller MUST record this in SQLite — there is no silent success.
//
// Circuit breaker (Task 23):
//   - 5 consecutive failures trips the breaker (default threshold).
//   - Open state rejects calls immediately with CircuitOpenError for 30s.
//   - After 30s a single half-open probe is allowed; success closes the
//     breaker, failure re-opens for another 30s.
//   - The breaker is per-process (getDefaultCircuitBreaker). Tests inject
//     their own to isolate state.

import type {
  LisClientError,
  LisImportBody,
  LisImportResponse,
} from "./types.js";
import {
  CircuitBreaker,
  CircuitOpenError,
  getDefaultCircuitBreaker,
} from "./circuit_breaker.js";

export const MAX_ATTEMPTS = 3;
export const BACKOFF_MS: readonly number[] = [200, 400, 800];
export const DEFAULT_TIMEOUT_MS = 5_000;

/**
 * Throw when a LIS write cannot succeed and the caller should mark the
 * session as `pending_confirm` for human follow-up. `category` is the
 * audit_classifier input; `attempts` is how many tries we burned.
 */
export class LisImportError extends Error {
  readonly category: LisClientError["category"] | "retry_exhausted";
  readonly httpStatus: number | null;
  readonly attempts: number;
  constructor(detail: LisClientError, attempts: number) {
    super(detail.message);
    this.name = "LisImportError";
    this.category =
      detail.category === "http_5xx" || detail.category === "network_error"
        ? attempts >= MAX_ATTEMPTS
          ? "retry_exhausted"
          : detail.category
        : detail.category;
    this.httpStatus = detail.httpStatus;
    this.attempts = attempts;
  }
}

export interface LisImportOptions {
  /** Override the LIS endpoint (defaults to LIS_BASE_URL env or 127.0.0.1:7100). */
  baseUrl?: string;
  /** Bearer token; defaults to LIS_BEARER env. */
  bearer?: string;
  /** Override per-attempt timeout (ms). */
  timeoutMs?: number;
  /** Inject an AbortSignal for caller-level cancellation. */
  signal?: AbortSignal;
  /** Override retry count (defaults to MAX_ATTEMPTS). */
  maxAttempts?: number;
  /** Override backoff schedule; useful for tests. */
  backoffMs?: readonly number[];
  /** Test seam — supply a custom fetch (e.g. node:http stub). */
  fetcher?: typeof fetch;
  /** Test seam — sleep function (ms → Promise<void>). */
  sleeper?: (ms: number) => Promise<void>;
  /**
   * Inject a circuit breaker. Defaults to the process singleton
   * (getDefaultCircuitBreaker). Tests should always inject to avoid
   * cross-test pollution.
   */
  circuitBreaker?: CircuitBreaker;
}

function readEnv(name: string): string | undefined {
  // Lazy reader — keep the client pure for tests.
  if (typeof process !== "undefined" && process.env) {
    return process.env[name];
  }
  return undefined;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * POST the import body to the LIS. Returns the parsed response on success.
 * Throws `LisImportError` on any non-2xx or transport failure, or
 * `CircuitOpenError` if the breaker is open.
 *
 * Failure handling policy:
 *   - Circuit breaker is consulted first. If open, throws CircuitOpenError
 *     without doing any I/O.
 *   - 4xx is treated as a permanent failure (no retry), 5xx and network
 *     errors are retried with backoff until `maxAttempts` is exhausted.
 *   - Each failed attempt (5xx / network / timeout) bumps the breaker;
 *     a successful response resets it.
 */
export async function lisImport(
  body: LisImportBody,
  opts: LisImportOptions = {},
): Promise<LisImportResponse> {
  const baseUrl = opts.baseUrl ?? readEnv("LIS_BASE_URL") ?? "http://127.0.0.1:7100";
  const bearer = opts.bearer ?? readEnv("LIS_BEARER") ?? "";
  const maxAttempts = Math.max(1, opts.maxAttempts ?? MAX_ATTEMPTS);
  const backoff = opts.backoffMs ?? BACKOFF_MS;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetcher = opts.fetcher ?? globalThis.fetch;
  const sleeper = opts.sleeper ?? defaultSleep;
  const breaker = opts.circuitBreaker ?? getDefaultCircuitBreaker();
  const url = `${stripTrailingSlash(baseUrl)}/lis/import`;

  // Breaker check — fast-fail before opening a socket.
  breaker.tryAcquire();

  let lastError: LisClientError | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    // Combine caller signal with our timeout signal.
    const onCallerAbort = () => controller.abort();
    if (opts.signal) {
      if (opts.signal.aborted) {
        controller.abort();
      } else {
        opts.signal.addEventListener("abort", onCallerAbort, { once: true });
      }
    }

    try {
      const res = await fetcher(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: bearer ? `Bearer ${bearer}` : "",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!res.ok) {
        const detail: LisClientError = {
          category: res.status >= 500 ? "http_5xx" : "http_4xx",
          httpStatus: res.status,
          attempts: attempt,
          message: `LIS responded ${res.status}`,
        };
        // 4xx is permanent; abort immediately. 4xx still counts as a
        // failure for the breaker so a misconfigured upstream can trip it.
        if (detail.category === "http_4xx") {
          breaker.recordFailure();
          throw new LisImportError(detail, attempt);
        }
        breaker.recordFailure();
        lastError = detail;
        await maybeSleep(sleeper, backoff, attempt, maxAttempts);
        continue;
      }

      const text = await res.text();
      let parsed: LisImportResponse;
      try {
        parsed = JSON.parse(text) as LisImportResponse;
      } catch (err) {
        breaker.recordFailure();
        throw new LisImportError(
          {
            category: "parse_error",
            httpStatus: res.status,
            attempts: attempt,
            message: `LIS response not parseable JSON: ${(err as Error).message}`,
          },
          attempt,
        );
      }
      if (!parsed.ok || typeof parsed.lis_sample_id !== "string") {
        breaker.recordFailure();
        throw new LisImportError(
          {
            category: "parse_error",
            httpStatus: res.status,
            attempts: attempt,
            message: "LIS response missing ok/lis_sample_id",
          },
          attempt,
        );
      }
      breaker.recordSuccess();
      return parsed;
    } catch (err) {
      if (err instanceof LisImportError) {
        throw err;
      }
      if (err instanceof CircuitOpenError) {
        // Co-tripping during the in-flight call — propagate up.
        throw err;
      }
      const isAbort = (err as { name?: string }).name === "AbortError";
      const detail: LisClientError = {
        category: isAbort ? "timeout" : "network_error",
        httpStatus: null,
        attempts: attempt,
        message: isAbort
          ? `LIS request timed out after ${timeoutMs}ms`
          : `LIS transport error: ${(err as Error).message}`,
      };
      // Timeout is permanent — retrying a hung LIS just hangs again.
      // Network errors are retried and also bump the breaker.
      breaker.recordFailure();
      if (detail.category === "timeout") {
        throw new LisImportError(detail, attempt);
      }
      lastError = detail;
      await maybeSleep(sleeper, backoff, attempt, maxAttempts);
    } finally {
      clearTimeout(timer);
      if (opts.signal) {
        opts.signal.removeEventListener("abort", onCallerAbort);
      }
    }
  }

  throw new LisImportError(
    lastError ?? {
      category: "network_error",
      httpStatus: null,
      attempts: 0,
      message: "no attempts made",
    },
    maxAttempts,
  );
}

async function maybeSleep(
  sleeper: (ms: number) => Promise<void>,
  backoff: readonly number[],
  attempt: number,
  maxAttempts: number,
): Promise<void> {
  // No sleep after the final attempt — propagate immediately.
  if (attempt >= maxAttempts) return;
  const idx = Math.min(attempt - 1, backoff.length - 1);
  await sleeper(backoff[idx]!);
}

function stripTrailingSlash(s: string): string {
  return s.endsWith("/") ? s.slice(0, -1) : s;
}

// Re-export for convenience so callers can avoid a separate import.
export { CircuitBreaker, CircuitOpenError } from "./circuit_breaker.js";
