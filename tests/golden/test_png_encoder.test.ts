// PNG-encoder end-to-end regression test (Task 20).
//
// Covers:
//   - directory reset: stale frames from a previous run are wiped
//   - filename pattern: session-{sessionId:04x}-seq-{seq:06d}.png
//   - frame count: ≥ ceil(k · 1.18) + 4
//   - manifest.json presence + correctness
//   - jsqr round-trip: every PNG decodes back to the same frame bytes
//     the in-process LT encoder would have produced
//
// The test is split into three vitest cases so a single regression points
// at exactly one broken invariant.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile as writeFileFs,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import jsQR from "jsqr";
import { PNG } from "pngjs";

import { drainStream } from "../../src/encoder/stream.js";
import { canonicalize } from "../../src/core/json_compact.js";
import { fnv1a, parseFrame } from "../../src/core/protocol.js";
import {
  readManifest,
  validateManifest,
  MANIFEST_FILENAME,
} from "../../src/encoder/manifest.js";
import type { LabRecord } from "../../src/core/schema.js";

const REPO_ROOT = join(import.meta.dirname, "..", "..");
const CLI_PATH = join(REPO_ROOT, "src", "encoder", "cli.ts");
const SAMPLE_PATH = join(REPO_ROOT, "tests", "golden", "sample.json");

let tmpRoot = "";

beforeAll(async () => {
  tmpRoot = await mkdtemp(join(tmpdir(), "lab-qr-airgap-pngenc-"));
});

afterAll(async () => {
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

function runCli(
  args: string[],
  cwd = REPO_ROOT,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const proc = spawn("npx", ["tsx", CLI_PATH, ...args], {
      cwd,
      env: { ...process.env, NODE_NO_WARNINGS: "1" },
    });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (d) => (stdout += d.toString()));
    proc.stderr.on("data", (d) => (stderr += d.toString()));
    proc.on("error", rejectRun);
    proc.on("close", (code) => resolveRun({ code: code ?? 1, stdout, stderr }));
  });
}

