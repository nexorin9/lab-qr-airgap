// State machine for lab-qr-airgap workstation sessions.
//
// Lifecycle:
//
//   draft  ──────────► pending_confirm  ──────────► lis_written
//     ▲                       │
//     │                       │
//     └──────────────── rejected
//
// - `draft`           : scanner has captured the first frame(s); peel not
//                       yet complete. Frames may be arriving.
// - `pending_confirm` : peel + FNV-1a both succeeded; workstation is
//                       waiting on the human reviewer to press 「确认写 LIS」
//                       or 「退回」.
// - `lis_written`     : reviewer pressed confirm AND the LIS POST returned
//                       2xx. Terminal success state.
// - `rejected`        : terminal failure state — either hash mismatch,
//                       missing fields, or the reviewer explicitly rejected
//                       it. Frame-range evidence is preserved so the
//                       rejection is auditable.
//
// Transitions are gated here, not in callers. The store layer (sqlite.ts)
// is a dumb persistor; this file is where the rules live. Calling
// `transition()` with an illegal (from, to) pair throws InvalidTransition
// so the caller can surface it as a 409 in the API layer.

import type { StoreHandle, SessionStatus } from "./sqlite.js";

/** Allowed (from, to) pairs — keep this exhaustive; tests assert it. */
const ALLOWED: ReadonlyMap<SessionStatus, ReadonlySet<SessionStatus>> = new Map([
  ["draft", new Set<SessionStatus>(["pending_confirm", "rejected"])],
  ["pending_confirm", new Set<SessionStatus>(["lis_written", "rejected"])],
  // Terminal states — no outbound edges.
  ["lis_written", new Set<SessionStatus>()],
  ["rejected", new Set<SessionStatus>()],
]);

/** Thrown when a transition is not in ALLOWED. */
export class InvalidTransitionError extends Error {
  readonly from: SessionStatus;
  readonly to: SessionStatus;
  constructor(from: SessionStatus, to: SessionStatus) {
    super(`Invalid transition: ${from} → ${to}`);
    this.name = "InvalidTransitionError";
    this.from = from;
    this.to = to;
  }
}

/** Optional human attribution recorded alongside the audit row. */
export interface TransitionAttribution {
  /** Name of the operator who pressed the button (or null for system-only events). */
  operator: string | null;
  /** Reason string (e.g. 'hash_mismatch', 'missing_field', 'lis_unreachable'); null otherwise. */
  reason: string | null;
}

/**
 * Apply a state transition. Validates the (from, to) pair against
 * ALLOWED, then atomically updates the session row and writes an audit
 * entry. If the session is currently in a state other than `from`, the
 * call throws InvalidTransitionError so the API layer can return 409
 * instead of silently overwriting.
 *
 * Reason strings should come from a small whitelist (`hash_mismatch`,
 * `missing_field`, `lis_unreachable`, `manual_reject`, …) so the audit
 * query layer (Task 24) can filter on them deterministically.
 */
export function transition(
  store: StoreHandle,
  sessionId: number,
  from: SessionStatus,
  to: SessionStatus,
  attribution: TransitionAttribution = { operator: null, reason: null },
): void {
  if (!ALLOWED.has(from)) {
    throw new InvalidTransitionError(from, to);
  }
  const allowedTargets = ALLOWED.get(from)!;
  if (!allowedTargets.has(to)) {
    throw new InvalidTransitionError(from, to);
  }

  const current = store.getSession(sessionId);
  if (!current) {
    throw new Error(`transition: unknown session_id=${sessionId}`);
  }
  if (current.status !== from) {
    throw new InvalidTransitionError(current.status, to);
  }

  store.setStatus(sessionId, to, attribution.reason);
  // Update the session's operator column when attribution carries one, so
  // the audit trail and the visible status row agree (Task 10 surfaces
  // operator in the confirm panel and idempotent confirm responses).
  if (attribution.operator) {
    store.raw
      .prepare(`UPDATE sessions SET operator = ?, updated_at = ? WHERE session_id = ?`)
      .run(attribution.operator, new Date().toISOString(), sessionId);
  }
  store.appendAudit({
    session_id: sessionId,
    event: `transition:${from}->${to}`,
    payload_json: JSON.stringify({
      from,
      to,
      operator: attribution.operator,
      reason: attribution.reason,
      occurred_at: new Date().toISOString(),
    }),
    occurred_at: new Date().toISOString(),
    operator: attribution.operator,
    reason: attribution.reason,
  });
}

/**
 * Convenience wrapper: capture the first frame(s) and mark the session
 * `pending_confirm`. Idempotent — calling it after the session is already
 * past `draft` is a no-op so re-scans don't re-fire audit rows.
 */
export function markPeeled(
  store: StoreHandle,
  sessionId: number,
  attribution: TransitionAttribution = { operator: null, reason: null },
): void {
  const current = store.getSession(sessionId);
  if (!current) {
    throw new Error(`markPeeled: unknown session_id=${sessionId}`);
  }
  if (current.status !== "draft") {
    return; // already past draft; re-scan is harmless.
  }
  transition(store, sessionId, "draft", "pending_confirm", attribution);
}

/**
 * Reject the session from whatever state it's in. Convenience used by
 * the hash-mismatch path and the manual reject button. Idempotent: if
 * the session is already `rejected`, this is a no-op.
 */
export function reject(
  store: StoreHandle,
  sessionId: number,
  attribution: TransitionAttribution,
): void {
  const current = store.getSession(sessionId);
  if (!current) {
    throw new Error(`reject: unknown session_id=${sessionId}`);
  }
  if (current.status === "rejected") {
    return;
  }
  transition(store, sessionId, current.status, "rejected", attribution);
}