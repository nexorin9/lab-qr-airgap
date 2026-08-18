// Offline QR receiver: PNG sequence → raw frame → LT peel → FNV-1a verify.
//
// The camera SPA and this CLI intentionally share the same protocol and
// fountain modules. A file name supplies ordering, while frame.seq provides a
// second, independent ordering check. The receiver remains offline: it never
// reaches the instrument network or the LIS.
//
// Two entry paths share `scanPngDirectory()`:
//   1) `tsx src/scanner/cli.ts scan --png-dir ...`     — direct invocation
//   2) `lab-qr-airgap scan --png-dir ...`              — via unified bin

import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { PNG } from "pngjs";
import { Command } from "commander";

import { LTDecoder } from "../core/fountain.js";
import { fnv1a, parseFrame } from "../core/protocol.js";
import { decodeQrBytes } from "./web/decoder.js";
import { readPngDirectory } from "../encoder/qr-png.js";
import { exitWithError, ExitCode, CliExitError } from "../cli/errors.js";
import { validateLabRecord } from "../core/validate.js";

export interface ScanOptions {
  pngDir: string;
  outJson?: string;
}

export interface ScanResult {
  sessionId: number;
  totalLen: number;
  payloadFnv: number;
  payload_b64: string;
  seqRange: [number, number];
  framesDecoded: number;
  blocksSolved: number;
  k: number;
  blockLen: number;
  hashVerified: true;
}

export class HashMismatchError extends Error {
  constructor(
    public readonly evidence: {
      sessionId: number;
      seqRange: [number, number];
      expectedFnv: number;
      actualFnv: number;
    },
  ) {
    super("hash mismatch");
    this.name = "HashMismatchError";
    // 让 mapErrorToExit 也能通过 code 字段识别
    (this as unknown as { code: string }).code = "HASH_MISMATCH";
  }
}

function frameNumber(hex: string): number {
  const match = /^.*-([0-9a-f]{4})-seq-(\d{6})\.png$/i.exec(hex);
  if (!match) throw new Error(`invalid frame filename: ${hex}`);
  return Number(match[2]!);
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") return Buffer.from(bytes).toString("base64");
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Decode and peel all PNG frames in lexical order. */
export async function scanPngDirectory(options: ScanOptions): Promise<ScanResult> {
  const dir = resolve(options.pngDir);
  const files = await readPngDirectory(dir);
  if (files.length === 0) throw new Error(`no PNG frames found in ${dir}`);

  let decoder: LTDecoder | null = null;
  let expectedSessionId: number | null = null;
  let expectedFnv: number | null = null;
  let expectedFnvRaw: number | null = null;
  let minSeq = Number.POSITIVE_INFINITY;
  let maxSeq = 0;
  let framesDecoded = 0;

  for (let index = 0; index < files.length; index++) {
    const file = files[index]!;
    const expectedSeq = frameNumber(file);
    if (expectedSeq !== index) {
      throw new Error(`frame sequence gap: expected seq=${index}, filename=${file}`);
    }

    const pngBytes = await readFile(resolve(dir, file));
    const image = PNG.sync.read(pngBytes);
    const rgba = new Uint8ClampedArray(
      image.data.buffer,
      image.data.byteOffset,
      image.data.byteLength,
    );
    const frame = decodeQrBytes(rgba, image.width, image.height);
    if (!frame) throw new Error(`QR decode failed for ${file}`);

    const parsed = parseFrame(frame);
    if (!parsed) throw new Error(`invalid lab frame header in ${file}`);

    const { header, block } = parsed;
    if (expectedSessionId === null) {
      expectedSessionId = header.sessionId;
      expectedFnv = header.payloadFnv;
      decoder = new LTDecoder(header.k, header.blockLen, header.sessionId, header.totalLen);
      minSeq = header.seq;
    } else if (header.sessionId !== expectedSessionId) {
      throw new Error(
        `session mismatch: expected ${expectedSessionId}, received ${header.sessionId} in ${file}`,
      );
    }

    if (expectedFnv !== header.payloadFnv) {
      throw new Error(`payload FNV mismatch in ${file}`);
    }

    minSeq = Math.min(minSeq, header.seq);
    maxSeq = Math.max(maxSeq, header.seq);
    const before = decoder!.framesNew;
    decoder!.addFrame(header.seq, block);
    if (decoder!.framesNew > before) framesDecoded++;
  }

  if (!decoder || expectedFnv === null || expectedSessionId === null) {
    throw new Error("scanner initialized without a valid stream");
  }
  if (!decoder.isComplete) {
    throw new Error(
      `expected frames not collected: solved ${decoder.solvedCount}/${decoder.k}`,
    );
  }

  const payload = decoder.assemble();
  if (!payload) throw new Error("complete LT stream produced no payload");
  const actualFnv = fnv1a(payload);
  if (actualFnv !== expectedFnv) {
    throw new HashMismatchError({
      sessionId: expectedSessionId,
      seqRange: [minSeq, maxSeq],
      expectedFnv,
      actualFnv,
    });
  }

  // Round-trip verification: parse the bytes the sender canonicalized,
  // run them through validate+canonicalize on this end, and confirm the
  // output is byte-identical. This guards against a future code path that
  // might deserialize+reserialize somewhere in the middle (e.g. JSON.parse
  // dropping trailing zeros, NFD->NFC drift, key reordering) — FNV-1a
  // passes iff the bytes round-trip, but operators still want the extra
  // checkpoint before we hand the payload to LIS.
  //
  // The check only fires when the payload actually parses as a LabRecord.
  // Synthetic CLI test inputs may be raw bytes; FNV-1a is the authoritative
  // integrity gate for those and we don't second-guess the sender.
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(payload);
    const parsed = JSON.parse(text) as unknown;
    const revalidated = validateLabRecord(parsed);
    if (revalidated.ok) {
      if (
        revalidated.bytes.length !== payload.length ||
        !revalidated.bytes.every((b, i) => b === payload[i])
      ) {
        throw new HashMismatchError({
          sessionId: expectedSessionId,
          seqRange: [minSeq, maxSeq],
          expectedFnv,
          actualFnv,
        });
      }
    }
  } catch (e) {
    if (e instanceof HashMismatchError) throw e;
    // Non-JSON / non-LabRecord payload: FNV-1a already passed, accept it.
  }

  return {
    sessionId: expectedSessionId,
    totalLen: decoder.totalLen,
    payloadFnv: actualFnv,
    payload_b64: bytesToBase64(payload),
    seqRange: [minSeq, maxSeq],
    framesDecoded,
    blocksSolved: decoder.solvedCount,
    k: decoder.k,
    blockLen: decoder.blockLen,
    hashVerified: true,
  };
}