function pngToBytes(pngBuf: Buffer): Uint8Array {
  const decoded = PNG.sync.read(pngBuf);
  const code = jsQR(
    new Uint8ClampedArray(
      decoded.data.buffer,
      decoded.data.byteOffset,
      decoded.data.byteLength,
    ),
    decoded.width,
    decoded.height,
  );
  expect(code, "jsQR failed to decode PNG").not.toBeNull();
  const text = code!.data;
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

describe("PNG encoder · directory reset + manifest", () => {
  it("clears stale frames from a previous run before writing", async () => {
    const outDir = join(tmpRoot, `reset-${Date.now()}`);
    await mkdir(outDir, { recursive: true });
    // Stale PNG from a prior "run"
    await writeFileFs(join(outDir, "stale-frame.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await writeFileFs(join(outDir, "stale-manifest.json"), '{"stale":true}');

    const { code, stdout, stderr } = await runCli([
      "encode",
      "--in",
      SAMPLE_PATH,
      "--out",
      `png:${outDir}`,
      "--fps",
      "120",
      "--bytes-per-frame",
      "512",
      "--ecc",
      "L",
      "--stop-after",
      "8",
    ]);
    expect(code, `stderr=${stderr}\nstdout=${stdout}`).toBe(0);

    const entries = (await readdir(outDir)).sort();
    // No stale files should remain
    expect(entries).not.toContain("stale-frame.png");
    expect(entries).not.toContain("stale-manifest.json");
    // Every entry should match the session-XXXX-seq-NNNNNN.png pattern
    for (const name of entries) {
      if (name === MANIFEST_FILENAME) continue;
      expect(name).toMatch(/^session-[0-9a-f]{4}-seq-\d{6}\.png$/);
    }
    // Should have 8 PNGs + manifest
    const pngs = entries.filter((e) => e.endsWith(".png"));
    expect(pngs).toHaveLength(8);
    expect(entries).toContain(MANIFEST_FILENAME);
  }, 60_000);

  it("writes a manifest.json with all required fields", async () => {
    const outDir = join(tmpRoot, `manifest-${Date.now()}`);
    const { code, stderr, stdout } = await runCli([
      "encode",
      "--in",
      SAMPLE_PATH,
      "--out",
      `png:${outDir}`,
      "--fps",
      "120",
      "--bytes-per-frame",
      "512",
      "--ecc",
      "L",
      "--session-id",
      "4660", // 0x1234 in decimal — keeps the manifest deterministic
      "--stop-after",
      "8",
    ]);
    expect(code, `stderr=${stderr}`).toBe(0);

    const manifest = await readManifest(outDir);
    expect(manifest.schema).toBe(1);
    expect(manifest.sessionId).toBe(4660);
    expect(manifest.k).toBeGreaterThan(0);
    expect(manifest.blockLen).toBe(512);
    expect(manifest.totalLen).toBeGreaterThan(0);
    expect(manifest.payloadFnv).toBeGreaterThan(0);
    expect(manifest.frameCount).toBe(8);
    expect(manifest.qrVersion).toBeGreaterThanOrEqual(19);
    expect(manifest.ecc).toBe("L");
    expect(manifest.fps).toBe(120);
    expect(manifest.bytesPerFrame).toBe(512);
    expect(manifest.writtenAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    // Manifest fields should match the LT plan
    expect(manifest.frameCount).toBeGreaterThanOrEqual(Math.ceil(manifest.k * 1.18) + 4);
    // Manifest should print its path in stdout
    expect(stdout).toMatch(/\[encode\] manifest: .*manifest\.json$/m);
  }, 60_000);

  it("rejects a tampered manifest with a useful error", () => {
    // schema mismatch fires before per-field checks
    expect(() => validateManifest({ schema: 99 })).toThrow(/schema mismatch/);
    // missing-field message names the first missing key
    expect(() => validateManifest({ schema: 1 })).toThrow(/missing field/);
    // when all required keys are present but a value is bad, the per-field
    // bounds check is the source of truth
    expect(() =>
      validateManifest({
        schema: 1,
        sessionId: "not-a-number",
        k: 4,
        blockLen: 512,
        totalLen: 100,
        payloadFnv: 1,
        frameCount: 10,
        qrVersion: 19,
        ecc: "L",
        fps: 24,
        bytesPerFrame: 512,
      }),
    ).toThrow(/sessionId/);
    // bad ecc rejected
    expect(() =>
      validateManifest({
        schema: 1,
        sessionId: 1,
        k: 4,
        blockLen: 512,
        totalLen: 100,
        payloadFnv: 1,
        frameCount: 10,
        qrVersion: 19,
        ecc: "X",
        fps: 24,
        bytesPerFrame: 512,
      }),
    ).toThrow(/ecc/);
  });
});

describe("PNG encoder · end-to-end round-trip", () => {
  it("encodes then decodes via jsqr; LTDecoder peels back to canonical bytes", async () => {
    const sessionId = 0x4321;
    const blockLen = 512;
    const stopAfter = 14;
    const outDir = join(tmpRoot, `roundtrip-${Date.now()}`);

    const { code, stdout, stderr } = await runCli([
      "encode",
      "--in",
      SAMPLE_PATH,
      "--out",
      `png:${outDir}`,
      "--fps",
      "200",
      "--bytes-per-frame",
      String(blockLen),
      "--ecc",
      "L",
      "--session-id",
      String(sessionId),
      "--stop-after",
      String(stopAfter),
    ]);
    expect(code, `stderr=${stderr}\nstdout=${stdout}`).toBe(0);

    // Re-derive the canonical payload + LT frames in-process for comparison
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

    // Read every PNG and compare to the encoder output
    const pngFiles = (await readdir(outDir))
      .filter((f) => f.endsWith(".png"))
      .sort();
    expect(pngFiles).toHaveLength(stopAfter);

    const seqsSeen: number[] = [];
    for (const f of pngFiles) {
      const bytes = pngToBytes(await readFile(join(outDir, f)));
      const parsed = parseFrame(bytes);
      expect(parsed, `parseFrame failed for ${f}`).not.toBeNull();
      if (!parsed) continue;
      const matching = frames.find((fr) => fr.seq === parsed.header.seq);
      expect(matching, `no matching frame for seq=${parsed.header.seq}`).toBeDefined();
      // Byte-level equality on packed frame
      expect(bytes.length).toBe(matching!.bytes.length);
      for (let i = 0; i < bytes.length; i++) {
        expect(bytes[i]).toBe(matching!.bytes[i]!);
      }
      // Header invariants
      expect(parsed.header.sessionId).toBe(sessionId);
      expect(parsed.header.blockLen).toBe(blockLen);
      expect(parsed.header.totalLen).toBe(payload.length);
      expect(parsed.header.payloadFnv).toBe(payloadFnv);
      seqsSeen.push(parsed.header.seq);
    }
    expect(seqsSeen).toEqual(Array.from({ length: stopAfter }, (_, i) => i));

    // Reassemble via LTDecoder; should peel + hash identically
    const k = frames[0]!.header.k;
    const decoder = new (await import("../../src/core/fountain.js")).LTDecoder(
      k,
      blockLen,
      sessionId,
      payload.length,
    );
    for (const f of pngFiles) {
      const bytes = pngToBytes(await readFile(join(outDir, f)));
      const parsed = parseFrame(bytes);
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

  it("every PNG file is a valid PNG with non-trivial size", async () => {
    const outDir = join(tmpRoot, `sizes-${Date.now()}`);
    const { code } = await runCli([
      "encode",
      "--in",
      SAMPLE_PATH,
      "--out",
      `png:${outDir}`,
      "--fps",
      "120",
      "--bytes-per-frame",
      "512",
      "--ecc",
      "L",
      "--stop-after",
      "6",
    ]);
    expect(code).toBe(0);
    const pngs = (await readdir(outDir)).filter((f) => f.endsWith(".png"));
    for (const f of pngs) {
      const s = await stat(join(outDir, f));
      expect(s.size).toBeGreaterThan(200);
    }
  }, 60_000);
});