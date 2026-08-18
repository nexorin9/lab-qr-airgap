// Minimal smoke test for the LT encoder/decoder pair — runs as a plain
// `npx tsx` script so it doesn't require vitest to be installed.
//
// Acceptance: construct a 64-byte payload, split it across k=4 blocks, emit
// at least 8 frames, feed them into a fresh LTDecoder, and verify the
// assembled payload is byte-identical to the original.
//
// Source-of-truth: src/core/fountain.ts (deterministic re-implementation,
// see src/core/ref/fountain.ref.ts for the vendored reference).

import { LTEncoder, LTDecoder } from "../../src/core/fountain.js";
import { fnv1a, packFrame, parseFrame, HEADER_LEN } from "../../src/core/protocol.js";

function fail(msg: string): never {
  console.error(`✗ ${msg}`);
  process.exit(1);
}

const SESSION_ID = 1;
const K = 4;
const BLOCK_LEN = 16; // 64-byte payload / K = 16 bytes per block
const TOTAL_LEN = 64;

// 1. Build a payload that's NOT all-zero, NOT constant — has at least one
//    high-bit byte to exercise unsigned-byte handling.
const payload = new Uint8Array(TOTAL_LEN);
for (let i = 0; i < TOTAL_LEN; i++) payload[i] = (i * 7 + 13) & 0xff;
payload[0] = 0xff;
payload[TOTAL_LEN - 1] = 0xaa;

const expectedFnv = fnv1a(payload);

// 2. Encode.
const encoder = new LTEncoder(payload, BLOCK_LEN, SESSION_ID);
if (encoder.k !== K) fail(`expected k=${K}, got k=${encoder.k}`);

const FRAME_COUNT = 12; // 12 frames > K×1.18 (~5) → robust margin
const frames: Uint8Array[] = [];
for (let s = 0; s < FRAME_COUNT; s++) {
  const block = encoder.encode(s);
  const frame = packFrame(
    {
      sessionId: SESSION_ID,
      seq: s,
      k: encoder.k,
      blockLen: BLOCK_LEN,
      totalLen: TOTAL_LEN,
      payloadFnv: expectedFnv,
    },
    block,
  );
  if (frame.length !== HEADER_LEN + BLOCK_LEN) {
    fail(`frame[${s}] has wrong length ${frame.length}, expected ${HEADER_LEN + BLOCK_LEN}`);
  }
  frames.push(frame);
}

// 3. Parse round-trip + decode. Drop a few frames to exercise erasure path.
const DROP = [1, 4, 7]; // drop 3 of 12 frames — still well above K×1.18
const decoder = new LTDecoder(K, BLOCK_LEN, SESSION_ID, TOTAL_LEN);
let fed = 0;
for (let s = 0; s < frames.length; s++) {
  if (DROP.includes(s)) continue;
  const parsed = parseFrame(frames[s]!);
  if (!parsed) fail(`parseFrame failed at seq=${s}`);
  if (parsed.header.sessionId !== SESSION_ID) {
    fail(`sessionId mismatch at seq=${s}`);
  }
  decoder.addFrame(parsed.header.seq, parsed.block);
  fed++;
}

if (!decoder.isComplete) {
  fail(`decoder did NOT complete (solved=${decoder.solvedCount}/${decoder.k}, fed=${fed}, drops=${DROP.length})`);
}

// 4. Assemble + byte-compare + FNV-1a verify.
const assembled = decoder.assemble();
if (!assembled) fail(`assemble() returned null despite isComplete=true`);
if (assembled.length !== TOTAL_LEN) {
  fail(`assembled length ${assembled.length} != ${TOTAL_LEN}`);
}

let mismatch = -1;
for (let i = 0; i < TOTAL_LEN; i++) {
  if (assembled[i] !== payload[i]) {
    mismatch = i;
    break;
  }
}
if (mismatch !== -1) {
  fail(`byte mismatch at offset ${mismatch}: got 0x${assembled[mismatch]!.toString(16)}, want 0x${payload[mismatch]!.toString(16)}`);
}

const gotFnv = fnv1a(assembled);
if (gotFnv !== expectedFnv) {
  fail(`FNV-1a mismatch: got 0x${gotFnv.toString(16)}, want 0x${expectedFnv.toString(16)}`);
}

console.log(`OK smoke fountain`);
console.log(
  `  payload=${TOTAL_LEN}B k=${K} blockLen=${BLOCK_LEN} frames=${FRAME_COUNT} fed=${fed} drops=${DROP.length} ` +
    `solved=${decoder.solvedCount}/${decoder.k} dups=${decoder.framesDup}`,
);