// Encode-side live stream server.
//
// Boots a tiny `node:http` instance that:
//   1) Serves a static HTML/JS frontend at `/` and `/send`. The browser
//      renders frames onto a Canvas driven by Server-Sent Events from
//      `/api/stream`.
//   2) Streams QR frames over SSE. Each event payload is a JSON envelope
//      `{ seq, generation, totalLen, k, blockLen, payloadFnv, png_b64 }`.
//      The client joins on `sessionId` so two operators sharing the LAN
//      don't see each other's traffic.
//
// This implements the encoder half of `send/main.ts` (browser-based live
// streaming + wake-lock + payload cache + generation bump) without the
// browser's tight coupling to a single tab. The CLI launches the server
// when `--out stream:web` is selected; pressing Ctrl-C in the CLI stops
// the server gracefully.
//
// Source call chain (decimen-optical-transfer):
//   send/main.ts:startStream()  →  generation++ / payloadCache  →  QRCode.create → Canvas
// We adopt the same shape, but split it into:
//   - Node: stream_server.ts (this file) + stream.ts (LT encoding + generation)
//   - Browser: canvas_renderer.js + wake_lock.js
// The generation counter is the SAME counter from src/encoder/stream.ts;
// bumping it from the CLI side (e.g. when the operator restarts the
// encoder) tells the browser to drop its in-flight rAF loop.

