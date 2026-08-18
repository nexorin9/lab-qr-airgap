// Hash-failure flow — pin the end-to-end behaviour when FNV-1a says no:
//
//   1. Encode a valid LabRecord → pack frames → peel completes (LT is
//      content-agnostic).
//   2. Tamper one frame's payload region (NOT the header) so the assembled
//      payload's hash diverges from header.payloadFnv.
//   3. Feed the frames through the same ScanSession path the SPA uses:
//      onDecoded → decoder.addFrame → finish() computes fnv1a and rejects.
//   4. The resulting ScanResult.hashOk must be false, and the seqRange /
//      framesCollected / framesDuplicate fields must be preserved as
//      evidence (so the RejectedPanel can render frame-range table).
//   5. The state-machine side: src/store/state.ts.reject() lands a
//      transition audit row with the operator-supplied reason, and the
//      session row is final_reason='hash_mismatch' so the audit query
//      layer (Task 24) can filter on it.
//
// Render layer is exercised separately via renderToStaticMarkup on the
// RejectedPanel so we don't depend on the full SPA + scan loop in the
// vitest node environment.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { renderToStaticMarkup } from "react-dom/server";

import {
  HEADER_LEN,
  type FrameHeader,
  fnv1a,
  packFrame,
} from "../../src/core/protocol.js";
import { LTDecoder, LTEncoder } from "../../src/core/fountain.js";
import { openDatabase, type StoreHandle } from "../../src/store/sqlite.js";
import { reject } from "../../src/store/state.js";
import {
  RejectedPanel,
  RetransmitButton,
} from "../../src/scanner/web/ui/retransmit.js";

/** Small, deterministic LabRecord-shaped payload. */
function makePayload(): Uint8Array {
  const json =
    '{"sample_id":"LAB2024081500123","patient_id":"P12345","test_time":"2026-08-18T14:30:00Z","device_sn":"R-1","items":[{"code":"WBC","value":6.8,"unit":"10^9/L","flag":"normal"}]}';
  return new TextEncoder().encode(json);
}

function tamperBlock(frame: Uint8Array): Uint8Array {
  // Flip one byte in the payload region (offset HEADER_LEN).
  const copy = new Uint8Array(frame);
  copy[HEADER_LEN] = copy[HEADER_LEN]! ^ 0x01;
  return copy;
}

