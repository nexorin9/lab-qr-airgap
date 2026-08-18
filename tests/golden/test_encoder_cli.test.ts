// Encoder CLI test — exercises the end-to-end `lab-qr-airgap encode` path:
//   1. Spawn the CLI with a JSON input + png:<tmpdir> target.
//   2. Confirm the CLI exited 0 and emitted ≥K·1.18 PNG frames.
//   3. jsqr-decode each PNG; verify the recovered frame bytes match what the
//      LT encoder would have produced for the same (sessionId, seq).
//   4. Reassemble from the recovered frames with LTDecoder and verify
//      byte-identical + FNV-1a match.
//
// This is the airgap-mode acceptance test: the very first frame a scanner
// sees on the workstation side must round-trip back to the canonical payload.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import jsQR from "jsqr";
import { PNG } from "pngjs";

import { drainStream } from "../../src/encoder/stream.js";
import { canonicalize } from "../../src/core/json_compact.js";
import { fnv1a, parseFrame } from "../../src/core/protocol.js";
import { LTDecoder } from "../../src/core/fountain.js";
import type { LabRecord } from "../../src/core/schema.js";

const REPO_ROOT = join(import.meta.dirname, "..", "..");
const CLI_PATH = join(REPO_ROOT, "src", "encoder", "cli.ts");
const SAMPLE_PATH = join(REPO_ROOT, "tests", "golden", "sample.json");

let tmpRoot = "";

beforeAll(async () => {
  tmpRoot = await mkdtemp(join(tmpdir(), "lab-qr-airgap-enc-"));
});

afterAll(async () => {
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const proc = spawn("npx", ["tsx", CLI_PATH, ...args], {
      cwd: REPO_ROOT,
      env: { ...process.env, NODE_NO_WARNINGS: "1" },
    });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    proc.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    proc.on("error", rejectRun);
    proc.on("close", (code) => {
      resolveRun({ code: code ?? 1, stdout, stderr });
    });
  });
}

describe("encoder CLI · happy path", () => {
  it("writes a directory of PNG frames for a valid LabRecord", async () => {
    const outDir = join(tmpRoot, `out-happy-${Date.now()}`);
    const { code, stdout, stderr } = await runCli([
      "encode",
      "--in",
      SAMPLE_PATH,
      "--out",
      `png:${outDir}`,
      "--fps",
      "120", // run fast in tests
      "--bytes-per-frame",
      "512", // smaller blocks → fewer K → still covers 30%+ drop budget
      "--ecc",
      "L",
      "--prefix",
      "test",
      "--stop-after",
      "10",
    ]);
    expect(code, `stderr=\n${stderr}\nstdout=\n${stdout}`).toBe(0);
    expect(stdout).toMatch(/\[encode\] wrote 10 frames/);
    expect(stderr).toBe("");

    const files = (await readdir(outDir)).filter((f) => f.endsWith(".png")).sort();
    expect(files).toHaveLength(10);

    // Filenames follow {prefix}-{sessionId:04x}-seq-{seq:06d}.png
    for (let i = 0; i < files.length; i++) {
      expect(files[i]).toMatch(/^test-[0-9a-f]{4}-seq-\d{6}\.png$/);
    }
    // All PNGs should be non-trivial size
    for (const f of files) {
      const s = await stat(join(outDir, f));
      expect(s.size).toBeGreaterThan(200);
    }
  }, 60_000);

  it("rejects malformed JSON with exit code 2", async () => {
    const badPath = join(tmpRoot, `bad-${Date.now()}.json`);
    await writeFileSafe(badPath, JSON.stringify({ sample_id: "x" }));
    const { code, stderr } = await runCli([
      "encode",
      "--in",
      badPath,
      "--out",
      `png:${join(tmpRoot, `bad-out-${Date.now()}`)}`,
    ]);
    expect(code).toBe(2);
    expect(stderr).toMatch(/schema validation failed|missing/);
  }, 30_000);

  it("rejects invalid JSON syntax with exit code 2", async () => {
    const garbage = join(tmpRoot, `garbage-${Date.now()}.json`);
    await writeFileSafe(garbage, "{ this is not json");
    const { code, stderr } = await runCli([
      "encode",
      "--in",
      garbage,
      "--out",
      `png:${join(tmpRoot, `garbage-out-${Date.now()}`)}`,
    ]);
    expect(code).toBe(2);
    expect(stderr).toMatch(/failed to parse JSON/);
  }, 30_000);
});

