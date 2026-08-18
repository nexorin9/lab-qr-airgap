// Vitest coverage for the encode-side live stream server (Task 19).
//
// We don't pull up a real browser — instead we:
//   1) boot startStreamServer() on port 0 (OS picks a free port)
//   2) GET / and assert the HTML contains the canvas element + the
//      static JS module references
//   3) GET /static/canvas_renderer.js + /static/wake_lock.js and assert
//      they are served as text/javascript
//   4) GET /api/healthz and assert ok:true and a generation number
//   5) POST /api/restart and assert the generation bumps by 1
//   6) Open /api/stream with a manual Readable + assert the first SSE
//      message has a valid png_b64 frame envelope and an "end" event
//      follows after maxFramesPerClient
//
// All five pieces have to wire up together for the encode-side live
// stream to be useful, so a single integration test beats mocking.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_STREAM_PORT,
  startStreamServer,
  type StreamServerOptions,
} from "../../src/encoder/stream_server.js";
import { _resetStreamState } from "../../src/encoder/stream.js";

const SAMPLE_LAB_RECORD = {
  sample_id: "LAB-T19-20260818001",
  patient_id: "P-T19-001",
  test_time: "2026-08-18T14:30:00Z",
  device_sn: "BC-T19-A01",
  items: [
    { code: "WBC", value: 6.2, unit: "10^9/L", ref_low: 4.0, ref_high: 10.0, flag: "normal" as const },
    { code: "HGB", value: 135, unit: "g/L", ref_low: 120, ref_high: 160, flag: "normal" as const },
  ],
};

interface Harness {
  url: string;
  base: string;
  port: number;
  shutdown: () => Promise<void>;
  activeClients: () => number;
}

async function bootHarness(opts: Partial<StreamServerOptions> = {}): Promise<Harness> {
  _resetStreamState();
  const tmpDir = await mkTmpDir("lab-qr-airgap-stream");
  const inputPath = join(tmpDir, "sample.json");
  await writeFile(inputPath, JSON.stringify(SAMPLE_LAB_RECORD), "utf8");
  const handle = await startStreamServer({
    port: 0,
    inputPath,
    cacheKey: inputPath,
    maxFramesPerClient: 3, // keep tests fast
    fps: 200, // ~5ms between frames, faster than the default 24 fps
    ...opts,
  });
  const base = `http://127.0.0.1:${handle.port}`;
  return {
    url: handle.url,
    base,
    port: handle.port,
    shutdown: handle.shutdown,
    activeClients: handle.activeClients,
  };
}

async function mkTmpDir(prefix: string): Promise<string> {
  const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  await mkdir(dir, { recursive: true });
  return dir;
}

let current: Harness | null = null;
beforeEach(() => {
  current = null;
});
afterEach(async () => {
  if (current) {
    await current.shutdown();
    current = null;
  }
  _resetStreamState();
});