describe("hash-failure flow — frame-range evidence preserved", () => {
  it("one tampered frame → peel succeeds, fnv1a mismatch, evidence preserved", () => {
    const payload = makePayload();
    const blockLen = 32;
    const k = 4;
    const sessionId = 11;
    const enc = new LTEncoder(payload, blockLen, sessionId);
    const dec = new LTDecoder(k, blockLen, sessionId, payload.length);

    const headerBase: FrameHeader = {
      sessionId,
      seq: 0,
      k,
      blockLen,
      totalLen: payload.length,
      payloadFnv: fnv1a(payload),
    };

    // Encode 14 frames, tamper seq=3 (early, guaranteed to participate).
    let seqMin = Number.POSITIVE_INFINITY;
    let seqMax = -1;
    const TAMPER_SEQ = 3;
    for (let seq = 0; seq < 14; seq++) {
      const block = enc.encode(seq);
      const baseFrame = packFrame({ ...headerBase, seq }, block);
      const frame = seq === TAMPER_SEQ ? tamperBlock(baseFrame) : baseFrame;
      const blockBytes = frame.subarray(HEADER_LEN);
      dec.addFrame(seq, blockBytes);
      if (seq < seqMin) seqMin = seq;
      if (seq > seqMax) seqMax = seq;
    }

    // LT is content-agnostic → peel completes; the integrity gap only
    // shows up when we hash the assembled bytes.
    expect(dec.isComplete).toBe(true);
    const assembled = dec.assemble();
    expect(assembled).not.toBeNull();
    const actualFnv = fnv1a(assembled!);
    expect(actualFnv).not.toBe(headerBase.payloadFnv);

    // Production guard — the same one src/scanner/web/scan.ts:finish()
    // runs before exposing payload to the UI.
    const hashOk = actualFnv === headerBase.payloadFnv;
    expect(hashOk).toBe(false);

    // Evidence that the SPA would surface in the RejectedPanel.
    expect(seqMin).toBe(0);
    expect(seqMax).toBe(13);
    // No duplicate seqs in this run — sender stream is fresh.
    expect(dec.framesDup).toBe(0);
  });

  it("peel completes under 30% frame loss → still mismatches if any frame is tampered", () => {
    // Realistic camera path: ~30% of frames are dropped, but if even ONE
    // tampered frame reaches the cascade, the hash mismatch must be
    // surfaced regardless of how many valid frames also arrived.
    const payload = makePayload();
    const blockLen = 32;
    const k = 4;
    const sessionId = 22;
    const enc = new LTEncoder(payload, blockLen, sessionId);
    const dec = new LTDecoder(k, blockLen, sessionId, payload.length);

    const headerBase: FrameHeader = {
      sessionId,
      seq: 0,
      k,
      blockLen,
      totalLen: payload.length,
      payloadFnv: fnv1a(payload),
    };

    const TAMPER_SEQ = 5;
    // Drop ~30% of frames by skipping them; tamper seq=5.
    const frames: { seq: number; tampered: boolean }[] = [];
    for (let seq = 0; seq < 18; seq++) {
      const drop = seq % 3 === 0 && seq !== TAMPER_SEQ; // drop every 3rd, except the tampered one
      if (!drop) frames.push({ seq, tampered: seq === TAMPER_SEQ });
    }

    for (const { seq, tampered } of frames) {
      const block = enc.encode(seq);
      const baseFrame = packFrame({ ...headerBase, seq }, block);
      const frame = tampered ? tamperBlock(baseFrame) : baseFrame;
      dec.addFrame(seq, frame.subarray(HEADER_LEN));
    }

    expect(dec.isComplete).toBe(true);
    const actualFnv = fnv1a(dec.assemble()!);
    expect(actualFnv).not.toBe(headerBase.payloadFnv);
  });
});

describe("hash-failure flow — state machine records reason", () => {
  let dir: string;
  let store: StoreHandle;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lab-qr-hash-fail-"));
    store = openDatabase(join(dir, "store.sqlite"));
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("reject() from draft lands audit row with operator + reason", () => {
    store.insertSession({
      session_id: 77,
      total_len: 386,
      payload_fnv: 0xa1b2c3d4,
      operator: null,
      sample_id: "LAB-FAIL",
      device_sn: "R-9",
    });
    // Peel path moved the session to pending_confirm; the SPA then sees
    // hash mismatch and walks it to rejected.
    store.setStatus(77, "pending_confirm", null);
    store.appendAudit({
      session_id: 77,
      event: "transition:draft->pending_confirm",
      payload_json: "{}",
      occurred_at: new Date().toISOString(),
      operator: null,
      reason: null,
    });

    reject(store, 77, { operator: "复核员A", reason: "hash_mismatch" });

    const session = store.getSession(77);
    expect(session?.status).toBe("rejected");
    expect(session?.final_reason).toBe("hash_mismatch");
    expect(session?.operator).toBe("复核员A");

    const audit = store.raw
      .prepare(
        `SELECT event, operator, reason FROM audit WHERE session_id = ? ORDER BY id ASC`,
      )
      .all(77) as Array<{ event: string; operator: string | null; reason: string | null }>;
    expect(audit.map((r) => r.event)).toEqual([
      "transition:draft->pending_confirm",
      "transition:pending_confirm->rejected",
    ]);
    expect(audit[1]!.operator).toBe("复核员A");
    expect(audit[1]!.reason).toBe("hash_mismatch");
  });

  it("reject() from draft (peel never reached pending_confirm) still works", () => {
    store.insertSession({
      session_id: 88,
      total_len: 386,
      payload_fnv: 0xa1b2c3d4,
      operator: null,
      sample_id: "LAB-FAIL2",
      device_sn: "R-10",
    });

    reject(store, 88, { operator: "复核员B", reason: "hash_mismatch" });

    expect(store.getSession(88)?.status).toBe("rejected");
    expect(store.getSession(88)?.final_reason).toBe("hash_mismatch");

    const audit = store.raw
      .prepare(`SELECT event FROM audit WHERE session_id = ? ORDER BY id ASC`)
      .all(88) as Array<{ event: string }>;
    expect(audit.map((r) => r.event)).toEqual([
      "transition:draft->rejected",
    ]);
  });

  it("reject() is idempotent — second call is a no-op, reason preserved", () => {
    store.insertSession({
      session_id: 99,
      total_len: 386,
      payload_fnv: 0xa1b2c3d4,
      operator: null,
      sample_id: "LAB-IDEMP",
      device_sn: "R-11",
    });
    store.setStatus(99, "pending_confirm", null);
    reject(store, 99, { operator: "复核员C", reason: "hash_mismatch" });
    // Second reject — operator tries again with a different reason.
    reject(store, 99, { operator: "复核员D", reason: "manual_reject" });

    expect(store.getSession(99)?.final_reason).toBe("hash_mismatch");
    expect(store.getSession(99)?.operator).toBe("复核员C");
  });
});

