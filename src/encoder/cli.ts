// lab-qr-airgap encode — turn a JSON file into a stream of QR PNG frames.
//
// Two entry paths share the same `runEncode()` core:
//
//   1) `tsx src/encoder/cli.ts encode --in ...`  — direct invocation,
//      commander parses argv via `program.parse()` in main().
//   2) `lab-qr-airgap encode --in ...`            — via the unified bin entry
//      bin/lab-qr-airgap → src/cli/index.ts (or dist/cli/index.js after build)
//      which calls registerEncode(program).
//
// Exit codes follow src/cli/errors.ts:
//   0  success
//   1  generic error
//   2  schema validation failed (incl. payload > 2 MB → split required)
//   3  hash mismatch (n/a for encode)
//   4  LIS write failed (n/a for encode)
//   5  network unreachable (n/a for encode)
//
// Output: directory of PNG frames by default — airgap-friendly: drop the dir
// onto a USB stick and walk it over to the workstation scanner side.
//
// Task 16 — payload strategy: we canonicalise the record up front, plan the
// (k, blockLen, qrVersion) split via planPayloadSize(), refuse anything above
// 2 MB with exit code 2 + a split-by-sample_id recommendation, and pin the
// chosen QR version into the renderer.

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Command } from "commander";
import { writeFrameStream } from "./qr-png.js";
import { startStream, type StreamOpts } from "./stream.js";
import type { QrEcc } from "./qr-canvas.js";
import { exitWithError, ExitCode, CliExitError } from "../cli/errors.js";
import { validateLabRecord } from "../core/validate.js";
import { planPayloadSize, type PayloadPlan } from "../core/payload_strategy.js";
import { fnv1a } from "../core/protocol.js";
import {
  DEFAULT_STREAM_PORT,
  startStreamServer,
  type StreamServerOptions,
} from "./stream_server.js";

export interface EncodeOpts {
  in: string;
  out: string; // png:<dir> | stream:web
  fps: number;
  /**
   * Payload bytes per frame. `undefined` means "let planPayloadSize pick
   * from the bucket strategy"; a concrete number pins blockLen for the
   * whole stream.
   */
  bytesPerFrame?: number;
  ecc: QrEcc;
  prefix: string;
  sessionId?: number;
  stopAfter?: number;
  /** Total payload size override (bytes); Task 16 wires planPayloadSize. */
  payloadSize?: number;
}

function buildHelp(): string {
  return `Usage: lab-qr-airgap encode --in <json> [--out png:<dir>] [opts]

Turn a LabRecord JSON file into a stream of QR PNG frames for the workstation
scanner. Default --out is png:./out-frames — the airgap-friendly mode.

Options:
  --in <file>           JSON file containing a LabRecord (required)
  --out <target>        png:<dir> (default png:./out-frames) or stream:web
  --fps <n>             frames per second (default 24)
  --bytes-per-frame <n> payload bytes per frame (default 1024; upper bound set by QR capacity)
  --ecc <L|M|Q|H>       error correction level (default L)
  --prefix <str>        PNG filename prefix (default "session")
  --session-id <n>      pin a 16-bit session id (default random)
  --stop-after <n>      stop after this many frames (default K·1.18+4)
  --payload-size <n>    total payload size override in bytes (Task 16 will wire it)
  --help                show this help

Examples:
  lab-qr-airgap encode --in tests/golden/sample.json --out png:/tmp/q
  lab-qr-airgap encode --in sample.json --out png:./out --fps 30 --ecc M
  lab-qr-airgap encode --in sample.json --out png:./out --session-id 1234

Exit codes: 0 success / 1 generic / 2 schema / 3 hash / 4 LIS / 5 network
`;
}

/**
 * Run encode. Returns the exit code (callers decide whether to process.exit).
 * Throwing is also fine — the cli/index.ts entry will route to exitWithError.
 */