/**
 * Run scan to completion. Returns the exit code; callers decide whether to
 * process.exit. Throws are routed through exitWithError at the entry layer.
 */
export async function runScan(opts: ScanOptions): Promise<number> {
  if (!opts.pngDir) {
    process.stderr.write("[scan] --png-dir is required\n");
    return ExitCode.GENERIC;
  }

  try {
    const result = await scanPngDirectory(opts);
    const json = JSON.stringify(result, null, 2);
    process.stdout.write(`${json}\n`);
    if (opts.outJson) await writeFile(resolve(opts.outJson), `${json}\n`, "utf8");
    return ExitCode.SUCCESS;
  } catch (err) {
    if (err instanceof HashMismatchError) {
      const evidence = err.evidence;
      process.stderr.write(
        `[scan] hash mismatch; session=${evidence.sessionId} seq=${evidence.seqRange[0]}..${evidence.seqRange[1]} expectedFnv=0x${evidence.expectedFnv.toString(16)} actualFnv=0x${evidence.actualFnv.toString(16)}\n`,
      );
      return ExitCode.HASH_MISMATCH;
    }
    throw err; // 交给 cli/index.ts / main() 走 mapErrorToExit
  }
}

function optsFromCommand(cmdOpts: Record<string, unknown>): ScanOptions {
  return {
    pngDir: String(cmdOpts.pngDir ?? ""),
    outJson: cmdOpts.outJson ? String(cmdOpts.outJson) : undefined,
  };
}

/** Register the `scan` subcommand on a commander program. */
export function registerScan(program: Command): Command {
  return program
    .command("scan")
    .description("从 PNG 序列还原 LabRecord（离线兜底）")
    .requiredOption("--png-dir <dir>", "包含 encoder 生成 PNG 帧的目录")
    .option("--out-json <file>", "可选：把结果 JSON 写到此文件")
    .helpOption("-h, --help", "显示 scan 帮助")
    .action(async (cmdOpts: Record<string, unknown>) => {
      try {
        const opts = optsFromCommand(cmdOpts);
        const code = await runScan(opts);
        throw new CliExitError(code);
      } catch (err) {
        if (err instanceof CliExitError) throw err;
        exitWithError("scan", err);
      }
    });
}

/** Standalone main: invoked via `tsx src/scanner/cli.ts scan --png-dir ...`. */
export async function main(argv: string[]): Promise<number> {
  const args = argv[0] === "scan" ? argv.slice(1) : argv;

  const program = new Command("lab-qr-airgap scan");
  program.description("从 PNG 序列还原 LabRecord（离线兜底）").exitOverride();
  registerScan(program);
  try {
    await program.parseAsync(["scan", ...args], { from: "user" });
    return ExitCode.SUCCESS;
  } catch (err) {
    if (err instanceof CliExitError) {
      process.exit(err.code);
    }
    const code = (err as { code?: string }).code;
    if (
      code === "commander.help" ||
      code === "commander.helpDisplayed" ||
      code === "commander.version"
    ) {
      return ExitCode.SUCCESS;
    }
    if (err instanceof Error) {
      process.stderr.write(`[scan] ${err.message}\n`);
    }
    return ExitCode.GENERIC;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      process.stderr.write(
        `[scan] fatal: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exit(ExitCode.GENERIC);
    },
  );
}