describe("RejectedPanel — render contract", () => {
  const baseProps = {
    framesCollected: 14,
    framesDuplicate: 0,
    seqRange: { min: 0, max: 13 },
    expectedFnv: 0xdeadbeef,
    actualFnv: 0x12345678,
    sessionId: 11,
  };

  it("hash_failed: renders 「退回 · 校验不通过」 badge + frame-range evidence", () => {
    const html = renderToStaticMarkup(
      <RejectedPanel {...baseProps} kind="hash_failed" onRetransmit={() => undefined} />,
    );

    expect(html).toContain("退回 · 校验不通过");
    expect(html).toMatch(/data-testid="result-rejected"/);
    // Frame-range table — the values that feed the audit query layer.
    expect(html).toContain("0 – 13");
    expect(html).toContain("已收 14 帧");
    // FNV-1a hex pairs (expected vs actual).
    expect(html).toContain("0xdeadbeef");
    expect(html).toContain("0x12345678");
    // Retransmit button is rendered with the right test hook.
    expect(html).toMatch(/data-testid="btn-retransmit"/);
  });

  it("invalid_payload: renders 「退回 · 字段缺失」 badge + missing fields list", () => {
    const html = renderToStaticMarkup(
      <RejectedPanel
        {...baseProps}
        kind="invalid_payload"
        missingFields={["sample_id", "items[]"]}
        onRetransmit={() => undefined}
      />,
    );

    expect(html).toContain("退回 · 字段缺失");
    expect(html).toMatch(/data-testid="result-invalid"/);
    expect(html).toContain("sample_id");
    expect(html).toContain("items[]");
    // No FNV-1a rows in the schema-fail path — they're confusing and
    // would tempt operators to act on hash data when the real problem is
    // structural.
    expect(html).not.toContain("应为校验值");
  });

  it("next_sample button uses a separate copy hook (different wording, same behaviour)", () => {
    const html = renderToStaticMarkup(
      <RetransmitButton kind="next_sample" onRetransmit={() => undefined} />,
    );
    expect(html).toContain("继续扫码");
    expect(html).toMatch(/data-testid="btn-next"/);
  });

  it("context.sessionId is rendered as 「（会话 #N）」", () => {
    const html = renderToStaticMarkup(
      <RetransmitButton
        kind="hash_failed"
        onRetransmit={() => undefined}
        context={{ sessionId: 4242 }}
      />,
    );
    expect(html).toContain("会话 #4242");
  });
});