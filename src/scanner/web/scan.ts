// Workstation capture loop: camera → decode workers → LT decoder → hash verify.
//
// This is the receive main path of the optical channel, kept intact: pull a
// video frame, decode a QR, parse the self-describing header, feed the
// fountain decoder, and on completion verify FNV-1a before anything downstream
// is allowed to treat the payload as a lab record. Three field lessons from
// the reference implementation are load-bearing and are preserved verbatim in
// spirit:
//
//  1. frameRate: demand `exact` first, fall back to `ideal`. iOS treats
//     {ideal: 60} as a suggestion and quietly delivers 30, halving throughput.
//  2. requestVideoFrameCallback chains survive a stopped stream and resume on
//     the next one. A generation counter is the only reliable way to kill an
//     old loop — without it you get zombie capture loops feeding a stale
//     decoder, which manifests as a transfer that never completes.
//  3. Progress must track frames COLLECTED, not blocks solved. LT peeling
//     back-loads its solve cascade, so a blocks-solved bar sits at ~0% and
//     then teleports to done — it reads as a hang and operators walk away
//     mid-transfer.
//
// Structure note: everything the loop touches is injected (video, camera,
// worker factory, clock). The browser wires real DOM objects in main.tsx;
// unit tests drive the same class in plain Node with fakes, which is how the
// zombie-loop and progress-semantics guarantees stay verifiable.

import { LTDecoder } from "../../core/fountain.js";
import { fnv1a, parseFrame, type FrameHeader } from "../../core/protocol.js";
import { validateLabRecord } from "../../core/validate.js";
import type { DecodeRequest, DecodeResponse } from "./worker.js";

/** Expected frames ≈ K × this (robust-soliton ε). Drives the progress bar. */
export const OVERHEAD_EST = 1.18;

/**
 * P95 decode latency above which the worker pool is "slow" — flag the UI so
 * the operator can shrink the frame, drop the worker count, or use PNG import.
 * 50 ms is roughly the budget for a 20 fps steady stream on a mid-tier mobile
 * device; sustained misses mean QR detection is fighting the framebuffer.
 */
export const SLOW_DECODE_P95_MS = 50;

/**
 * Decode timing snapshot for the metrics panel. `null` percentiles mean
 * "not enough samples yet" — the UI renders an em-dash instead of a number.
 */
export interface DecodeMetrics {
  count: number;
  p50Ms: number | null;
  p95Ms: number | null;
  /** True when P95 exceeded SLOW_DECODE_P95_MS — UI shows red warning. */
  slow: boolean;
}

/**
 * Pure percentile calculation over a window of decode durations (ms).
 *
 *   - empty input → all nulls, slow=false
 *   - 1 sample    → both percentiles equal that sample
 *   - ≥2 samples  → nearest-rank on a sorted copy
 *
 * nearest-rank is the documented convention for "P95 of frame latencies" in
 * observability tooling; interpolation would just add a source of UI drift.
 */
export function computeDecodeMetrics(
  decodeTimes: readonly number[],
): DecodeMetrics {
  const n = decodeTimes.length;
  if (n === 0) {
    return { count: 0, p50Ms: null, p95Ms: null, slow: false };
  }
  const sorted = [...decodeTimes].sort((a, b) => a - b);
  const pick = (q: number): number => sorted[Math.min(n - 1, Math.floor(n * q))]!;
  const p50Ms = pick(0.5);
  const p95Ms = pick(0.95);
  return { count: n, p50Ms, p95Ms, slow: p95Ms > SLOW_DECODE_P95_MS };
}

export interface ScanProgress {
  sessionId: number;
  /** Distinct frames received — the linear, honest progress signal. */
  framesCollected: number;
  /** Duplicate frames seen (stream looped past us). */
  framesDuplicate: number;
  /** K × OVERHEAD_EST, rounded — the denominator shown to the operator. */
  framesExpected: number;
  /** Blocks the peeling cascade has solved. Reported separately, never as %. */
  blocksSolved: number;
  k: number;
  blockLen: number;
  totalLen: number;
  /** Clamped to 0.99 until the payload is actually assembled and verified. */
  ratio: number;
}