export async function runEncode(opts: EncodeOpts): Promise<number> {
  if (!opts.in) {
    process.stderr.write("[encode] --in is required\n\n" + buildHelp());
    return ExitCode.GENERIC;
  }

  let raw: string;
  try {
    raw = await readFile(opts.in, "utf8");
  } catch (e) {
    process.stderr.write(`[encode] failed to read --in ${opts.in}: ${(e as Error).message}\n`);
    return ExitCode.GENERIC;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    process.stderr.write(`[encode] failed to parse JSON: ${(e as Error).message}\n`);
    return ExitCode.SCHEMA;
  }

  // Validate + canonicalise up front so we can plan the LT split before
  // committing to a stream. Refusal here = exit code 2 (schema), so a
  // 2 MB over-cap and a missing field look the same to the shell.
  const validation = validateLabRecord(parsed);
  if (!validation.ok) {
    process.stderr.write(
      `[encode] schema validation failed: ${validation.missing.join("; ")}\n`,
    );
    return ExitCode.SCHEMA;
  }
  // Use the canonical bytes validate() already produced — same source of
  // truth as preparePayload() in encoder/stream.ts, no double canonicalize.
  const canonical = validation.bytes;

  // Plan the (k, blockLen, qrVersion) split. planPayloadSize throws on
  // >2 MB payloads ("split required") and on mis-sized overrides; we map
  // both to exit code 2 with the suggestion printed verbatim.
  let plan: PayloadPlan;
  try {
    plan = planPayloadSize(canonical.length, {
      bytesPerFrame: opts.bytesPerFrame,
      ecc: opts.ecc,
    });
  } catch (e) {
    const msg = (e as Error).message;
    process.stderr.write(`[encode] ${msg}\n`);
    return ExitCode.SCHEMA;
  }

  // Build the stream opts consumed by startStream(). We disable startStream's
  // internal fps delay because writeFrameStream paces itself; otherwise we
  // double-throttle and the actual cadence drops to fps/2.
  const streamOpts: StreamOpts = {
    fps: 0,
    bytesPerFrame: opts.bytesPerFrame,
    sessionId: opts.sessionId,
    stopAfterFrames: opts.stopAfter,
  };

  if (!opts.out.startsWith("png:") && opts.out !== "stream:web") {
    process.stderr.write(`[encode] only --out png:<dir> or stream:web is implemented\n`);
    return ExitCode.GENERIC;
  }

  // stream:web — launch the SSE stream server and stay running until the
  // operator presses Ctrl-C. The browser page renders frames onto a
  // Canvas via /api/stream + /static/* modules. The CLI's job is just
  // to keep the Node-side LT encoder alive and feed SSE clients.
  if (opts.out === "stream:web") {
    return await runStreamWeb(opts, plan, canonical.length);
  }

  const rawDir = opts.out.slice("png:".length);
  const dir = resolve(process.cwd(), rawDir);

  // Iterate once, peek sessionId from the first frame, then feed all frames
  // (including the first) to writeFrameStream.
  const iter = startStream(parsed, opts.in, streamOpts);
  const first = await iter.next();
  if (first.done || !first.value) {
    process.stderr.write("[encode] stream produced no frames\n");
    return ExitCode.GENERIC;
  }
  const sessionId = first.value.sessionId;

  async function* reemit(): AsyncGenerator<{ seq: number; bytes: Uint8Array }> {
    yield { seq: first.value!.seq, bytes: first.value!.bytes };
    for await (const frame of iter) {
      yield { seq: frame.seq, bytes: frame.bytes };
    }
  }

  const stats = await writeFrameStream(reemit(), {
    sessionId,
    dir,
    prefix: opts.prefix,
    fps: opts.fps,
    qr: { ecc: opts.ecc, version: plan.qrVersion },
    // Task 20 — drop a manifest.json next to the PNGs so the scanner can
    // pre-validate sessionId/k/blockLen/totalLen/payloadFnv/frameCount
    // BEFORE peeling. frameCount is a placeholder; writeFrameStream
    // overwrites it with the real frame count after the stream finishes.
    manifest: {
      sessionId,
      k: plan.k,
      blockLen: plan.blockLen,
      totalLen: canonical.length,
      payloadFnv: fnv1a(canonical),
      frameCount: 0,
      qrVersion: plan.qrVersion,
      ecc: opts.ecc,
      fps: opts.fps,
      bytesPerFrame: plan.blockLen,
    },
  });

  process.stdout.write(
    `[encode] wrote ${stats.written} frames (session=0x${sessionId
      .toString(16)
      .padStart(4, "0")}, seq ${stats.firstSeq}..${stats.lastSeq}, ${stats.bytes} bytes on wire; ` +
      `plan k=${plan.k} blockLen=${plan.blockLen} qrVersion=${plan.qrVersion} ecc=${plan.ecc}) to ${stats.dir}\n` +
      `[encode] manifest: ${stats.manifestPath ?? "(none)"}\n`,
  );
  return ExitCode.SUCCESS;
}

