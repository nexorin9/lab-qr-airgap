// PNG-sequence output for the encode CLI's `png:dir` mode.
//
// Each frame becomes a PNG file named:
//   session-{sessionId:04x}-seq-{seq:06d}.png
//
// The default prefix is "session" so an operator who copies the directory off
// a USB stick sees immediately what kind of artifact it is. The CLI accepts
// `--prefix <str>` to override this for tests / lab-specific naming.
//
// The scan CLI / web SPA can then read the directory in lexical order and
// reconstruct the stream deterministically — no matter which OS wrote them.
//
// Why a directory of PNGs (and not a single ZIP / animated GIF / WebP):
//   - any device with a USB stick can be the carrier (the spec's "外接盒 / 降级"
//     use case explicitly names this scenario)
//   - the receiving CLI needs to re-scan + retry on errors; a directory of
//     independent files is the simplest fault model
//   - filename carries metadata (sessionId / seq) so order checks are cheap
//
// Task 20 — every encoder write also drops a `manifest.json` next to the
// frames (see ./manifest.ts). The scanner reads it BEFORE peeling to
// pre-validate (sessionId / k / blockLen / totalLen / payloadFnv / frameCount).

import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { renderQrPng, type QrEcc, type RenderOpts } from "./qr-canvas.js";
import {
  buildManifest,
  writeManifest,
  type EncodeManifest,
  type ManifestInput,
} from "./manifest.js";

export interface PngWriterOpts {
  /** Target directory. Will be created if missing. Existing frames cleared. */
  dir: string;
  /** Filename prefix. Default "session" so files sort as session-XXXX-…. */
  prefix?: string;
  /** Frames per second to emit. The writer enforces a real delay between
   *  writes so the on-disk timestamps tell the truth. */
  fps?: number;
  /** QR render options (version / ecc / mask / width / margin). */
  qr?: RenderOpts;
  /** ECC shortcut — overrides qr.ecc if set. Kept for CLI ergonomics. */
  ecc?: QrEcc;
  /** When provided, write a `manifest.json` next to the PNG frames.
   *  Required for the scanner's pre-peel validation; the CLI always passes it. */
  manifest?: ManifestInput;
}

export interface PngWriterStats {
  written: number;
  bytes: number;
  dir: string;
  firstSeq: number;
  lastSeq: number;
  /** Path of the manifest.json that was written (or undefined if no manifest). */
  manifestPath?: string;
}

/** Write a single frame to disk. Returns the file path. */
export async function writeOneFrame(
  dir: string,
  sessionId: number,
  seq: number,
  frameBytes: Uint8Array,
  qr?: RenderOpts,
  prefix = "session",
): Promise<string> {
  await mkdir(dir, { recursive: true });
  const { png } = await renderQrPng(frameBytes, qr);
  const filename = `${prefix}-${sessionId.toString(16).padStart(4, "0")}-seq-${seq
    .toString()
    .padStart(6, "0")}.png`;
  const path = join(dir, filename);
  await writeFile(path, png);
  return path;
}

/** Write the whole frame stream to a directory, throttled to fps.
 *  Resets the directory before starting so re-runs don't accumulate stale
 *  frames. Accepts an AsyncIterable because startStream() yields async. */
export async function writeFrameStream(
  frames: AsyncIterable<{ seq: number; bytes: Uint8Array }>,
  opts: PngWriterOpts & { sessionId: number },
): Promise<PngWriterStats> {
  const dir = opts.dir;
  // Hard reset: rm + mkdir. `recursive: true, force: true` makes the call
  // succeed even if the directory doesn't exist yet. This is the "目录存在
  // 则清空旧帧" guarantee from Task 20.
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });

  const prefix = opts.prefix ?? "session";
  const fps = opts.fps ?? 24;
  const qr: RenderOpts = {
    ...opts.qr,
    ecc: opts.ecc ?? opts.qr?.ecc ?? "L",
  };
  const periodMs = Math.max(1, Math.round(1000 / fps));

  let written = 0;
  let bytes = 0;
  let firstSeq = -1;
  let lastSeq = -1;
  const t0 = Date.now();

  for await (const { seq, bytes: frameBytes } of frames) {
    // Pace ourselves. We sleep BEFORE each write so the first frame is
    // emitted at t≈0 (no warm-up delay); the period after that is ~1000/fps.
    if (written > 0) {
      const target = t0 + written * periodMs;
      const now = Date.now();
      const wait = target - now;
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    }
    const path = await writeOneFrame(dir, opts.sessionId, seq, frameBytes, qr, prefix);
    written++;
    bytes += frameBytes.length;
    if (firstSeq === -1) firstSeq = seq;
    lastSeq = seq;
    // The first frame's filename is in `path`; we don't currently log it,
    // but the test harness can list the directory afterwards.
    void path;
  }

  let manifestPath: string | undefined;
  if (opts.manifest) {
    const m: EncodeManifest = buildManifest({
      ...opts.manifest,
      frameCount: written,
    });
    manifestPath = await writeManifest(dir, m);
  }

  return { written, bytes, dir, firstSeq, lastSeq, manifestPath };
}

/** Read back a previously written PNG directory into ordered frames.
 *  Used by the scanner CLI to rehydrate a stream from disk. */
export async function readPngDirectory(dir: string): Promise<string[]> {
  const entries = await readdir(dir);
  return entries.filter((e) => e.toLowerCase().endsWith(".png")).sort();
}