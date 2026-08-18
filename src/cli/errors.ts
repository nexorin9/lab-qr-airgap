// Unified exit-code contract for `lab-qr-airgap`.
//
// spec.md「## 错误流」明确约定失败语义；本模块把错误码下沉到 CLI 出口，
// 让脚本（demo.sh、cron、CI）能按 exit code 决策而不是 grep stderr。
//
//   0  成功
//   1  通用（unexpected，未分类的运行时错误）
//   2  schema 校验失败（LabRecord 字段缺失 / 类型错 / 非法 enum）
//   3  hash 不匹配（FNV-1a mismatch，扫码完成但整批退回）
//   4  LIS 写入失败（重试耗尽 / 4xx / circuit-open）
//   5  网络不可达（DNS / TCP refused / TLS 错误）
//
// 设计原则：
//   - 所有 sub-command 抛出的异常统一走 mapErrorToExit(err) → process.exit(code)
//   - 错误码字段（err.code）或错误名（err.name）双通道识别
//   - 提供 typed Error 子类方便上层 catch 后保留语义

export const ExitCode = {
  SUCCESS: 0,
  GENERIC: 1,
  SCHEMA: 2,
  HASH_MISMATCH: 3,
  LIS_WRITE: 4,
  NETWORK: 5,
} as const;

export type ExitCodeValue = (typeof ExitCode)[keyof typeof ExitCode];

export const EXIT_CODE_NAMES: Record<ExitCodeValue, string> = {
  [ExitCode.SUCCESS]: "success",
  [ExitCode.GENERIC]: "generic_error",
  [ExitCode.SCHEMA]: "schema_validation_failed",
  [ExitCode.HASH_MISMATCH]: "hash_mismatch",
  [ExitCode.LIS_WRITE]: "lis_write_failed",
  [ExitCode.NETWORK]: "network_unreachable",
};

/**
 * Thrown by action handlers to signal the desired process exit code without
 * calling process.exit() directly. `runCli` catches this and uses `code` as
 * its return value — keeps the bin/test path consistent and survives
 * process.exit interception (vitest, signal handlers).
 */
export class CliExitError extends Error {
  constructor(public readonly code: number, message?: string) {
    super(message ?? `cli exit ${code}`);
    this.name = "CliExitError";
    (this as unknown as { cliExit: true }).cliExit = true;
  }
}

// --- Typed error subclasses ----------------------------------------------

export class SchemaValidationError extends Error {
  readonly code = "SCHEMA_VALIDATION_FAILED" as const;
  constructor(message: string, public readonly missing?: readonly string[]) {
    super(message);
    this.name = "SchemaValidationError";
  }
}

export class HashMismatchCliError extends Error {
  readonly code = "HASH_MISMATCH" as const;
  constructor(
    message: string,
    public readonly evidence?: {
      sessionId: number;
      seqRange: readonly [number, number];
      expectedFnv: number;
      actualFnv: number;
    },
  ) {
    super(message);
    this.name = "HashMismatchCliError";
  }
}

export class LisWriteError extends Error {
  readonly code = "LIS_WRITE_FAILED" as const;
  constructor(
    message: string,
    public readonly detail?: {
      category?: string;
      httpStatus?: number;
      attempts?: number;
    },
  ) {
    super(message);
    this.name = "LisWriteError";
  }
}

export class NetworkUnreachableError extends Error {
  readonly code = "NETWORK_UNREACHABLE" as const;
  constructor(message: string, public readonly detail?: { host?: string; port?: number }) {
    super(message);
    this.name = "NetworkUnreachableError";
  }
}

// --- Mapping --------------------------------------------------------------

/**
 * 把任意 thrown value 映射到 ExitCode。识别顺序：
 *   1) err.code 字段（typed error 子类携带的稳定契约）
 *   2) err.name（与既有 scanner/cli.ts 的 HashMismatchError 兼容）
 *   3) err.message 关键字（兜底；只用作 best-effort 推断）
 *   4) 兜底：ExitCode.GENERIC
 */
export function mapErrorToExit(err: unknown): ExitCodeValue {
  if (err === null || err === undefined) return ExitCode.SUCCESS;

  if (typeof err === "object") {
    const e = err as { code?: unknown; name?: unknown; message?: unknown };

    if (e.code === "SCHEMA_VALIDATION_FAILED") return ExitCode.SCHEMA;
    if (e.code === "HASH_MISMATCH") return ExitCode.HASH_MISMATCH;
    if (e.code === "LIS_WRITE_FAILED") return ExitCode.LIS_WRITE;
    if (e.code === "NETWORK_UNREACHABLE") return ExitCode.NETWORK;

    if (e.name === "SchemaValidationError") return ExitCode.SCHEMA;
    if (e.name === "HashMismatchError" || e.name === "HashMismatchCliError") {
      return ExitCode.HASH_MISMATCH;
    }
    if (e.name === "LisImportError" || e.name === "LisWriteError") {
      return ExitCode.LIS_WRITE;
    }
    if (e.name === "CircuitOpenError") return ExitCode.LIS_WRITE;
    if (e.name === "NetworkUnreachableError") return ExitCode.NETWORK;

    // best-effort 推断：仅在 e.message 为 string 时使用
    if (typeof e.message === "string") {
      const m = e.message.toLowerCase();
      if (
        m.includes("schema") ||
        m.includes("missing field") ||
        m.includes("missing required") ||
        m.includes("invalid labrecord")
      ) {
        return ExitCode.SCHEMA;
      }
      if (m.includes("hash mismatch") || m.includes("fnv")) {
        return ExitCode.HASH_MISMATCH;
      }
      if (
        m.includes("lis") &&
        (m.includes("fail") ||
          m.includes("error") ||
          m.includes("4xx") ||
          m.includes("5xx") ||
          m.includes("retry") ||
          m.includes("circuit"))
      ) {
        return ExitCode.LIS_WRITE;
      }
      if (
        m.includes("network") ||
        m.includes("econnrefused") ||
        m.includes("enotfound") ||
        m.includes("etimedout") ||
        m.includes("fetch failed") ||
        m.includes("unable to connect")
      ) {
        return ExitCode.NETWORK;
      }
    }
  }

  return ExitCode.GENERIC;
}

/**
 * 把错误按 exit code 写出到 stderr 然后退出进程。
 * `prefix` 用于在 stderr 行首加 `[encode]` / `[scan]` / `[api]` / `[mock-lis]`。
 */
export function exitWithError(prefix: string, err: unknown): never {
  const code = mapErrorToExit(err);
  const message = err instanceof Error ? err.message : String(err);
  const codeName = EXIT_CODE_NAMES[code];
  process.stderr.write(`[${prefix}] ${message} (exit=${code} ${codeName})\n`);
  process.exit(code);
}

/**
 * 把 exit code + 错误消息打印到 stderr，但不退出进程（供测试断言）。
 */
export function formatError(prefix: string, err: unknown): { code: ExitCodeValue; line: string } {
  const code = mapErrorToExit(err);
  const message = err instanceof Error ? err.message : String(err);
  const codeName = EXIT_CODE_NAMES[code];
  return {
    code,
    line: `[${prefix}] ${message} (exit=${code} ${codeName})`,
  };
}