export interface ScanResult {
  sessionId: number;
  payload: Uint8Array;
  /** FNV-1a over the assembled payload matched the header. */
  hashOk: boolean;
  expectedFnv: number;
  actualFnv: number;
  /** Inclusive seq range actually observed — retained as audit evidence. */
  seqRange: { min: number; max: number };
  framesCollected: number;
  framesDuplicate: number;
  totalLen: number;
  elapsedSeconds: number;
}

/** Why capture could not run. `secure_context` drives the Task 11 fallback. */
export type ScanFailure =
  | { kind: "secure_context"; message: string }
  | { kind: "camera"; message: string };

export interface ScanCallbacks {
  onStatus?(text: string): void;
  onProgress?(p: ScanProgress): void;
  onComplete?(r: ScanResult): void;
  onFailure?(f: ScanFailure): void;
}

export interface ScanSettings {
  captureWidth: number;
  captureFps: number;
  workerCount: number;
}

export const DEFAULT_SETTINGS: ScanSettings = {
  captureWidth: 1280,
  captureFps: 60,
  workerCount: 4,
};

// ---------------------------------------------------------------------------
// Structural interfaces — the DOM subset the loop needs, and nothing more.
// ---------------------------------------------------------------------------

export interface TrackLike {
  stop(): void;
  getSettings?(): { width?: number; height?: number; frameRate?: number };
}

export interface StreamLike {
  getTracks(): TrackLike[];
  getVideoTracks?(): TrackLike[];
}

export interface VideoLike {
  videoWidth: number;
  videoHeight: number;
  srcObject: unknown;
  play?(): Promise<void>;
  requestVideoFrameCallback?(cb: () => void): number;
}

export interface BitmapSource {
  /** Draw the current video frame and return its RGBA buffer. */
  grab(video: VideoLike): { buf: ArrayBuffer; w: number; h: number } | null;
}

export interface DecodeWorkerLike {
  postMessage(msg: DecodeRequest, transfer?: Transferable[]): void;
  terminate?(): void;
  onmessage: ((e: { data: DecodeResponse }) => void) | null;
}

export interface ScanDeps {
  video: VideoLike;
  bitmap: BitmapSource;
  getUserMedia?: (constraints: unknown) => Promise<StreamLike>;
  createWorker: (slot: number) => DecodeWorkerLike;
  now: () => number;
  /** Fallback scheduler when requestVideoFrameCallback is unavailable. */
  scheduleFallback?: (cb: () => void) => void;
  requestWakeLock?: () => Promise<unknown>;
}

/**
 * One scan session. `start()` may be called again after stop()/completion;
 * every call bumps the generation so any in-flight callback chain from the
 * previous run retires on its next tick.
 */
export class ScanSession {
  private captureGen = 0;
  private done = false;
  private stream: StreamLike | null = null;
  private decoder: LTDecoder | null = null;
  private header: FrameHeader | null = null;
  private sessionId = -1;
  private startTs = 0;
  private frameId = 0;
  private seqMin = Number.POSITIVE_INFINITY;
  private seqMax = -1;

  private readonly workers: DecodeWorkerLike[] = [];
  private readonly busy: boolean[] = [];
  /**
   * Decode durations in milliseconds (post → onmessage delta). Bounded
   * window — old samples drop off so a slow first batch doesn't poison
   * the metrics for the rest of the session. P50/P95 are derived in
   * computeDecodeMetrics(); raw samples stay private to the session.
   */
  private readonly decodeTimes: number[] = [];
  /**
   * Window cap for the metrics panel. 200 samples is ~3-10 s of capture at
   * 20-60 fps — enough to smooth jitter without making the operator wait
   * to see a real change.
   */
  static readonly DECODE_WINDOW = 200;
  /** postMessage ts keyed by frame id — consumed once in onmessage. */
  private readonly decodeStart: Map<number, number> = new Map();
  /** Capture wall-clock stamps — kept for parity with decodeTimes if needed. */
  readonly captureTimes: number[] = [];

