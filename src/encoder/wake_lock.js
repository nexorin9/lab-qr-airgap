// Wake Lock helper for the encode-side browser page.
//
// Plain browser ES module — no imports, no TypeScript. Mirrors the
// optional behavior in send/main.ts: try navigator.wakeLock.request('screen'),
// swallow failures (some browsers / insecure contexts deny it).

let activeLock = null;

export async function acquireWakeLock() {
  try {
    if (!("wakeLock" in navigator)) return false;
    if (activeLock && !activeLock.released) {
      try { await activeLock.release(); } catch (_e) { /* noop */ }
      activeLock = null;
    }
    activeLock = await navigator.wakeLock.request("screen");
    activeLock.addEventListener("release", () => {
      activeLock = null;
    });
    return true;
  } catch (_e) {
    return false;
  }
}

export async function releaseWakeLock() {
  if (!activeLock) return;
  try { await activeLock.release(); } catch (_e) { /* noop */ }
  activeLock = null;
}

// Re-acquire when the tab becomes visible again (the browser drops the
// wake lock automatically on tab hide).
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      void acquireWakeLock();
    }
  });
}