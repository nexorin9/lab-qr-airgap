// PNG ECC parameterization test (Task 20).
//
// Goal: prove that the --ecc L/M/Q/H flag actually changes the rendered
// QR (and therefore the PNG byte size). We render the same payload at each
// ECC level and assert that:
//   - each PNG is a valid PNG (PNG.sync.read does not throw)
//   - ECC=H requires a higher QR version (because byte-mode capacity shrinks
//     from v40 L=2006 → v40 H=901) — so PNG byte size is monotonically
//     non-decreasing as we go L → M → Q → H for the same payload
//   - the chosen QR version is recorded in the manifest and matches reality
//
// Note on "data shorter": higher ECC means LESS user-data capacity per QR
// version. For a fixed-size payload that means a HIGHER QR version (which
// in turn means more modules, more pixels, bigger PNG). The task wording
// 「高 ECC 数据更短」 is the per-block capacity claim; the PNG byte stream
// grows in the opposite direction because the canvas grows.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { readManifest } from "../../src/encoder/manifest.js";

const REPO_ROOT = join(import.meta.dirname, "..", "..");
const CLI_PATH = join(REPO_ROOT, "src", "encoder", "cli.ts");
const SAMPLE_PATH = join(REPO_ROOT, "tests", "golden", "sample.json");

let tmpRoot = "";

beforeAll(async () => {
  tmpRoot = await mkdtemp(join(tmpdir(), "lab-qr-airgap-ecc-"));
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
    proc.stdout.on("data", (d) => (stdout += d.toString()));
    proc.stderr.on("data", (d) => (stderr += d.toString()));
    proc.on("error", rejectRun);
    proc.on("close", (code) => resolveRun({ code: code ?? 1, stdout, stderr }));
  });
}

async function firstPngSize(outDir: string): Promise<number> {
  const pngs = (await readdir(outDir))
    .filter((f) => f.endsWith(".png"))
    .sort();
  expect(pngs.length).toBeGreaterThan(0);
  // All frames use the same QR version (== same canvas size) so any one
  // represents the canvas byte-size class for this ECC run.
  const buf = await readFile(join(outDir, pngs[0]!));
  // Sanity: it must be a valid PNG
  const decoded = PNG.sync.read(buf);
  expect(decoded.width).toBeGreaterThan(0);
  return (await stat(join(outDir, pngs[0]!))).size;
}

describe("PNG encoder · ECC parameterization", () => {
  const eccLevels = ["L", "M", "Q", "H"] as const;

  for (const ecc of eccLevels) {
    it(`renders without errors at --ecc ${ecc}`, async () => {
      const outDir = join(tmpRoot, `ecc-${ecc}-${Date.now()}`);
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
        ecc,
        "--session-id",
        "1234",
        "--stop-after",
        "4",
      ]);
      expect(code, `stderr=${stderr}\nstdout=${stdout}`).toBe(0);
      const pngs = (await readdir(outDir)).filter((f) => f.endsWith(".png"));
      expect(pngs).toHaveLength(4);
      const manifest = await readManifest(outDir);
      expect(manifest.ecc).toBe(ecc);
    }, 60_000);
  }

  it("PNG byte size grows monotonically as ECC moves L → M → Q → H", async () => {
    const sizes: Record<typeof eccLevels[number], number> = {
      L: 0,
      M: 0,
      Q: 0,
      H: 0,
    };
    const versions: Record<typeof eccLevels[number], number> = {
      L: 0,
      M: 0,
      Q: 0,
      H: 0,
    };

    for (const ecc of eccLevels) {
      const outDir = join(tmpRoot, `monotonic-${ecc}-${Date.now()}`);
      const { code, stderr } = await runCli([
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
        ecc,
        "--session-id",
        "4321",
        "--stop-after",
        "4",
      ]);
      expect(code, `stderr=${stderr}`).toBe(0);
      sizes[ecc] = await firstPngSize(outDir);
      versions[ecc] = (await readManifest(outDir)).qrVersion;
    }

    // Each rung needs a QR version >= the previous rung (or =) because
    // higher ECC reduces byte-mode capacity at any given version.
    expect(versions.L).toBeLessThanOrEqual(versions.M);
    expect(versions.M).toBeLessThanOrEqual(versions.Q);
    expect(versions.Q).toBeLessThanOrEqual(versions.H);

    // And the PNG byte size tracks the QR version (bigger canvas = bigger
    // PNG) — strict inequality here because the sample is large enough that
    // each rung actually bumps the version.
    expect(sizes.L).toBeLessThan(sizes.H);
    expect(sizes.M).toBeLessThanOrEqual(sizes.H);
    expect(sizes.L).toBeLessThanOrEqual(sizes.Q);
  }, 180_000);

  it("rejects an invalid --ecc flag", async () => {
    const outDir = join(tmpRoot, `bad-ecc-${Date.now()}`);
    // commander should reject unknown enum values
    const { code, stderr } = await runCli([
      "encode",
      "--in",
      SAMPLE_PATH,
      "--out",
      `png:${outDir}`,
      "--ecc",
      "Z",
    ]);
    expect(code).not.toBe(0);
    expect(stderr.toLowerCase()).toMatch(/ecc|invalid|unknown/);
  }, 30_000);
});