  constructor(
    private readonly deps: ScanDeps,
    private readonly cb: ScanCallbacks = {},
  ) {}

  /** Current generation. Tests assert old loops observe a stale value. */
  get generation(): number {
    return this.captureGen;
  }

  get isDone(): boolean {
    return this.done;
  }

  /** Snapshot of decode-timing percentiles over the recent window. */
  currentDecodeMetrics(): DecodeMetrics {
    return computeDecodeMetrics(this.decodeTimes);
  }

  async start(settings: Partial<ScanSettings> = {}): Promise<boolean> {
    const cfg = { ...DEFAULT_SETTINGS, ...settings };
    const getUserMedia = this.deps.getUserMedia;

    // On insecure origins getUserMedia does not exist AT ALL — this is the
    // plain-http-over-LAN case. localhost is exempt; any other host needs
    // https. Reported as a distinct failure kind so the UI can offer the
    // PNG-sequence import path instead of a dead end.
    if (!getUserMedia) {
      this.cb.onFailure?.({
        kind: "secure_context",
        message:
          "摄像头需要安全上下文：请通过 https 访问本页（npm run dev:https），" +
          "或改用 PNG 帧序列导入 / CLI 扫码。",
      });
      return false;
    }

    this.done = false;
    this.resetTransferState();

    const base = {
      facingMode: "environment",
      width: { ideal: cfg.captureWidth },
      height: { ideal: Math.round((cfg.captureWidth * 3) / 4) },
    };

    try {
      try {
        this.stream = await getUserMedia({
          audio: false,
          video: { ...base, frameRate: { exact: cfg.captureFps } },
        });
      } catch {
        // exact rejected by the device — take whatever it will give us.
        this.stream = await getUserMedia({
          audio: false,
          video: { ...base, frameRate: { ideal: cfg.captureFps } },
        });
      }
    } catch (err) {
      this.cb.onFailure?.({
        kind: "camera",
        message: `摄像头打开失败：${err instanceof Error ? err.message : String(err)}`,
      });
      return false;
    }

    this.deps.video.srcObject = this.stream;
    await this.deps.video.play?.().catch(() => undefined);

    const track = this.stream.getVideoTracks?.()[0] ?? this.stream.getTracks()[0];
    const s = track?.getSettings?.();
    this.cb.onStatus?.(
      s
        ? `摄像头 ${s.width ?? "?"}×${s.height ?? "?"}@${s.frameRate ?? "?"} — 正在寻找 QR 流…`
        : "摄像头已就绪 — 正在寻找 QR 流…",
    );

    this.spawnWorkers(cfg.workerCount);

    this.captureGen++;
    this.scheduleFrame(this.captureGen);

    // Screen must not sleep mid-transfer: a blanked screen stops rVFC and the
    // sender keeps broadcasting into nothing. Permission refusal is harmless.
    try {
      await this.deps.requestWakeLock?.();
    } catch {
      /* fine */
    }
    return true;
  }

  /** Stop capture, release camera and workers, retire the callback chain. */
  stop(): void {
    this.captureGen++;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    for (const w of this.workers) {
      w.onmessage = null;
      w.terminate?.();
    }
    this.workers.length = 0;
    this.busy.length = 0;
  }

  /** Discard the current transfer and listen for a fresh sessionId. */
  reset(): void {
    this.resetTransferState();
    this.done = false;
    this.captureGen++;
    this.scheduleFrame(this.captureGen);
  }

  private resetTransferState(): void {
    this.decoder = null;
    this.header = null;
    this.sessionId = -1;
    this.startTs = 0;
    this.seqMin = Number.POSITIVE_INFINITY;
    this.seqMax = -1;
    this.decodeTimes.length = 0;
    this.decodeStart.clear();
    this.captureTimes.length = 0;
  }

