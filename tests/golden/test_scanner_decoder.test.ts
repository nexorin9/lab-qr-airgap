// Byte fidelity of the shared QR decoder.
//
// Guards a trap that costs a whole afternoon if it regresses: jsQR exposes
// `binaryData`, which looks like exactly what we want and is wrong. It
// re-encodes decoded code points as UTF-8, so every byte ≥ 0x80 inflates to
// two — an 84-byte frame returns as 87 bytes and our 0xD1 magic arrives as
// 0xC3 0x91. parseFrame then rejects every frame, and the symptom is not an
// error but a scanner that decodes QR codes all day and never sees a stream.
//
// Every receive surface (SPA worker, `scan --png-dir` CLI, PNG drag-import)
// funnels through decodeQrBytes, so this test protects all three at once.

import { describe, it, expect } from "vitest";
import { PNG } from "pngjs";

import { decodeQrBytes } from "../../src/scanner/web/decoder.js";
import { renderQrPng } from "../../src/encoder/qr-canvas.js";
import { packFrame, parseFrame, fnv1a, HEADER_LEN } from "../../src/core/protocol.js";
import type { FrameHeader } from "../../src/core/protocol.js";

/** Render bytes to a QR PNG and read it back as an RGBA bitmap. */
async function roundTrip(bytes: Uint8Array): Promise<Uint8Array | null> {
  const { png } = await renderQrPng(bytes, { width: 900 });
  const img = PNG.sync.read(Buffer.from(png));
  const rgba = new Uint8ClampedArray(img.data.buffer, img.data.byteOffset, img.data.byteLength);
  return decodeQrBytes(rgba, img.width, img.height);
}

describe("decodeQrBytes byte fidelity", () => {
  it("recovers a packed frame byte-for-byte, magic included", async () => {
    const block = new Uint8Array(64);
    for (let i = 0; i < block.length; i++) block[i] = (i * 7 + 3) & 0xff;
    const header: FrameHeader = {
      sessionId: 0x1234,
      seq: 9,
      k: 7,
      blockLen: block.length,
      totalLen: 400,
      payloadFnv: fnv1a(block),
    };
    const framed = packFrame(header, block);

    const recovered = await roundTrip(framed);
    expect(recovered).not.toBeNull();

    // Length first: UTF-8 re-encoding shows up here before anything else.
    expect(recovered!.length).toBe(framed.length);
    expect(recovered!.length).toBe(HEADER_LEN + block.length);
    expect(Buffer.from(recovered!).equals(Buffer.from(framed))).toBe(true);

    // And the frame must survive the real parser with its header intact.
    const parsed = parseFrame(recovered!);
    expect(parsed).not.toBeNull();
    expect(parsed!.header).toEqual(header);
  });

  it("preserves every high byte value 0x80-0xff", async () => {
    // The exact range UTF-8 re-encoding would corrupt.
    const block = new Uint8Array(128);
    for (let i = 0; i < block.length; i++) block[i] = 0x80 + (i % 0x80);
    const framed = packFrame(
      {
        sessionId: 0xffff,
        seq: 0,
        k: 2,
        blockLen: block.length,
        totalLen: block.length,
        payloadFnv: fnv1a(block),
      },
      block,
    );

    const recovered = await roundTrip(framed);
    expect(recovered).not.toBeNull();
    expect(Buffer.from(recovered!).equals(Buffer.from(framed))).toBe(true);
  });

  it("returns null for a bitmap with no QR rather than throwing", async () => {
    const blank = new Uint8ClampedArray(64 * 64 * 4).fill(255);
    expect(decodeQrBytes(blank, 64, 64)).toBeNull();
  });
});
