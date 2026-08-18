import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";

import { writeFrameStream } from "../../src/encoder/qr-png.js";
import { startStream } from "../../src/encoder/stream.js";
import { canonicalize } from "../../src/core/json_compact.js";
import { fnv1a, parseFrame } from "../../src/core/protocol.js";
import { renderQrPng } from "../../src/encoder/qr-canvas.js";
import { HashMismatchError, scanPngDirectory } from "../../src/scanner/cli.js";
import { decodeQrBytes } from "../../src/scanner/web/decoder.js";
import type { LabRecord } from "../../src/core/schema.js";

const PROJECT_ROOT = join(import.meta.dirname, "..", "..");
const SAMPLE_PATH = join(PROJECT_ROOT, "tests", "golden", "sample.json");
let tmpRoot = "";

beforeAll(async () => {
  tmpRoot = await mkdtemp(join(tmpdir(), "lab-qr-airgap-scan-"));
});

afterAll(async () => {
  await rm(tmpRoot, { recursive: true, force: true });
});

describe("offline PNG scanner", () => {
  it("encodes a stream, scans it, and returns byte-identical payload", async () => {
    const dir = join(tmpRoot, "roundtrip");
    const record = JSON.parse(await readFile(SAMPLE_PATH, "utf8")) as LabRecord;
    const payload = canonicalize(record);
    const sessionId = 0x1234;
    const blockLen = 256;
    const stopAfter = 12;

    const frames = startStream(record, undefined, {
      sessionId,
      bytesPerFrame: blockLen,
      stopAfterFrames: stopAfter,
      fps: 0,
    });
    await writeFrameStream(frames, {
      dir,
      sessionId,
      fps: 0,
      prefix: "scan",
      qr: { ecc: "L" },
    });

    const result = await scanPngDirectory({ pngDir: dir });
    const recovered = Buffer.from(result.payload_b64, "base64");
    expect(result.hashVerified).toBe(true);
    expect(result.sessionId).toBe(sessionId);
    expect(result.seqRange).toEqual([0, stopAfter - 1]);
    expect(result.k).toBe(Math.ceil(payload.length / blockLen));
    expect(result.payloadFnv).toBe(fnv1a(payload));
    expect(recovered.equals(Buffer.from(payload))).toBe(true);
  });

  it("preserves frame-range evidence when completed payload hash differs", async () => {
    const dir = join(tmpRoot, "tampered");
    const record: LabRecord = {
      sample_id: "SAMPLE-HASH-TEST",
      patient_id: "PATIENT-HASH-TEST",
      test_time: "2026-08-18T14:30:00Z",
      device_sn: "SCAN-TEST",
      items: [{ code: "WBC", value: 6.8, unit: "10^9/L", ref_low: 4, ref_high: 10, flag: "normal" }],
    };
    const expectedFnv = fnv1a(canonicalize(record));

    const frames = startStream(record, undefined, {
      sessionId: 77,
      bytesPerFrame: 128,
      stopAfterFrames: 3,
      fps: 0,
    });
    await writeFrameStream(frames, {
      dir,
      sessionId: 77,
      fps: 0,
      prefix: "scan",
      qr: { ecc: "L" },
    });
    const firstPng = await readFile(join(dir, "scan-004d-seq-000000.png"));
    const image = PNG.sync.read(firstPng);
    const decoded = decodeQrBytes(
      new Uint8ClampedArray(image.data.buffer, image.data.byteOffset, image.data.byteLength),
      image.width,
      image.height,
    );
    const original = parseFrame(decoded!);
    expect(original).not.toBeNull();
    const corrupt = new Uint8Array(decoded!);
    const dataOffset = 20 + 30;
    corrupt[dataOffset] = (corrupt[dataOffset]! ^ 0x01) & 0xff;
    const { png } = await renderQrPng(corrupt, { width: 900, ecc: "L" });
    await writeFile(join(dir, "scan-004d-seq-000000.png"), png);

    let scanError: unknown;
    try {
      await scanPngDirectory({ pngDir: dir });
    } catch (error) {
      scanError = error;
    }
    expect(scanError).toBeInstanceOf(HashMismatchError);
    expect((scanError as HashMismatchError).evidence).toEqual({
      sessionId: 77,
      seqRange: [0, 2],
      expectedFnv,
      actualFnv: expect.any(Number),
    });
    expect((scanError as Error).message).toBe("hash mismatch");
  });
});
