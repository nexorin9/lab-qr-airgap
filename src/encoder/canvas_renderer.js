// Canvas renderer for the encode-side live stream.
//
// Pure browser ES module (no imports, no TypeScript) so the stream_server
// can serve it as a static asset. The renderer:
//   - Opens a Server-Sent Events connection to /api/stream
//   - On each `data: {...png_b64...}` event, paints the decoded PNG onto
//     the <canvas> element
//   - Tracks an in-browser `clientGeneration`; when the server bumps its
//     generation (operator restart), the old client tears down the canvas
//     loop and waits for the next generation's first frame
//   - Exposes `restart()` so the operator can force-bump without leaving
//     the page (mirrors send/main.ts's generation self-bump pattern)

const canvas = () => document.getElementById("qr");
const $ = (id) => document.getElementById(id);
const log = (msg) => {
  const el = $("log");
  if (!el) return;
  const line = `[${new Date().toLocaleTimeString()}] ${msg}\n`;
  el.textContent = (el.textContent || "") + line;
  // Cap log buffer so long-lived sessions don't blow up memory.
  if (el.textContent.length > 4000) el.textContent = el.textContent.slice(-2000);
};

let clientGen = 0;
let framesSeen = 0;
let lastFrameAt = 0;
let eventSource = null;

function paintPng(b64) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const c = canvas();
      if (!c) return reject(new Error("canvas missing"));
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext("2d");
      if (!ctx) return reject(new Error("2d context unavailable"));
      ctx.imageSmoothingEnabled = false;
      ctx.clearRect(0, 0, c.width, c.height);
      ctx.drawImage(img, 0, 0);
      resolve();
    };
    img.onerror = () => reject(new Error("png decode failed"));
    img.src = `data:image/png;base64,${b64}`;
  });
}

function setMeta(frame) {
  if ($("fps")) $("fps").textContent = lastFrameAt > 0 ? Math.round(1000 / Math.max(1, Date.now() - lastFrameAt)) : "-";
  if ($("frames")) $("frames").textContent = String(framesSeen);
  if ($("gen")) $("gen").textContent = String(frame.generation);
  if ($("k")) $("k").textContent = String(frame.k);
  if ($("blocklen")) $("blocklen").textContent = String(frame.blockLen);
  if ($("fnv")) $("fnv").textContent = "0x" + (frame.payloadFnv >>> 0).toString(16).padStart(8, "0");
  if ($("totallen")) $("totallen").textContent = `${frame.totalLen} B`;
}

function teardown() {
  if (eventSource) {
    try { eventSource.close(); } catch (_e) { /* noop */ }
    eventSource = null;
  }
  clientGen = 0;
  framesSeen = 0;
  lastFrameAt = 0;
}

async function fetchGeneration() {
  try {
    const r = await fetch("/api/healthz");
    if (!r.ok) throw new Error("healthz " + r.status);
    return await r.json();
  } catch (e) {
    return { ok: false, generation: 0, error: e.message };
  }
}

async function startStream(opts = {}) {
  teardown();
  const { generation } = await fetchGeneration();
  clientGen = generation || 1;
  log(`connecting, server generation=${clientGen}`);

  eventSource = new EventSource("/api/stream" + (opts.tag ? `?tag=${encodeURIComponent(opts.tag)}` : ""));

  eventSource.onopen = () => log("stream open");
  eventSource.onerror = (ev) => {
    // EventSource auto-reconnects; that's fine for the operator side.
    log(`stream error (will retry): ${ev?.message || "unknown"}`);
  };

  eventSource.addEventListener("end", (ev) => {
    try {
      const data = JSON.parse(ev.data || "{}");
      log(`server signaled end: generation=${data.generation} frames=${data.count}`);
    } catch (_e) {
      log("server signaled end");
    }
  });

  eventSource.addEventListener("error", (ev) => {
    try {
      const data = JSON.parse(ev.data || "{}");
      log(`server error: ${data.message || "unknown"}`);
    } catch (_e) { /* noop */ }
  });

  eventSource.onmessage = async (ev) => {
    let frame;
    try { frame = JSON.parse(ev.data); } catch (_e) { return; }
    if (!frame || typeof frame.seq !== "number") return;
    if (frame.generation !== clientGen) {
      log(`stale frame generation=${frame.generation} != client=${clientGen}, skip`);
      return;
    }
    try {
      await paintPng(frame.png_b64);
      framesSeen++;
      lastFrameAt = Date.now();
      setMeta(frame);
    } catch (e) {
      log(`paint failed: ${e.message}`);
    }
  };
}

async function bumpRemoteGeneration() {
  try {
    const r = await fetch("/api/restart", { method: "POST" });
    if (!r.ok) throw new Error("restart " + r.status);
    const data = await r.json();
    log(`remote generation bumped to ${data.generation}`);
    await startStream();
  } catch (e) {
    log(`restart failed: ${e.message}`);
  }
}

export function mountCanvasRenderer() {
  const restart = $("btn-restart");
  if (restart) {
    restart.disabled = false;
    restart.addEventListener("click", () => bumpRemoteGeneration());
  }
  const wakeBtn = $("btn-wakelock");
  if (wakeBtn) {
    wakeBtn.addEventListener("click", async () => {
      const ok = await acquireWakeLock();
      log(ok ? "wake lock acquired" : "wake lock denied");
    });
  }
  startStream();
}

// Auto-mount when this module is imported from the page.
if (typeof window !== "undefined") {
  window.addEventListener("DOMContentLoaded", () => mountCanvasRenderer());
  // Also attempt immediate mount in case the script tag runs after the
  // page has already finished parsing.
  mountCanvasRenderer();
}