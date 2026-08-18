// Workstation fallback: PNG sequence → protocol bytes → ScanSession.ingestFrame.
//
// Lives next to scan.ts deliberately. The receive main path (parseFrame →
// LTDecoder.addFrame → fnv1a) is identical whether bytes arrive from a
// webcam, a folder of PNGs, or a drag-drop import — that property is the
// whole reason this file exists. Three receive surfaces, one decoder:
//
//   1. camera SPA   → scan.ts onDecoded() → parseFrame
//   2. CLI          → src/scanner/cli.ts scanPngDirectory → parseFrame
//   3. PNG drop-in  → THIS FILE → session.ingestFrame → parseFrame
//
// Why a separate function rather than reusing scanPngDirectory: the CLI
// path owns its own LTDecoder so it can stop, retry and report per-file.
// The drop-in path feeds an already-mounted ScanSession because the user
// expects the same review UI as the camera flow — no separate result view.

import { decodeQrBytes } from "./decoder.js";

/** Minimal file shape — File/Blob already satisfy it. Lets tests pass mocks. */
export interface PngFileLike {
  readonly name: string;
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** RGBA bitmap jsQR consumes (canvas getImageData result). */
export interface RgbaImage {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

/** PNG → RGBA. Browser default uses createImageBitmap + HTMLCanvasElement. */
export type PngDecoder = (file: PngFileLike) => Promise<RgbaImage>;

export interface PngDecodeProgress {
  decoded: number;
  total: number;
  fileName: string;
  /** Cumulative bytes handed to ingestFrame so far. */
  bytesDecoded: number;
}

export interface PngDecodeResult {
  total: number;
  /** Files from which jsQR recovered a frame and we ingested it. */
  filesDecoded: number;
  /** Files with no QR (or unreadable PNG) — reported in errors[]. */
  filesRejected: number;
  /** Sum of recovered frame byte lengths. */
  bytesIngested: number;
  errors: Array<{ file: string; message: string }>;
}

export interface PngDecodeOptions {
  /** Inject for Node tests (pngjs); leave unset in the browser. */
  decoder?: PngDecoder;
  onProgress?(p: PngDecodeProgress): void;
  onFileError?(fileName: string, err: unknown): void;
}

/**
 * Decode a PNG sequence and feed each recovered frame into `ingestFrame`.
 * Files are processed in lexicographic filename order; the encoder writes
 * `frame-{sessionId:04x}-seq-{seq:06d}.png` so filename order matches seq
 * order. (localeCompare is avoided — Node ICU and Chrome ICU disagree.)
 *
 * Per-file failures are isolated: one unreadable PNG does not abort the
 * rest. The fountain stream's recovery is what makes this safe; missing
 * frames cost time, never correctness.
 */
export async function decodePngSequence(
  files: ReadonlyArray<PngFileLike>,
  ingestFrame: (bytes: Uint8Array) => void,
  opts: PngDecodeOptions = {},
): Promise<PngDecodeResult> {
  const decoder = opts.decoder ?? defaultBrowserDecoder;
  const sorted = [...files].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  const result: PngDecodeResult = {
    total: sorted.length,
    filesDecoded: 0,
    filesRejected: 0,
    bytesIngested: 0,
    errors: [],
  };

  for (let i = 0; i < sorted.length; i++) {
    const f = sorted[i]!;
    try {
      const img = await decoder(f);
      const bytes = decodeQrBytes(img.data, img.width, img.height);
      if (bytes) {
        ingestFrame(bytes);
        result.bytesIngested += bytes.length;
        result.filesDecoded++;
      } else {
        result.filesRejected++;
        result.errors.push({ file: f.name, message: "未在 PNG 中识别到 QR" });
      }
    } catch (err) {
      result.filesRejected++;
      const message = err instanceof Error ? err.message : String(err);
      result.errors.push({ file: f.name, message });
      opts.onFileError?.(f.name, err);
    }
    opts.onProgress?.({
      decoded: i + 1,
      total: sorted.length,
      fileName: f.name,
      bytesDecoded: result.bytesIngested,
    });
  }
  return result;
}

/**
 * Browser default: PNG Blob → ImageBitmap → HTMLCanvasElement → RGBA.
 *
 * Throws if invoked outside a browser (caught by the per-file try/catch
 * in decodePngSequence). Tests must inject a `decoder` option.
 */
const defaultBrowserDecoder: PngDecoder = async (file) => {
  const buf = await file.arrayBuffer();
  const blob = new Blob([buf], { type: "image/png" });
  const bitmap = await createImageBitmap(blob);
  const w = bitmap.width;
  const h = bitmap.height;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("canvas 2d context unavailable");
  ctx.drawImage(bitmap, 0, 0);
  const imageData = ctx.getImageData(0, 0, w, h);
  bitmap.close?.();
  return { data: imageData.data, width: w, height: h };
};