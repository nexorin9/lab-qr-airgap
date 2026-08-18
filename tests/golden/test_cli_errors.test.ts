// Unit tests for src/cli/errors.ts + src/cli/index.ts.
//
// Covers:
//   - ExitCode constants and EXIT_CODE_NAMES mapping
//   - mapErrorToExit() for all six exit codes
//   - Typed error subclasses (SchemaValidationError / HashMismatchCliError /
//     LisWriteError / NetworkUnreachableError)
//   - createProgram() exposes 4 subcommands
//   - commander exit handling (--help / --version return ExitCode.SUCCESS)
//   - bin script existence + shebang
import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  ExitCode,
  EXIT_CODE_NAMES,
  ExitCodeValue,
  SchemaValidationError,
  HashMismatchCliError,
  LisWriteError,
  NetworkUnreachableError,
  mapErrorToExit,
  formatError,
} from "../../src/cli/errors.js";
import { createProgram, runCli } from "../../src/cli/index.js";

const PROJECT_ROOT = resolve(import.meta.dirname ?? __dirname, "..", "..");

describe("cli/errors.ts: ExitCode", () => {
  it("defines 6 stable exit codes", () => {
    expect(ExitCode.SUCCESS).toBe(0);
    expect(ExitCode.GENERIC).toBe(1);
    expect(ExitCode.SCHEMA).toBe(2);
    expect(ExitCode.HASH_MISMATCH).toBe(3);
    expect(ExitCode.LIS_WRITE).toBe(4);
    expect(ExitCode.NETWORK).toBe(5);
  });

  it("EXIT_CODE_NAMES maps every code to a non-empty string", () => {
    const codes = Object.values(ExitCode) as ExitCodeValue[];
    for (const c of codes) {
      expect(typeof EXIT_CODE_NAMES[c]).toBe("string");
      expect(EXIT_CODE_NAMES[c].length).toBeGreaterThan(0);
    }
  });
});

describe("cli/errors.ts: mapErrorToExit", () => {
  it("returns SUCCESS for null/undefined", () => {
    expect(mapErrorToExit(null)).toBe(ExitCode.SUCCESS);
    expect(mapErrorToExit(undefined)).toBe(ExitCode.SUCCESS);
  });

  it("returns GENERIC for unknown Error", () => {
    expect(mapErrorToExit(new Error("oh no"))).toBe(ExitCode.GENERIC);
  });

  it("maps typed error subclasses via .code field", () => {
    expect(mapErrorToExit(new SchemaValidationError("missing"))).toBe(ExitCode.SCHEMA);
    expect(mapErrorToExit(new HashMismatchCliError("mismatch"))).toBe(ExitCode.HASH_MISMATCH);
    expect(mapErrorToExit(new LisWriteError("lis fail"))).toBe(ExitCode.LIS_WRITE);
    expect(mapErrorToExit(new NetworkUnreachableError("econnrefused"))).toBe(ExitCode.NETWORK);
  });

  it("maps by err.name when err.code is absent", () => {
    const err = new Error("hash mismatch");
    err.name = "HashMismatchError";
    expect(mapErrorToExit(err)).toBe(ExitCode.HASH_MISMATCH);

    const lis = new Error("client error");
    lis.name = "LisImportError";
    expect(mapErrorToExit(lis)).toBe(ExitCode.LIS_WRITE);

    const co = new Error("circuit open");
    co.name = "CircuitOpenError";
    expect(mapErrorToExit(co)).toBe(ExitCode.LIS_WRITE);
  });

  it("falls back to message-based inference", () => {
    expect(mapErrorToExit(new Error("missing field: sample_id"))).toBe(ExitCode.SCHEMA);
    expect(mapErrorToExit(new Error("fnv 0xdeadbeef != 0xcafebabe"))).toBe(ExitCode.HASH_MISMATCH);
    expect(mapErrorToExit(new Error("LIS 5xx retry exhausted"))).toBe(ExitCode.LIS_WRITE);
    expect(mapErrorToExit(new Error("econnrefused 127.0.0.1:7100"))).toBe(ExitCode.NETWORK);
    expect(mapErrorToExit(new Error("fetch failed"))).toBe(ExitCode.NETWORK);
    expect(mapErrorToExit(new Error("etimedout"))).toBe(ExitCode.NETWORK);
  });
});

describe("cli/errors.ts: formatError", () => {
  it("returns { code, line } with bracketed prefix", () => {
    const r = formatError("encode", new SchemaValidationError("missing"));
    expect(r.code).toBe(ExitCode.SCHEMA);
    expect(r.line).toContain("[encode]");
    expect(r.line).toContain("exit=2");
    expect(r.line).toContain("schema_validation_failed");
  });
});

describe("cli/index.ts: createProgram", () => {
  it("registers the four expected subcommands", () => {
    const program = createProgram();
    const cmdNames = program.commands.map((c) => c.name());
    expect(cmdNames).toContain("encode");
    expect(cmdNames).toContain("scan");
    expect(cmdNames).toContain("api");
    expect(cmdNames).toContain("mock-lis");
  });

  it("sets name + version", () => {
    const program = createProgram();
    expect(program.name()).toBe("lab-qr-airgap");
    expect(program.version()).toBe("0.1.0");
  });
});

describe("cli/index.ts: runCli", () => {
  it("returns ExitCode.SUCCESS for --help", async () => {
    const code = await runCli(["--help"]);
    expect(code).toBe(ExitCode.SUCCESS);
  });

  it("returns ExitCode.SUCCESS for --version", async () => {
    const code = await runCli(["--version"]);
    expect(code).toBe(ExitCode.SUCCESS);
  });

  it("returns ExitCode.SUCCESS for subcommand --help", async () => {
    const code = await runCli(["encode", "--help"]);
    expect(code).toBe(ExitCode.SUCCESS);
  });

  it("returns ExitCode.SUCCESS for scan --help", async () => {
    const code = await runCli(["scan", "--help"]);
    expect(code).toBe(ExitCode.SUCCESS);
  });

  it("returns ExitCode.GENERIC for unknown subcommand", async () => {
    const code = await runCli(["unknown-subcommand"]);
    expect(code).toBe(ExitCode.GENERIC);
  });
});

describe("bin/lab-qr-airgap", () => {
  it("exists with shebang and module body", () => {
    const binPath = resolve(PROJECT_ROOT, "bin/lab-qr-airgap");
    expect(existsSync(binPath)).toBe(true);
    const body = readFileSync(binPath, "utf8");
    expect(body.startsWith("#!/usr/bin/env node")).toBe(true);
    expect(body).toContain("dist/cli/index.js");
    expect(body).toContain("src/cli/index.ts");
  });
});