/**
 * --out stream:web mode: bring up the SSE stream server, print the URL,
 * and stay running until SIGINT / SIGTERM. The plan has already been
 * computed so the operator sees a useful diagnostic at boot.
 */
async function runStreamWeb(
  opts: EncodeOpts,
  plan: PayloadPlan,
  canonicalLen: number,
): Promise<number> {
  const port = process.env.ENCODE_STREAM_PORT
    ? Number(process.env.ENCODE_STREAM_PORT)
    : DEFAULT_STREAM_PORT;
  const serverOpts: StreamServerOptions = {
    port,
    inputPath: resolve(process.cwd(), opts.in),
    cacheKey: resolve(process.cwd(), opts.in),
    qr: { ecc: opts.ecc, version: plan.qrVersion },
    fps: opts.fps,
    bytesPerFrame: opts.bytesPerFrame,
  };
  const { url, shutdown } = await startStreamServer(serverOpts);
  process.stdout.write(
    `[encode] stream:web ready at ${url} (plan k=${plan.k} blockLen=${plan.blockLen} ` +
      `qrVersion=${plan.qrVersion} ecc=${plan.ecc}, payloadLen=${canonicalLen} bytes)\n` +
      `[encode] open this URL in a browser with camera access; press Ctrl-C to stop.\n`,
  );

  let shuttingDown = false;
  const onSignal = async (sig: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stdout.write(`[encode] received ${sig}, shutting down...\n`);
    await shutdown();
    process.exit(ExitCode.SUCCESS);
  };
  process.on("SIGINT", () => void onSignal("SIGINT"));
  process.on("SIGTERM", () => void onSignal("SIGTERM"));

  // Stay alive. The EventSource clients drive frame production; this
  // process is a long-running HTTP server.
  await new Promise<void>(() => { /* never resolves — SIGINT/SIGTERM exit */ });
  return ExitCode.SUCCESS;
}

/**
 * Reconstruct EncodeOpts from commander-parsed option bag.
 * Commander puts camelCase keys; accepts kebab-case fallback for safety.
 *
 * Note: bytesPerFrame defaults to `undefined` (not 1024). When undefined,
 * planPayloadSize() picks from the bucket strategy; when set, it bypasses
 * the buckets. The CLI help still advertises a sensible default for users
 * who want to pin the value manually.
 */