  private spawnWorkers(count: number): void {
    for (let i = 0; i < count; i++) {
      const worker = this.deps.createWorker(i);
      const slot = i;
      worker.onmessage = (e) => {
        const { id, bytes } = e.data;
        if (id === -1) return; // warm-up pong — slot was never marked busy
        this.busy[slot] = false;
        // Decode duration: post → onmessage. We can't measure inside the
        // worker (no clock skew across realms), so we do it on the main
        // thread using the now() injection point. Negative deltas are
        // impossible with a monotonic clock; defend against clock jitter
        // by flooring at 0.
        const start = this.decodeStart.get(id);
        if (start !== undefined) {
          const dur = Math.max(0, this.deps.now() - start);
          this.decodeTimes.push(dur);
          if (this.decodeTimes.length > ScanSession.DECODE_WINDOW) {
            this.decodeTimes.shift();
          }
          this.decodeStart.delete(id);
        }
        if (bytes) this.onDecoded(bytes);
      };
      this.workers.push(worker);
      this.busy.push(false);
    }
  }

  /**
   * rVFC chain. `gen` is captured at schedule time: a callback queued by a
   * previous run sees gen !== captureGen and retires instead of feeding a
   * stale decoder.
   */
  private scheduleFrame(gen: number): void {
    if (this.done || gen !== this.captureGen) return;
    const video = this.deps.video;
    const next = () => {
      if (this.done || gen !== this.captureGen) return;
      this.captureFrame();
      this.scheduleFrame(gen);
    };
    if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(next);
    else if (this.deps.scheduleFallback) this.deps.scheduleFallback(next);
  }

  private captureFrame(): void {
    const slot = this.busy.indexOf(false);
    if (slot === -1) return; // every worker busy — drop it, the stream loops
    const frame = this.deps.bitmap.grab(this.deps.video);
    if (!frame) return; // video not sized yet
    const ts = this.deps.now();
    this.captureTimes.push(ts);
    const id = this.frameId++;
    // Stash the post-time so the onmessage handler can compute decode
    // duration. The id is unique within a session; collisions across
    // sessions can't happen because finish() bumps frameId indirectly
    // via the reset path.
    this.decodeStart.set(id, ts);
    this.busy[slot] = true;
    this.workers[slot]!.postMessage(
      { id, buf: frame.buf, w: frame.w, h: frame.h },
      [frame.buf],
    );
  }

  /** Frame bytes arrived from a worker — the fountain half of the main path. */
  private onDecoded(bytes: Uint8Array): void {
    if (this.done) return;

    const parsed = parseFrame(bytes);
    if (!parsed) return; // not one of our frames, or truncated read
    const { header, block } = parsed;

    // A new sessionId simply starts a fresh transfer — no handshake needed,
    // every frame is self-describing.
    if (!this.decoder || this.sessionId !== header.sessionId) {
      this.decoder = new LTDecoder(
        header.k,
        header.blockLen,
        header.sessionId,
        header.totalLen,
      );
      this.sessionId = header.sessionId;
      this.header = header;
      this.startTs = this.deps.now();
      this.seqMin = Number.POSITIVE_INFINITY;
      this.seqMax = -1;
    }

    this.decoder.addFrame(header.seq, block);
    if (header.seq < this.seqMin) this.seqMin = header.seq;
    if (header.seq > this.seqMax) this.seqMax = header.seq;

    this.cb.onProgress?.(this.snapshot());

    if (this.decoder.isComplete) this.finish();
  }

  private snapshot(): ScanProgress {
    const d = this.decoder!;
    const framesExpected = Math.max(1, Math.round(d.k * OVERHEAD_EST));
    return {
      sessionId: d.sessionId,
      framesCollected: d.framesNew,
      framesDuplicate: d.framesDup,
      framesExpected,
      blocksSolved: d.solvedCount,
      k: d.k,
      blockLen: d.blockLen,
      totalLen: d.totalLen,
      // Frames collected, never blocks solved — see header note 3.
      ratio: Math.min(0.99, d.framesNew / (d.k * OVERHEAD_EST)),
    };
  }

