// Audit classifier — maps LIS client errors to the audit category / event
// / HTTP status / UI text the workstation stores in SQLite and surfaces
// to the reviewer.
//
// Why a dedicated module (not inline in server.ts):
//   - The categorization is product policy: which failures count as
//     "retry_exhausted" vs "network_error" affects the reviewer's mental
//     model and the audit query reports (Task 26). Keeping the policy in
//     one file makes it easy to reason about and easy to test.
//   - The mapping is pure (input error → output category); 100% unit
//     testable without spinning up an HTTP server.
//
// spec.md 「## 错误流」 + audit 表约定：reason 字段枚举限定到
//   retry | retry_exhausted | client_error | circuit_open | network_error
// event 字段则在 audit_classifier 里给出可读事件名供 SQLite 写入。

import { CircuitOpenError } from "./circuit_breaker.js";
import { LisImportError } from "./client.js";

/** Audit reason category — kept in `audit.reason` for query filters. */
export type AuditCategory =
  | "retry"
  | "retry_exhausted"
  | "client_error"
  | "circuit_open"
  | "network_error";

/** Audit event name — kept in `audit.event` for human-readable timeline. */
export type AuditEvent =
  | "lis_retry"
  | "lis_retry_exhausted"
  | "lis_client_error"
  | "lis_circuit_open"
  | "lis_network_error"
  | "lis_timeout";

/**
 * Map a thrown LIS client error to an audit category. Recognised shapes:
 *   - CircuitOpenError         → "circuit_open"
 *   - LisImportError 5xx       → "retry_exhausted" if attempts >= MAX_ATTEMPTS,
 *                                otherwise "retry"
 *   - LisImportError 4xx       → "client_error"
 *   - LisImportError timeout   → "network_error"
 *   - LisImportError network   → "network_error"
 *   - LisImportError parse     → "client_error"
 *   - unknown error            → "network_error" (defensive default)
 *
 * Pure function — safe to call from anywhere.
 */
export function mapErrorToAuditCategory(err: unknown): AuditCategory {
  if (err instanceof CircuitOpenError) return "circuit_open";

  if (err instanceof LisImportError) {
    switch (err.category) {
      case "http_4xx":
      case "parse_error":
        return "client_error";
      case "retry_exhausted":
        // The client collapsed 5xx/network_error after MAX_ATTEMPTS into
        // `retry_exhausted`; report that as the category.
        return "retry_exhausted";
      case "http_5xx":
      case "network_error":
        // Mid-loop throw — caller is expected to retry. This is the
        // "retry" branch: the error is transient and the caller may still
        // bump the attempt count.
        return "retry";
      case "timeout":
        return "network_error";
      default:
        return "network_error";
    }
  }

  // Defensive: any unrecognised error is reported as network_error so the
  // audit trail never silently swallows a problem.
  return "network_error";
}

/**
 * Map an error to a human-readable audit event name. Mirrors the category
 * but is friendlier when scanning the audit timeline.
 */
export function mapErrorToAuditEvent(err: unknown): AuditEvent {
  if (err instanceof CircuitOpenError) return "lis_circuit_open";

  if (err instanceof LisImportError) {
    switch (err.category) {
      case "http_4xx":
        return "lis_client_error";
      case "parse_error":
        return "lis_client_error";
      case "retry_exhausted":
        return "lis_retry_exhausted";
      case "http_5xx":
        // Mid-loop 5xx — the caller (or the loop) is still going to retry.
        return "lis_retry";
      case "network_error":
        return "lis_network_error";
      case "timeout":
        return "lis_timeout";
      default:
        return "lis_network_error";
    }
  }

  return "lis_network_error";
}

/**
 * Map an error to the HTTP status the API server should return to the
 * browser SPA. The SPA consumes this to decide whether to show the
 * "transient retry" prompt or the "permanent — call 信息科" prompt.
 *
 *   circuit_open       → 503 (Service Unavailable; Retry-After header)
 *   retry_exhausted    → 200 (treat as pending_confirm; SPA keeps panel)
 *   client_error       → 502 (Bad Gateway; LIS rejected our payload)
 *   network_error      → 200 (transient; SPA keeps panel)
 *   unknown            → 500
 */
export function mapErrorToHttpStatus(err: unknown): number {
  const category = mapErrorToAuditCategory(err);
  switch (category) {
    case "circuit_open":
      return 503;
    case "retry_exhausted":
      return 200;
    case "client_error":
      return 502;
    case "network_error":
      return 200;
    case "retry":
      return 200;
    default:
      return 500;
  }
}

/**
 * Map an error to a short Chinese UI message the SPA can render. Keeping
 * the user-facing strings here means the API server doesn't need to ship
 * a copy.
 */
export function mapErrorToUiText(err: unknown): string {
  const category = mapErrorToAuditCategory(err);
  switch (category) {
    case "circuit_open":
      return "LIS 暂时不可用，自动熔断中，请稍后重试";
    case "retry_exhausted":
      return "LIS 重试失败，请稍后重试或联系信息科";
    case "client_error":
      return "LIS 拒绝本次写入（参数或凭证错误），请联系信息科";
    case "network_error":
      return "网络抖动，请稍后重试";
    case "retry":
      return "正在重试 LIS";
    default:
      return "未知错误，请联系信息科";
  }
}