describe("encoder stream_server (Task 19)", () => {
  it("DEFAULT_STREAM_PORT is 5180 (documented)", () => {
    expect(DEFAULT_STREAM_PORT).toBe(5180);
  });

  it("serves the send HTML on / and /send with a Canvas element", async () => {
    current = await bootHarness();
    for (const path of ["/", "/send"]) {
      const res = await fetch(`${current.base}${path}`);
      expect(res.status, `status for ${path}`).toBe(200);
      const ct = res.headers.get("content-type") || "";
      expect(ct).toContain("text/html");
      const body = await res.text();
      expect(body, `body for ${path}`).toContain('id="qr"');
      expect(body).toContain("<canvas");
      // Static module URLs are interpolated into the <script type="module">
      // tag — confirm the wiring is in place.
      expect(body).toContain("/static/canvas_renderer.js");
      expect(body).toContain("/static/wake_lock.js");
    }
  });

  it("serves /static/canvas_renderer.js and /static/wake_lock.js as JS", async () => {
    current = await bootHarness();
    for (const path of ["/static/canvas_renderer.js", "/static/wake_lock.js"]) {
      const res = await fetch(`${current.base}${path}`);
      expect(res.status, `status for ${path}`).toBe(200);
      const ct = res.headers.get("content-type") || "";
      expect(ct).toContain("application/javascript");
      const body = await res.text();
      expect(body.length, `non-empty body for ${path}`).toBeGreaterThan(50);
    }
  });

  it("/api/healthz returns ok:true with a generation number", async () => {
    current = await bootHarness();
    const res = await fetch(`${current.base}/api/healthz`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      ok: boolean;
      generation: number;
      activeClients: number;
      inputPath: string;
    };
    expect(data.ok).toBe(true);
    expect(typeof data.generation).toBe("number");
    expect(data.generation).toBeGreaterThan(0);
    expect(data.activeClients).toBe(0);
  });

  it("POST /api/restart bumps the generation by 1", async () => {
    current = await bootHarness();
    const before = (await (await fetch(`${current.base}/api/healthz`)).json() as { generation: number }).generation;
    const post = await fetch(`${current.base}/api/restart`, { method: "POST" });
    expect(post.status).toBe(200);
    const data = (await post.json()) as { ok: boolean; generation: number };
    expect(data.ok).toBe(true);
    expect(data.generation).toBe(before + 1);
  });

  it("/api/stream emits SSE frames with valid PNG and a final 'end' event", async () => {
    current = await bootHarness({ maxFramesPerClient: 3 });
    const res = await fetch(`${current.base}/api/stream`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body?.getReader();
    expect(reader, "ReadableStream reader").toBeDefined();
    const decoder = new TextDecoder();
    let buf = "";
    let frames = 0;
    let ended = false;
    let lastGen = -1;
    let firstPayloadFnv = -1;
    let firstK = -1;
    let firstBlockLen = -1;
    // Hard timeout: 3 frames @ 5ms each + overhead → 5s ceiling.
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !ended) {
      const { value, done } = await reader!.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n\n")) !== -1) {
        const rawEvent = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        const lines = rawEvent.split("\n");
        let eventName = "message";
        let dataLine = "";
        for (const line of lines) {
          if (line.startsWith("event: ")) eventName = line.slice(7).trim();
          else if (line.startsWith("data: ")) dataLine += line.slice(6);
        }
        if (!dataLine) continue;
        if (eventName === "end") {
          ended = true;
          break;
        }
        if (eventName === "message") {
          const env = JSON.parse(dataLine) as {
            seq: number;
            generation: number;
            sessionId: number;
            totalLen: number;
            k: number;
            blockLen: number;
            payloadFnv: number;
            png_b64: string;
          };
          expect(env.seq).toBe(frames);
          expect(env.generation).toBeGreaterThan(0);
          expect(env.sessionId).toBeGreaterThan(0);
          expect(env.totalLen).toBeGreaterThan(0);
          expect(env.k).toBeGreaterThan(0);
          expect(env.blockLen).toBeGreaterThan(0);
          // The PNG must be valid base64 of a real PNG (starts with 89 50 4E 47)
          const pngBytes = Buffer.from(env.png_b64, "base64");
          expect(pngBytes.length).toBeGreaterThan(100);
          expect(pngBytes[0]).toBe(0x89);
          expect(pngBytes[1]).toBe(0x50);
          expect(pngBytes[2]).toBe(0x4e);
          expect(pngBytes[3]).toBe(0x47);
          lastGen = env.generation;
          if (frames === 0) {
            firstPayloadFnv = env.payloadFnv;
            firstK = env.k;
            firstBlockLen = env.blockLen;
          } else {
            // Same payload across frames — k, blockLen, payloadFnv stable.
            expect(env.k).toBe(firstK);
            expect(env.blockLen).toBe(firstBlockLen);
            expect(env.payloadFnv).toBe(firstPayloadFnv);
          }
          frames++;
          if (frames >= 3) {
            // We've hit maxFramesPerClient; the server should be ending
            // right after this frame.
          }
        }
      }
    }
    expect(frames).toBe(3);
    expect(ended).toBe(true);
    expect(lastGen).toBeGreaterThan(0);
  });

  it("rejects invalid JSON via /api/stream with a 400", async () => {
    const tmpDir = await mkTmpDir("lab-qr-airgap-bad");
    const inputPath = join(tmpDir, "bad.json");
    await writeFile(inputPath, "{not valid json", "utf8");
    current = await bootHarness({ inputPath });
    const res = await fetch(`${current.base}/api/stream`);
    expect(res.status).toBe(400);
    const data = (await res.json()) as { error: string; message: string };
    expect(data.error).toBe("bad_request");
    expect(data.message).toMatch(/JSON/);
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("returns 404 for unknown routes", async () => {
    current = await bootHarness();
    const res = await fetch(`${current.base}/api/does-not-exist`);
    expect(res.status).toBe(404);
  });

  it("shutdown() closes the listening socket", async () => {
    current = await bootHarness();
    const port = current.port;
    await current.shutdown();
    current = null; // already shut down — skip afterEach
    await expect(fetch(`http://127.0.0.1:${port}/api/healthz`)).rejects.toThrow();
  });
});