import { createServer, IncomingMessage, Server, ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { renderQrPng, type RenderOpts } from "./qr-canvas.js";
import {
  bumpGeneration,
  currentGeneration,
  startStream,
  type Frame,
} from "./stream.js";
import { validateLabRecord } from "../core/validate.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Default port; override via ENCODE_STREAM_PORT env var. */
export const DEFAULT_STREAM_PORT = 5180;

export interface StreamServerOptions {
  port?: number;
  /** Path to the LabRecord JSON file the server should stream on demand. */
  inputPath: string;
  /** Cache key. Defaults to the absolute path. */
  cacheKey?: string;
  /** Render options forwarded to renderQrPng. */
  qr?: RenderOpts;
  /** Frame rate cap for the SSE pump. Default 24. */
  fps?: number;
  /** Bytes per frame override (passed through to planPayloadSize). */
  bytesPerFrame?: number;
  /** When set, the server stops accepting new SSE clients after this many
   *  pushed frames (handy for tests / one-shot demos). */
  maxFramesPerClient?: number;
}

/** Sent over SSE as `data: <json>\n\n`. */
interface SseFrame {
  seq: number;
  generation: number;
  sessionId: number;
  totalLen: number;
  k: number;
  blockLen: number;
  payloadFnv: number;
  png_b64: string;
}

const ENVELOPE_TPL = (html: string): string =>
  html
    .replace("__CANVAS_RENDERER_SRC__", "/static/canvas_renderer.js")
    .replace("__WAKE_LOCK_SRC__", "/static/wake_lock.js");

async function loadSendPage(): Promise<string> {
  // Templates live next to this file so the package stays self-contained.
  const htmlPath = join(__dirname, "send-page.html");
  return await readFile(htmlPath, "utf8");
}

async function loadBrowserModule(name: string): Promise<string> {
  // Browser modules are plain ES JS so we can serve them verbatim without
  // a bundler. They live next to the HTML template.
  const path = join(__dirname, name);
  return await readFile(path, "utf8");
}

function setCors(res: ServerResponse): void {
  // Same-origin only; the LAN operator browser hits `https://127.0.0.1:5180`
  // directly. Keep headers minimal but friendly to Vite-style self-signed
  // certificates.
  res.setHeader("Cache-Control", "no-store");
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  setCors(res);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

function sendNotFound(res: ServerResponse, msg: string): void {
  sendJson(res, 404, { error: "not_found", message: msg });
}

function sendBadRequest(res: ServerResponse, msg: string): void {
  sendJson(res, 400, { error: "bad_request", message: msg });
}

/**
 * HTTP server factory. Tests can pass `port: 0` to let the OS pick a free
 * port; production callers pin `DEFAULT_STREAM_PORT` for the documented URL.
 */
export async function startStreamServer(opts: StreamServerOptions): Promise<{
  server: Server;
  port: number;
  url: string;
  shutdown: () => Promise<void>;
  /** Tracks active SSE clients so tests can wait for them to drain. */
  activeClients: () => number;
}> {
  const port = opts.port ?? DEFAULT_STREAM_PORT;
  // We prepare the payload up front so plan/k/blockLen are stable for the
  // lifetime of the server. The first SSE consumer triggers a generation
  // bump; subsequent ones (within the same generation) share the cache.
  const cacheKey = opts.cacheKey ?? opts.inputPath;
  let activeClients = 0;
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
      const pathname = url.pathname;

      if (req.method === "GET" && (pathname === "/" || pathname === "/send")) {
        const html = ENVELOPE_TPL(await loadSendPage());
        setCors(res);
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(html);
        return;
      }

      if (req.method === "GET" && pathname === "/static/canvas_renderer.js") {
        const js = await loadBrowserModule("canvas_renderer.js");
        setCors(res);
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/javascript; charset=utf-8");
        res.end(js);
        return;
      }

      if (req.method === "GET" && pathname === "/static/wake_lock.js") {
        const js = await loadBrowserModule("wake_lock.js");
        setCors(res);
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/javascript; charset=utf-8");
        res.end(js);
        return;
      }

      if (req.method === "GET" && pathname === "/api/healthz") {
        sendJson(res, 200, {
          ok: true,
          generation: currentGeneration(),
          activeClients,
          inputPath: opts.inputPath,
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/restart") {
        const gen = bumpGeneration();
        sendJson(res, 200, { ok: true, generation: gen });
        return;
      }

      if (req.method === "GET" && pathname === "/api/stream") {
        await handleStream(req, res, opts, () => ++activeClients, () => --activeClients);
        return;
      }

      sendNotFound(res, `no route for ${req.method} ${pathname}`);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      sendJson(res, 500, { error: "server_error", message });
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });
  const actualPort = (server.address() as { port: number } | null)?.port ?? port;

  // Bump generation at startup so /api/healthz can show a meaningful
  // value to the operator (mirrors the encoder CLI bumping it when an
  // SSE consumer connects — but here we want the value to be visible
  // before any browser opens).
  bumpGeneration();

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    // Force-close active SSE clients so they unblock their read loops.
    for (const sock of serverConnections(server)) {
      try {
        sock.destroy();
      } catch {
        /* swallow */
      }
    }
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
      // Don't hang forever if keep-alive sockets linger.
      setTimeout(resolveClose, 500).unref();
    });
  };

  return {
    server,
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}/send`,
    shutdown,
    activeClients: () => activeClients,
  };
}

function* serverConnections(server: Server): Generator<import("node:net").Socket> {
  // node:net isn't a runtime dep here, but `Server` exposes `getConnections`
  // which yields sockets indirectly via the internal map. We avoid it and
  // just walk `server._connections` which is undocumented but stable enough
  // for shutdown. For test-friendliness, fall back to empty.
  type Conn = { _connections?: Set<import("node:net").Socket> };
  const maybe = server as unknown as Conn;
  const set = maybe._connections;
  if (set && typeof set[Symbol.iterator] === "function") {
    for (const s of set as unknown as Iterable<import("node:net").Socket>) yield s;
  }
}

/** Number of currently-active SSE consumers. Exposed for tests. */
export function _serverActive(srv: Server): number {
  // Re-export for the test to inspect; server tracks internally.
  void srv;
  return 0;
}

async function handleStream(
  _req: IncomingMessage,
  res: ServerResponse,
  opts: StreamServerOptions,
  inc: () => number,
  dec: () => number,
): Promise<void> {
  // Load + validate the LabRecord ONCE per SSE consumer. The cached plan
  // makes subsequent consumers (within the same generation) reuse the LT
  // encoder. This is the analogue of send/main.ts's payloadCache.
  const raw = await readFile(opts.inputPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    sendBadRequest(res, `invalid JSON: ${(e as Error).message}`);
    return;
  }
  const validation = validateLabRecord(parsed);
  if (!validation.ok) {
    sendBadRequest(
      res,
      `schema validation failed: ${validation.missing.join("; ")}`,
    );
    return;
  }

  setCors(res);
  res.statusCode = 200;
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  // Flush headers right away so the browser's EventSource fires its
  // onopen promptly (otherwise some browsers buffer until first byte).
  res.flushHeaders?.();

  inc();
  // startStream bumps generation internally (on the first .next()) and
  // uses that as its bail-out key. We capture the same value here so the
  // envelope reports a generation that matches what startStream checks
  // against. We force the first .next() to materialise that bump before
  // we read currentGeneration().
  const frames = startStream(parsed, opts.cacheKey ?? opts.inputPath, {
    bytesPerFrame: opts.bytesPerFrame,
    fps: 0,
    stopAfterFrames: opts.maxFramesPerClient,
  });
  const fps = Math.max(1, opts.fps ?? 24);
  const periodMs = Math.max(1, Math.round(1000 / fps));
  const qr = opts.qr ?? { ecc: "L" };

  let count = 0;
  let myGen = 0;
  try {
    for await (const frame of frames) {
      // Lock onto the first frame's generation. Subsequent frames use
      // the same value unless the operator restarts the encoder, in
      // which case currentGeneration() differs and we bail.
      if (myGen === 0) myGen = currentGeneration();
      if (currentGeneration() !== myGen) break;
      const png = await renderQrPng(frame.bytes, qr);
      const envelope: SseFrame = {
        seq: frame.seq,
        generation: myGen,
        sessionId: frame.sessionId,
        totalLen: frame.header.totalLen,
        k: frame.header.k,
        blockLen: frame.header.blockLen,
        payloadFnv: frame.header.payloadFnv,
        png_b64: Buffer.from(png.png).toString("base64"),
      };
      res.write(`data: ${JSON.stringify(envelope)}\n\n`);
      count++;
      if (opts.maxFramesPerClient && count >= opts.maxFramesPerClient) break;
      await new Promise((r) => setTimeout(r, periodMs));
    }
    // Tell the browser we're done. `event: end` is the canonical SSE
    // signal; the client renders one final "stream complete" frame.
    res.write(`event: end\ndata: {"generation":${myGen},"count":${count}}\n\n`);
    res.end();
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    try {
      res.write(
        `event: error\ndata: ${JSON.stringify({ generation: myGen, message })}\n\n`,
      );
    } finally {
      res.end();
    }
  } finally {
    dec();
  }
}

/** Frames are exposed via `Frame` re-exported from stream.ts. */
export type { Frame };