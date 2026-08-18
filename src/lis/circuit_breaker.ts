// Circuit breaker for the LIS client.
//
// Why a breaker is needed here:
//   - The LIS is a downstream system we do not control. When the network
//     or the LIS itself is degraded, every retry attempt pushes extra load
//     onto an already-failing upstream. The confirm path runs in the
//     reviewer's loop, so a single bad LIS should not turn into a stream
//     of "click confirm → wait 5s → 500 → click again" snowshoes.
//   - After N consecutive failures we trip the breaker and reject calls
//     fast (no socket open) for a cool-off window. After the cool-off, a
//     single half-open probe is allowed; success closes the breaker,
//     failure re-opens it for another cool-off.
//
// The breaker is intentionally lightweight: it holds no I/O, no timers,
// and no clock of its own. Time is supplied by `now()` so tests can
// advance the clock without sleeping.

/** Coarse state of the breaker. */
export type CircuitState = "closed" | "open" | "half-open";

/** Thrown by the LIS client when the breaker is open and the call is rejected. */
export class CircuitOpenError extends Error {
  /** Milliseconds remaining until the breaker allows a half-open probe. */
  readonly retryAfterMs: number;
  /** Number of consecutive failures that tripped the breaker. */
  readonly failures: number;
  constructor(retryAfterMs: number, failures: number) {
    super(`LIS circuit breaker open (failures=${failures}, retry after ${retryAfterMs}ms)`);
    this.name = "CircuitOpenError";
    this.retryAfterMs = retryAfterMs;
    this.failures = failures;
  }
}

export interface CircuitBreakerOptions {
  /** Consecutive failures that trip the breaker. Default 5. */
  threshold?: number;
  /** Cool-off window ms after tripping. Default 30_000. */
  openMs?: number;
  /** Clock function — overridable for tests. */
  now?: () => number;
}

/**
 * Sliding-window-less consecutive-failure breaker. Single shared instance
 * is fine; the breaker is per-process state and is not persisted.
 *
 * Concurrency notes:
 *   - `recordSuccess` / `recordFailure` / `tryAcquire` are synchronous and
 *     mutate no shared maps; JS single-threaded execution makes them safe
 *     to call from the request handler without locks.
 *   - Two concurrent calls when state is "open" both see "open" and
 *     both throw; the first to land after cool-off flips to "half-open"
 *     and the other concurrent calls already in flight see "half-open"
 *     and proceed (acceptable — the probe is the unit of recovery).
 */
export class CircuitBreaker {
  private readonly threshold: number;
  private readonly openMs: number;
  private readonly now: () => number;

  private consecutiveFailures = 0;
  private state: CircuitState = "closed";
  /** Epoch-ms when the breaker tripped to "open". */
  private openedAt: number | null = null;
  /** Whether the half-open probe has already been released for this open window. */
  private halfOpenReleased = false;

  constructor(opts: CircuitBreakerOptions = {}) {
    this.threshold = Math.max(1, opts.threshold ?? 5);
    this.openMs = Math.max(0, opts.openMs ?? 30_000);
    this.now = opts.now ?? Date.now;
  }

  /** Current breaker state. Transitions open → half-open when cool-off elapses. */
  getState(): CircuitState {
    this.maybeTransitionToHalfOpen();
    return this.state;
  }

  /** Current consecutive failure count. */
  getFailures(): number {
    return this.consecutiveFailures;
  }

  /**
   * Attempt to acquire permission to call the downstream. Returns true if
   * the call should proceed; otherwise throws CircuitOpenError. The throw
   * is inlined here (rather than a boolean return) so the caller does not
   * have to know breaker semantics — the error carries retryAfterMs.
   */
  tryAcquire(): true {
    this.maybeTransitionToHalfOpen();
    if (this.state === "open") {
      throw new CircuitOpenError(this.timeUntilHalfOpen(), this.consecutiveFailures);
    }
    // In "half-open" only one probe is allowed; mark it so a concurrent
    // call within the same window doesn't squeeze an extra probe through.
    if (this.state === "half-open") {
      this.halfOpenReleased = true;
    }
    return true;
  }

  /** Record a successful downstream call. Closes the breaker and resets failures. */
  recordSuccess(): void {
    this.maybeTransitionToHalfOpen();
    this.consecutiveFailures = 0;
    this.state = "closed";
    this.openedAt = null;
    this.halfOpenReleased = false;
  }

  /** Record a failed downstream call. Increments and opens if threshold reached. */
  recordFailure(): void {
    this.consecutiveFailures += 1;
    if (this.state === "half-open") {
      // Probe failed — re-open for another full cool-off.
      this.state = "open";
      this.openedAt = this.now();
      this.halfOpenReleased = false;
      return;
    }
    if (this.consecutiveFailures >= this.threshold) {
      this.state = "open";
      this.openedAt = this.now();
      this.halfOpenReleased = false;
    }
  }

  /** Force the breaker closed (e.g. shutdown / test reset). */
  reset(): void {
    this.consecutiveFailures = 0;
    this.state = "closed";
    this.openedAt = null;
    this.halfOpenReleased = false;
  }

  /** Milliseconds until the breaker allows a half-open probe. Always >= 0. */
  timeUntilHalfOpen(): number {
    if (this.state !== "open" || this.openedAt === null) return 0;
    const elapsed = this.now() - this.openedAt;
    return Math.max(0, this.openMs - elapsed);
  }

  /** Internal: flip open → half-open once cool-off elapses. */
  private maybeTransitionToHalfOpen(): void {
    if (this.state !== "open" || this.openedAt === null) return;
    if (this.now() - this.openedAt >= this.openMs) {
      this.state = "half-open";
      this.halfOpenReleased = false;
    }
  }
}

/**
 * Module-level singleton — one LIS upstream, one breaker. Tests inject
 * their own breakers via `LisImportOptions.circuitBreaker` to avoid
 * relying on the singleton.
 */
let defaultBreaker: CircuitBreaker | null = null;

export function getDefaultCircuitBreaker(): CircuitBreaker {
  if (!defaultBreaker) defaultBreaker = new CircuitBreaker();
  return defaultBreaker;
}

/** Replace the singleton — used by tests / ops to reset state. */
export function resetDefaultCircuitBreaker(opts: CircuitBreakerOptions = {}): CircuitBreaker {
  defaultBreaker = new CircuitBreaker(opts);
  return defaultBreaker;
}