function optsFromCommand(cmdOpts: Record<string, unknown>): EncodeOpts {
  const num = (v: unknown, fallback?: number): number | undefined => {
    if (v === undefined || v === null || v === "") return fallback;
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  };

  const inRaw = (cmdOpts.in ?? cmdOpts.inFile) as string | undefined;
  const eccRaw = (cmdOpts.ecc ?? "L") as string;
  // Strict ECC whitelist — previously a bad value silently fell back to "L",
  // which masked operator typos. Now: exit with the SCHEMA code so the
  // operator sees the rejection in their shell.
  if (!["L", "M", "Q", "H"].includes(eccRaw)) {
    throw new Error(
      `invalid --ecc '${eccRaw}': must be one of L, M, Q, H`,
    );
  }

  return {
    in: String(inRaw ?? ""),
    out: String(cmdOpts.out ?? "png:./out-frames"),
    fps: num(cmdOpts.fps, 24) ?? 24,
    bytesPerFrame: num(cmdOpts.bytesPerFrame),
    ecc: eccRaw as QrEcc,
    prefix: String(cmdOpts.prefix ?? "session"),
    sessionId: num(cmdOpts.sessionId),
    stopAfter: num(cmdOpts.stopAfter),
    payloadSize: num(cmdOpts.payloadSize),
  };
}

/**
 * Register the `encode` subcommand on a commander program.
 * Used by src/cli/index.ts and bin/lab-qr-airgap.
 *
 * NOTE: --bytes-per-frame and --ecc are intentionally registered WITHOUT
 * commander defaults. We need to distinguish "user passed --bytes-per-frame"
 * (pin the value) from "user did NOT pass it" (let planPayloadSize pick
 * from the bucket strategy). With a commander default of "1024", every
 * invocation would pin blockLen=1024 and skip the bucket logic.
 */
export function registerEncode(program: Command): Command {
  return program
    .command("encode")
    .description("把 JSON 检验记录编码为 QR PNG 帧序列")
    .option("--in <file>", "JSON 输入文件（LabRecord）")
    .option("--out <target>", "输出目标 png:<dir> 或 stream:web", "png:./out-frames")
    .option("--fps <n>", "帧率", "24")
    .option("--bytes-per-frame <n>", "每帧载荷字节（不传则由 planPayloadSize 按载荷大小选 512/1024/1465）")
    .option("--ecc <L|M|Q|H>", "QR 纠错等级", "L")
    .option("--prefix <str>", "PNG 文件名前缀", "session")
    .option("--session-id <n>", "16-bit 会话 ID")
    .option("--stop-after <n>", "达到该帧数后停止")
    .option("--payload-size <n>", "总载荷字节数覆写（Task 16 落地 planPayloadSize）")
    .helpOption("-h, --help", "显示 encode 帮助")
    .action(async (cmdOpts: Record<string, unknown>) => {
      try {
        const opts = optsFromCommand(cmdOpts);
        const code = await runEncode(opts);
        throw new CliExitError(code);
      } catch (err) {
        if (err instanceof CliExitError) throw err;
        exitWithError("encode", err);
      }
    });
}

/**
 * Standalone main: invoked when running `tsx src/encoder/cli.ts encode ...`
 * directly. Routes through commander.parse() so --help / 选项一致。
 */
export async function main(argv: string[]): Promise<number> {
  // Strip a leading literal "encode" if the user invoked
  // `tsx src/encoder/cli.ts encode --in ...`. process.argv when invoked
  // by tsx is [node, script.ts, ...userArgs].
  const args = argv[0] === "encode" ? argv.slice(1) : argv;

  const program = new Command("lab-qr-airgap encode");
  program.description("把 JSON 检验记录编码为 QR PNG 帧序列").exitOverride();
  registerEncode(program);
  try {
    await program.parseAsync(["encode", ...args], { from: "user" });
    return ExitCode.SUCCESS;
  } catch (err) {
    if (err instanceof CliExitError) {
      // Run encode in a real subprocess so the exit code propagates.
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
      // commander 解析错误（unknown option / missing arg）也算通用错误
      process.stderr.write(`[encode] ${err.message}\n`);
    }
    return ExitCode.GENERIC;
  }
}

// Allow `tsx src/encoder/cli.ts encode ...` to run directly.
if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      process.stderr.write(`[encode] fatal: ${(e as Error).message}\n`);
      process.exit(ExitCode.GENERIC);
    },
  );
}