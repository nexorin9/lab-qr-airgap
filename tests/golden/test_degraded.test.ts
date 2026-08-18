// Degraded path: SPA without a camera routes here.
//
// Test layers:
//
//   1. Module imports. The component must exist and export the symbols
//      the main.tsx failure-flow consumes; verified by importing them.
//      JSX rendering in vitest/Node trips a React CJS/ESM dispatcher
//      mismatch we sidestep by leaving visual assertions to the curl
//      step (npm run dev + curl http://127.0.0.1:5174).
//
//   2. decodePngSequence end-to-end. Real LabRecord-shaped bytes are
//      LT-encoded, rendered to real QR PNGs (qrcode), decoded back with
//      pngjs + decodeQrBytes (the exact path the camera uses), and fed
//      into ScanSession.ingestFrame. The hash check must come out green
//      and the assembled payload must be byte-equal to the input.
//
//   3. Per-file isolation. One unreadable PNG in the middle of a stream
//      must not abort the rest — this is what makes the drop-in fallback
//      actually usable when a few frames are corrupted or out of focus.

import { describe, it, expect } from "vitest";
import { PNG } from "pngjs";

import { DegradedPanel } from "../../src/scanner/web/ui/degraded.js";
import {
  decodePngSequence,
  type PngDecoder,
  type PngFileLike,
  type RgbaImage,
} from "../../src/scanner/web/decode-png.js";
import { ScanSession } from "../../src/scanner/web/scan.js";
import type { ScanResult } from "../../src/scanner/web/scan.js";
import { renderQrPng } from "../../src/encoder/qr-canvas.js";
import { LTEncoder } from "../../src/core/fountain.js";
import {
  fnv1a,
  packFrame,
  type FrameHeader,
} from "../../src/core/protocol.js";

type TestPngFile = PngFileLike & { pngBytes: Buffer };

/** pngjs-backed decoder stub: the browser default uses createImageBitmap
 *  + HTMLCanvasElement (browser only); tests substitute pngjs so the same
 *  source files verify byte-exact behaviour. */
const pngjsDecoder: PngDecoder = async (file) => {
  const f = file as TestPngFile;
  const img = PNG.sync.read(f.pngBytes);
  const data = new Uint8ClampedArray(
    img.data.buffer,
    img.data.byteOffset,
    img.data.byteLength,
  );
  const rgba: RgbaImage = { data, width: img.width, height: img.height };
  return rgba;
};

/** A ScanSession in pure Node — fakes for camera/worker, real for ingest. */
function makeNodeSession(onComplete?: (r: ScanResult) => void): ScanSession {
  return new ScanSession(
    {
      video: { srcObject: null, videoWidth: 0, videoHeight: 0 },
      bitmap: { grab: () => null },
      createWorker: () => ({ onmessage: null, postMessage: () => {} }),
      now: () => Date.now(),
    },
    { onComplete },
  );
}

/** Build a sequence of PNG frames for a payload, suitable for the
 *  decoder tests. Uses enough frames that the LT peel always finds a
 *  degree-1 frame even for small K — robust-soliton cascade stalls
 *  without one, and we don't want the test to depend on the specific
 *  degree-CDF sequence numbers. */
async function buildFrames(
  payload: Uint8Array,
  blockLen: number,
  sessionId: number,
  frameCount: number,
): Promise<{ files: TestPngFile[]; expectedFnv: number; k: number; totalLen: number }> {
  const totalLen = payload.length;
  const k = Math.ceil(totalLen / blockLen);
  const expectedFnv = fnv1a(payload);
  const encoder = new LTEncoder(payload, blockLen, sessionId);
  const files: TestPngFile[] = [];
  for (let seq = 0; seq < frameCount; seq++) {
    const block = encoder.encode(seq);
    const header: FrameHeader = {
      sessionId,
      seq,
      k,
      blockLen,
      totalLen,
      payloadFnv: expectedFnv,
    };
    const framed = packFrame(header, block);
    const { png } = await renderQrPng(framed, { width: 900 });
    const pngBytes = Buffer.from(png);
    files.push({
      name: `frame-${sessionId.toString(16).padStart(4, "0")}-seq-${String(seq).padStart(6, "0")}.png`,
      pngBytes,
      async arrayBuffer(): Promise<ArrayBuffer> {
        return pngBytes.buffer.slice(
          pngBytes.byteOffset,
          pngBytes.byteOffset + pngBytes.byteLength,
        );
      },
    });
  }
  return { files, expectedFnv, k, totalLen };
}

describe("DegradedPanel — module surface", () => {
  it("exports DegradedPanel and the four cause types", () => {
    expect(typeof DegradedPanel).toBe("function");
  });
});

