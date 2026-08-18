// QR canvas rendering for the one-way optical channel.
//
// We pin every QR parameter that matters for cross-device reproducibility:
//   - QR Version: chosen by caller's payload (default 27 → 1465B max char capacity at ECC L)
//   - Error correction: L (low — ~7% recovery; bigger payloads over the optical channel)
//   - Mask pattern: fixed (default 0) so identical input bytes produce identical bitmaps
//
// Why pin the mask: the QR stream only carries our protocol frames; we never
// need fancy mask selection. Fixing it eliminates one source of accidental
// divergence between sender and reference decoders.
//
// Library: `qrcode` (npm). Browser + Node compatible; on Node we still get a
// DataURL / buffer back, which is what qr-png.ts and stream.ts consume.

import QRCode, { type QRCodeMaskPattern } from "qrcode";

export type QrEcc = "L" | "M" | "Q" | "H";

export interface RenderOpts {
  /** QR version (1..40). 0 = auto. */
  version?: number;
  /** Error correction level. Default "L" — minimum recovery, maximum capacity. */
  ecc?: QrEcc;
  /** Mask pattern 0..7. Pinned to 0 by default for sender/receiver symmetry. */
  maskPattern?: QRCodeMaskPattern;
  /** Output pixel size for the bitmap. Default 512. */
  width?: number;
  /** Margin (modules around the QR). Default 4. */
  margin?: number;
}

export interface RenderResult {
  /** PNG bytes — ready to write to disk or send to <img>. */
  png: Uint8Array;
  /** QR version actually used (after auto). */
  version: number;
  /** ECC level actually used. */
  ecc: QrEcc;
  /** Mask pattern actually used. */
  mask: QRCodeMaskPattern;
}

/** Render arbitrary bytes into a PNG QR code using the pinned options. */
export async function renderQrPng(
  bytes: Uint8Array,
  opts: RenderOpts = {},
): Promise<RenderResult> {
  const version = opts.version ?? 27;
  const ecc = opts.ecc ?? "L";
  const mask: QRCodeMaskPattern = opts.maskPattern ?? 0;
  const width = opts.width ?? 512;
  const margin = opts.margin ?? 4;

  // qrcode v1.5 accepts the binary as a string (Latin-1 codepoints) — every
  // byte we hand it must be in [0..255]. Anything outside that would silently
  // get re-encoded and break cross-engine hashing. Our packFrame() output is
  // guaranteed to be [0..255] per byte.
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);

  const pngBuf = await QRCode.toBuffer(binary, {
    errorCorrectionLevel: ecc,
    version: version === 0 ? undefined : version,
    maskPattern: mask,
    width,
    margin,
  });

  return {
    png: new Uint8Array(pngBuf),
    version,
    ecc,
    mask,
  };
}