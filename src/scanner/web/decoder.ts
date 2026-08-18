// QR bitmap → protocol bytes. One decode path for every receive surface.
//
// The SPA worker, the `scan --png-dir` CLI (Task 7) and the drag-and-drop
// degraded import (Task 11) all funnel through decodeQrBytes(). That matters
// for more than tidiness: FNV-1a verifies the payload byte-for-byte, so a
// second decoder with different byte-mode handling would show up as a hash
// mismatch that looks like data corruption. One decoder, one behaviour.
//
// Decoder choice: jsQR. It is already the dependency the encoder golden test
// decodes with, it runs unchanged in a module Worker, in Node and in vitest,
// and it exposes `binaryData` — the raw bytes we need. Our frames are binary
// (packFrame output), never text, so byte-mode fidelity is the only property
// that matters and text-mode conveniences are irrelevant.
//
// The BitmapDecoder seam below keeps a WASM decoder (zxing-cpp et al.) a
// drop-in swap: implement the interface, pass it to setBitmapDecoder(), and
// the capture loop is untouched.

import jsQRModule from "jsqr";

/** Decodes one RGBA bitmap into raw QR payload bytes, or null if no QR found. */
export interface BitmapDecoder {
  decode(data: Uint8ClampedArray, width: number, height: number): Uint8Array | null;
}

type JsQRFn = (
  data: Uint8ClampedArray,
  width: number,
  height: number,
  opts?: { inversionAttempts?: "dontInvert" | "onlyInvert" | "attemptBoth" | "invertFirst" },
) => { data: string; binaryData: number[] } | null;

// jsqr ships a UMD bundle whose module.exports IS the function, but its .d.ts
// declares a default export. Under NodeNext the two disagree, and the shape
// differs again between Vite (bundler interop) and plain Node ESM. Normalise
// once here rather than at every call site.
const jsQR: JsQRFn =
  ((jsQRModule as unknown as { default?: JsQRFn }).default ?? jsQRModule) as JsQRFn;

export const jsqrBitmapDecoder: BitmapDecoder = {
  decode(data, width, height) {
    // "dontInvert": the sender renders dark-on-light QR. Attempting inversion
    // doubles worst-case decode time on frames that hold no QR at all, and on
    // a 60fps capture loop that latency is the whole budget.
    const found = jsQR(data, width, height, { inversionAttempts: "dontInvert" });
    if (!found) return null;
    return latin1Bytes(found.data);
  },
};

/**
 * Recover raw frame bytes from jsQR's decoded text.
 *
 * Deliberately NOT `found.binaryData`. jsQR re-encodes decoded code points as
 * UTF-8 in that field, so every byte ≥ 0x80 inflates to two bytes: our 84-byte
 * frame comes back as 87 bytes with the 0xD1 magic mangled into 0xC3 0x91.
 * parseFrame would then reject every single frame and the scanner would look
 * permanently blind while "successfully" decoding QR codes.
 *
 * The sender writes each byte as one Latin-1 code unit (see qr-canvas.ts), and
 * jsQR decodes byte-mode content back to those same code points, so reading
 * `data` one char at a time is the byte-exact inverse. The >0xFF guard is not
 * decoration: if a stream ever arrives with an ECI/UTF-8 marker the code points
 * would exceed a byte, and masking them would silently corrupt the payload —
 * better to drop the frame and let the endless fountain stream resend.
 */
function latin1Bytes(text: string): Uint8Array | null {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c > 0xff) return null;
    out[i] = c;
  }
  return out.length > 0 ? out : null;
}


let active: BitmapDecoder = jsqrBitmapDecoder;

/** Swap the decoder implementation (WASM backend, or a stub in unit tests). */
export function setBitmapDecoder(decoder: BitmapDecoder): void {
  active = decoder;
}

/** Decode one RGBA bitmap into protocol frame bytes. Null = no readable QR. */
export function decodeQrBytes(
  data: Uint8ClampedArray,
  width: number,
  height: number,
): Uint8Array | null {
  return active.decode(data, width, height);
}