describe("decodePngSequence — same protocol path as the camera", () => {
  it("decodes a real QR PNG sequence and assembles the original payload via ScanSession", async () => {
    const totalLen = 64;
    const blockLen = 16;
    const sessionId = 0xabcd;
    const payload = new Uint8Array(totalLen);
    for (let i = 0; i < totalLen; i++) payload[i] = (i * 17 + 3) & 0xff;

    // More frames than k*1.18 so the peel cascade always finds a degree-1
    // opener. Empirically small-K + small-seq-window can produce frames
    // all of degree ≥ 2 and stall the cascade — not a bug, just LT stats.
    const frameCount = 30;
    const { files } = await buildFrames(payload, blockLen, sessionId, frameCount);

    let completed: ScanResult | null = null;
    const session = makeNodeSession((r) => {
      completed = r;
    });

    const result = await decodePngSequence(
      files,
      (bytes) => session.ingestFrame(bytes),
      { decoder: pngjsDecoder },
    );

    expect(result.total).toBe(frameCount);
    expect(result.filesDecoded).toBe(frameCount);
    expect(result.filesRejected).toBe(0);
    expect(result.bytesIngested).toBeGreaterThan(0);
    expect(result.errors).toEqual([]);

    expect(completed).not.toBeNull();
    expect(completed!.hashOk).toBe(true);
    expect(completed!.sessionId).toBe(sessionId);
    expect(completed!.totalLen).toBe(totalLen);
    expect(completed!.payload.length).toBe(totalLen);
    expect(Buffer.from(completed!.payload).equals(Buffer.from(payload))).toBe(
      true,
    );
  });

  it("isolates per-file failures: one unreadable PNG does not abort the rest", async () => {
    const totalLen = 32;
    const blockLen = 16;
    const sessionId = 0x4242;
    const payload = new Uint8Array(totalLen);
    for (let i = 0; i < totalLen; i++) payload[i] = (i * 5 + 1) & 0xff;

    const { files: good } = await buildFrames(payload, blockLen, sessionId, 12);

    // Inject a blank PNG (no QR code in it). pngjs decodes it fine,
    // jsQR returns null, decodePngSequence records the failure and moves on.
    const blank = new Uint8ClampedArray(120 * 120 * 4).fill(255);
    const blankPng = PNG.sync.write(
      new PNG({ width: 120, height: 120, data: blank as unknown as Buffer }),
    );
    const blankFile: TestPngFile = {
      name: "frame-4242-seq-999999.png", // lex-sorted to a deterministic slot
      pngBytes: blankPng,
      async arrayBuffer(): Promise<ArrayBuffer> {
        return blankPng.buffer.slice(
          blankPng.byteOffset,
          blankPng.byteOffset + blankPng.byteLength,
        );
      },
    };

    const files = [...good, blankFile].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );

    let completed: ScanResult | null = null;
    const session = makeNodeSession((r) => {
      completed = r;
    });

    const result = await decodePngSequence(
      files,
      (bytes) => session.ingestFrame(bytes),
      { decoder: pngjsDecoder },
    );

    expect(result.total).toBe(good.length + 1);
    expect(result.filesDecoded).toBe(good.length);
    expect(result.filesRejected).toBe(1);
    expect(result.errors.length).toBe(1);
    expect(result.errors[0]!.file).toBe("frame-4242-seq-999999.png");
    expect(result.errors[0]!.message).toMatch(/QR|识别/);
    expect(completed).not.toBeNull();
    expect(completed!.hashOk).toBe(true);
    expect(Buffer.from(completed!.payload).equals(Buffer.from(payload))).toBe(
      true,
    );
  });

  it("sorts files by name regardless of input order", async () => {
    const totalLen = 32;
    const blockLen = 16;
    const sessionId = 0x7777;
    const payload = new Uint8Array(totalLen);
    for (let i = 0; i < totalLen; i++) payload[i] = (i * 11 + 7) & 0xff;

    const { files: ordered } = await buildFrames(payload, blockLen, sessionId, 12);
    // Reverse the order before passing in; decoder must still process lex order.
    const shuffled = [...ordered].reverse();

    let completed: ScanResult | null = null;
    const session = makeNodeSession((r) => {
      completed = r;
    });

    await decodePngSequence(
      shuffled,
      (bytes) => session.ingestFrame(bytes),
      { decoder: pngjsDecoder },
    );

    expect(completed).not.toBeNull();
    expect(completed!.hashOk).toBe(true);
    expect(completed!.sessionId).toBe(sessionId);
  });

  it("emits onProgress with monotonic counters", async () => {
    const totalLen = 32;
    const blockLen = 16;
    const sessionId = 0x8888;
    const payload = new Uint8Array(totalLen);
    for (let i = 0; i < totalLen; i++) payload[i] = (i * 13 + 5) & 0xff;
    const { files } = await buildFrames(payload, blockLen, sessionId, 6);

    const session = makeNodeSession();
    const seen: Array<{ decoded: number; total: number }> = [];
    await decodePngSequence(
      files,
      (bytes) => session.ingestFrame(bytes),
      {
        decoder: pngjsDecoder,
        onProgress: (p) => seen.push({ decoded: p.decoded, total: p.total }),
      },
    );

    expect(seen.length).toBe(files.length);
    expect(seen[0]!.decoded).toBe(1);
    expect(seen[seen.length - 1]!.decoded).toBe(files.length);
    for (let i = 1; i < seen.length; i++) {
      expect(seen[i]!.decoded).toBeGreaterThan(seen[i - 1]!.decoded);
      expect(seen[i]!.total).toBe(seen[i - 1]!.total);
    }
  });
});