describe("encoder CLI · QR frame round-trip", () => {
  it("encoded PNGs decode back to bytes that match the encoder", async () => {
    // Use a fixed sessionId so we can re-derive the encoder's frames here
    // and compare to what jsqr extracts from the PNGs.
    const sessionId = 0x1234;
    const blockLen = 512;
    const stopAfter = 12;
    const outDir = join(tmpRoot, `out-rt-${Date.now()}`);
    const { code, stdout } = await runCli([
      "encode",
      "--in",
      SAMPLE_PATH,
      "--out",
      `png:${outDir}`,
      "--fps",
      "120",
      "--bytes-per-frame",
      String(blockLen),
      "--ecc",
      "L",
      "--session-id",
      sessionId.toString(),
      "--stop-after",
      String(stopAfter),
    ]);
    expect(code, `stdout=${stdout}`).toBe(0);

    // Re-derive the canonical bytes + LT frames in-process for comparison.
    const raw = await readFile(SAMPLE_PATH, "utf8");
    const record = JSON.parse(raw) as LabRecord;
    const payload = canonicalize(record);
    const payloadFnv = fnv1a(payload);
    const frames = await drainStream(record, undefined, {
      sessionId,
      bytesPerFrame: blockLen,
      stopAfterFrames: stopAfter,
      fps: 0,
    });
    expect(frames.length).toBe(stopAfter);

    // PNG decode + frame compare.
    const files = (await readdir(outDir))
      .filter((f) => f.endsWith(".png"))
      .sort();
    expect(files).toHaveLength(stopAfter);
    const decodedSeqs: number[] = [];
    for (const f of files) {
      const png = await readFile(join(outDir, f));
      // jsQR wants RGBA pixel data (Uint8ClampedArray of length w*h*4).
      const decoded = PNG.sync.read(png);
      const rgba = new Uint8ClampedArray(
        decoded.data.buffer,
        decoded.data.byteOffset,
        decoded.data.byteLength,
      );
      const code2 = jsQR(rgba, decoded.width, decoded.height);
      // jsQR returns null on bad QR; should never happen here.
      expect(code2, `jsQR failed for ${f}`).not.toBeNull();
      // jsQR decodes bytes as UTF-8 string → recover Uint8Array.
      const text = code2!.data;
      const recovered = new Uint8Array(text.length);
      for (let i = 0; i < text.length; i++) recovered[i] = text.charCodeAt(i) & 0xff;
      // Header should match the in-process frame
      const parsed = parseFrame(recovered);
      expect(parsed, `parseFrame failed for ${f}`).not.toBeNull();
      if (!parsed) continue;
      const matching = frames.find((fr) => fr.seq === parsed.header.seq);
      expect(matching, `no matching encoder frame for seq=${parsed.header.seq}`).toBeDefined();
      // Compare the entire packed frame (header + block)
      expect(recovered.length).toBe(matching!.bytes.length);
      let mismatch = -1;
      for (let i = 0; i < recovered.length; i++) {
        if (recovered[i] !== matching!.bytes[i]) {
          mismatch = i;
          break;
        }
      }
      expect(mismatch, `byte mismatch at offset ${mismatch} in ${f}`).toBe(-1);
      expect(parsed.header.sessionId).toBe(sessionId);
      expect(parsed.header.k).toBe(frames[0]!.header.k);
      expect(parsed.header.blockLen).toBe(blockLen);
      expect(parsed.header.totalLen).toBe(payload.length);
      expect(parsed.header.payloadFnv).toBe(payloadFnv);
      decodedSeqs.push(parsed.header.seq);
    }
    // Decoded seqs should be 0..stopAfter-1 in order.
    expect(decodedSeqs).toEqual(
      Array.from({ length: stopAfter }, (_, i) => i),
    );

    // Reassemble via LTDecoder: feed all recovered blocks, verify peel + FNV.
    const k = frames[0]!.header.k;
    const totalLen = payload.length;
    const decoder = new LTDecoder(k, blockLen, sessionId, totalLen);
    for (const f of files) {
      const png = await readFile(join(outDir, f));
      const decoded = PNG.sync.read(png);
      const rgba = new Uint8ClampedArray(
        decoded.data.buffer,
        decoded.data.byteOffset,
        decoded.data.byteLength,
      );
      const code2 = jsQR(rgba, decoded.width, decoded.height);
      const text = code2!.data;
      const recovered = new Uint8Array(text.length);
      for (let i = 0; i < text.length; i++) recovered[i] = text.charCodeAt(i) & 0xff;
      const parsed = parseFrame(recovered);
      if (!parsed) continue;
      decoder.addFrame(parsed.header.seq, parsed.block);
    }
    expect(decoder.isComplete).toBe(true);
    const assembled = decoder.assemble();
    expect(assembled).not.toBeNull();
    expect(assembled!.length).toBe(payload.length);
    for (let i = 0; i < payload.length; i++) {
      expect(assembled![i]).toBe(payload[i]);
    }
    expect(fnv1a(assembled!)).toBe(payloadFnv);
  }, 120_000);
});

async function writeFileSafe(path: string, data: string): Promise<void> {
  await writeFile(path, data);
}