  private finish(): void {
    const decoder = this.decoder!;
    const header = this.header!;
    const payload = decoder.assemble()!;

    this.done = true;
    this.captureGen++; // retire the capture chain before any UI work
    this.stream?.getTracks().forEach((t) => t.stop());

    const actualFnv = fnv1a(payload);
    const expectedFnv = header.payloadFnv >>> 0;

    // Round-trip verification — same guard as scanner/cli.ts. After FNV-1a
    // passes we still re-canonicalize the parsed bytes on this end and
    // check byte-equality with the assembled payload. Any silent drift
    // (key reorder, decimal trailing zeros, NFD vs NFC) gets caught here
    // before the UI shows a green checkmark.
    //
    // The round-trip only runs when the payload parses as a LabRecord.
    // Synthetic test fixtures and stray LT streams may carry non-JSON
    // payloads; FNV-1a is the authoritative integrity gate in those cases
    // and the round-trip is just an additional drift check for the
    // LabRecord JSON wire format.
    let hashOk = actualFnv === expectedFnv;
    if (hashOk) {
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(payload);
        const parsed = JSON.parse(text);
        const revalidated = validateLabRecord(parsed);
        if (revalidated.ok) {
          // Only enforce byte equality for valid LabRecord JSON. For other
          // shapes (raw bytes, future protocol extensions) FNV-1a is the
          // sole integrity gate.
          if (
            revalidated.bytes.length !== payload.length ||
            !revalidated.bytes.every((b, i) => b === payload[i])
          ) {
            hashOk = false;
          }
        }
      } catch {
        // Payload is not valid UTF-8 JSON — leave hashOk at the FNV-1a result.
      }
    }

    this.cb.onComplete?.({
      sessionId: decoder.sessionId,
      payload,
      hashOk,
      expectedFnv,
      actualFnv,
      seqRange: {
        min: this.seqMin === Number.POSITIVE_INFINITY ? 0 : this.seqMin,
        max: this.seqMax < 0 ? 0 : this.seqMax,
      },
      framesCollected: decoder.framesNew,
      framesDuplicate: decoder.framesDup,
      totalLen: decoder.totalLen,
      elapsedSeconds: (this.deps.now() - this.startTs) / 1000,
    });
  }

  /**
   * Feed frame bytes directly, bypassing camera capture. Used by the PNG
   * import fallback (Task 11) and by unit tests, so both exercise the exact
   * decode → peel → verify path the camera uses.
   */
  ingestFrame(bytes: Uint8Array): void {
    this.onDecoded(bytes);
  }
}

// ---------------------------------------------------------------------------
// Browser wiring helpers.
// ---------------------------------------------------------------------------

/** Canvas-backed bitmap grabber over a real <video>. */
export function canvasBitmapSource(canvas: HTMLCanvasElement): BitmapSource {
  return {
    grab(video) {
      const w = video.videoWidth;
      const h = video.videoHeight;
      if (!w || !h) return null;
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return null;
      ctx.drawImage(video as unknown as CanvasImageSource, 0, 0);
      const img = ctx.getImageData(0, 0, w, h);
      return { buf: img.data.buffer as ArrayBuffer, w, h };
    },
  };
}

/** Real browser dependencies: camera, canvas grabber, module workers. */
export function browserScanDeps(
  video: HTMLVideoElement,
  canvas: HTMLCanvasElement,
): ScanDeps {
  const media = navigator.mediaDevices;
  return {
    video: video as unknown as VideoLike,
    bitmap: canvasBitmapSource(canvas),
    getUserMedia: media?.getUserMedia
      ? (c) => media.getUserMedia(c as MediaStreamConstraints) as Promise<StreamLike>
      : undefined,
    createWorker: () =>
      new Worker(new URL("./worker.ts", import.meta.url), {
        type: "module",
      }) as unknown as DecodeWorkerLike,
    now: () => performance.now(),
    scheduleFallback: (cb) => {
      requestAnimationFrame(() => cb());
    },
    requestWakeLock: () =>
      (
        navigator as Navigator & {
          wakeLock?: { request(t: "screen"): Promise<unknown> };
        }
      ).wakeLock?.request("screen") ?? Promise.resolve(undefined),
  };
}
