// tests/e2e/screenshot.spec.ts — 端到端 UI 截图：扫码完成 + 哈希校验通过页
//
// 任务（Task 12）：
//   1. 起 mock-lis（端口 7100）+ api（端口 7101） + vite dev:https（5173）
//   2. encode 一份 sample.json → 6 帧 PNG → tmp/screenshots-frames/
//   3. 用 playwright 打开 SPA → 自动进入降级面板（headless 无摄像头）
//   4. 上传 PNG 序列到 dropzone → 等 hash 校验 + result 页
//   5. 截 result.png → 复制到 docs/screenshots/result.png
//
// 本 spec 是 README「输出样例」节的视觉证据，不替代 demo.sh 的全链路
// 端到端断言（脚本与 spec 各自跑，互相不嵌套）。

import { test, expect, type ChildProcess } from "@playwright/test";
import { spawn, execSync } from "node:child_process";
import { mkdir, readdir, copyFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const ROOT = resolve(__dirname, "..", "..");
const SAMPLE_JSON = resolve(ROOT, "tests/golden/sample.json");
const FRAMES_DIR = resolve(ROOT, "tmp/screenshots-frames");
const SCREENSHOT_PATH = resolve(__dirname, "screenshots", "result.png");
const DOC_SCREENSHOT = resolve(ROOT, "docs/screenshots/result.png");
const LOG_DIR = resolve(ROOT, "logs");

const LIS_PORT = 7100;
const API_PORT = 7101;
const WEB_PORT = 5173;

// --- helpers --------------------------------------------------------------

function npx(args: string[], env: NodeJS.ProcessEnv = {}): ChildProcess {
  return spawn("npx", ["tsx", ...args], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function probeHttp(url: string, allowSelfSigned: boolean): Promise<{ ok: boolean; status: number }> {
  return new Promise((resolvePromise) => {
    const u = new URL(url);
    const lib = u.protocol === "https:" ? httpsRequest : httpRequest;
    const req = lib(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === "https:" ? 443 : 80),
        path: u.pathname + u.search,
        method: "GET",
        rejectUnauthorized: !allowSelfSigned,
      },
      (res) => {
        res.resume();
        resolvePromise({ ok: (res.statusCode ?? 0) < 500, status: res.statusCode ?? 0 });
      },
    );
    req.setTimeout(2_000, () => {
      req.destroy();
      resolvePromise({ ok: false, status: 0 });
    });
    req.on("error", () => resolvePromise({ ok: false, status: 0 }));
    req.end();
  });
}

async function waitForHttp(
  url: string,
  options: { timeoutMs?: number; intervalMs?: number; allowSelfSigned?: boolean } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const intervalMs = options.intervalMs ?? 200;
  const allowSelfSigned = options.allowSelfSigned ?? url.startsWith("https://");
  const deadline = Date.now() + timeoutMs;
  let lastStatus = 0;
  while (Date.now() < deadline) {
    const probe = await probeHttp(url, allowSelfSigned);
    lastStatus = probe.status;
    if (probe.ok) return;
    await sleep(intervalMs);
  }
  throw new Error(`waitForHttp(${url}) timed out (last status=${lastStatus})`);
}

async function stopChild(proc: ChildProcess | null): Promise<void> {
  if (!proc || proc.exitCode !== null) return;
  if (proc.pid !== undefined) {
    try {
      process.kill(proc.pid, "SIGTERM");
    } catch {
      /* ignore */
    }
  }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      if (proc.pid !== undefined) {
        try {
          process.kill(proc.pid, "SIGKILL");
        } catch {
          /* ignore */
        }
      }
      resolve();
    }, 2_000);
    proc.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

// --- fixtures -------------------------------------------------------------

const children: ChildProcess[] = [];

test.afterAll(async () => {
  // LIFO order — kill web/api/mock
  while (children.length > 0) {
    const child = children.pop()!;
    await stopChild(child);
  }
});

test.beforeAll(async () => {
  await mkdir(LOG_DIR, { recursive: true });
  await mkdir(FRAMES_DIR, { recursive: true });
  await rm(FRAMES_DIR, { recursive: true, force: true });
  await mkdir(FRAMES_DIR, { recursive: true });

  // 1. mock-lis
  const mock = npx(
    ["src/lis/mock-server.ts"],
    { LIS_MOCK_PORT: String(LIS_PORT), SQLITE_PATH: resolve(ROOT, "data/lis-mock.sqlite") },
  );
  mock.stdout?.on("data", (b) =>
    process.stdout.write(`[mock] ${b.toString().replace(/\n+$/, "\n")}`),
  );
  mock.stderr?.on("data", (b) =>
    process.stderr.write(`[mock] ${b.toString().replace(/\n+$/, "\n")}`),
  );
  children.push(mock);
  await waitForHttp(`http://127.0.0.1:${LIS_PORT}/healthz`);

  // 2. api
  const api = npx(
    ["src/api/server.ts"],
    {
      LIS_BASE_URL: `http://127.0.0.1:${LIS_PORT}`,
      LIS_BEARER: "screenshot-bearer",
      SQLITE_PATH: resolve(ROOT, "data/airgap.sqlite"),
      API_PORT: String(API_PORT),
    },
  );
  api.stdout?.on("data", (b) =>
    process.stdout.write(`[api] ${b.toString().replace(/\n+$/, "\n")}`),
  );
  api.stderr?.on("data", (b) =>
    process.stderr.write(`[api] ${b.toString().replace(/\n+$/, "\n")}`),
  );
  children.push(api);
  await waitForHttp(`http://127.0.0.1:${API_PORT}/api/healthz`);

  // 3. vite dev:https
  const web = spawn("npx", ["vite", "--config", "vite.config.ts", "--port", String(WEB_PORT)], {
    cwd: ROOT,
    env: { ...process.env, NODE_ENV: "development" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  web.stdout?.on("data", (b) =>
    process.stdout.write(`[web] ${b.toString().replace(/\n+$/, "\n")}`),
  );
  web.stderr?.on("data", (b) =>
    process.stderr.write(`[web] ${b.toString().replace(/\n+$/, "\n")}`),
  );
  children.push(web);
  await waitForHttp(`https://127.0.0.1:${WEB_PORT}/`, { timeoutMs: 25_000, allowSelfSigned: true });

  // 4. encode → PNG frames
  execSync(
    `npx tsx src/encoder/cli.ts encode --in "${SAMPLE_JSON}" --out "png:${FRAMES_DIR}" --session-id 1 --ecc L --fps 24`,
    { cwd: ROOT, stdio: "inherit" },
  );

  const frames = (await readdir(FRAMES_DIR)).filter((f) => f.endsWith(".png"));
  if (frames.length === 0) {
    throw new Error(`encoder produced no PNG frames in ${FRAMES_DIR}`);
  }
  console.log(`[screenshot] encoded ${frames.length} PNG frames`);
});

// --- test -----------------------------------------------------------------

test("扫码完成 + 哈希校验通过 → result 页截图", async ({ page }) => {
  // Override navigator.mediaDevices.getUserMedia so it always rejects with
  // NotFoundError. This forces the SPA's useEffect to never short-circuit
  // out of "no camera" detection, and the click on 开始扫码 will trigger
  // scan.ts's onFailure callback which routes us into the DegradedPanel
  // (the only path that exposes the PNG sequence dropzone).
  //
  // Why this seam matters: with chromium's --use-fake-device-for-media-
  // stream the fake camera is silently "available", the scan.ts start()
  // call would succeed, the camera loop would spin forever looking for a
  // QR that isn't there, and the PNG dropzone would never mount.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: () =>
          Promise.reject(new DOMException("Requested device not found", "NotFoundError")),
      },
    });
  });

  await page.goto("/");

  // Click "开始扫码" — getUserMedia will reject, scan.ts reports the
  // camera failure, the SPA mounts the DegradedPanel with the dropzone.
  await page.getByTestId("btn-start").click();

  const dropzone = page.getByTestId("png-input");
  await expect(dropzone).toBeAttached({ timeout: 10_000 });

  const frames = (await readdir(FRAMES_DIR))
    .filter((f) => f.endsWith(".png"))
    .sort();
  expect(frames.length).toBeGreaterThan(0);

  // Build an in-memory payload array for setInputFiles (multi-file upload).
  const filePayload = frames.map((name) => join(FRAMES_DIR, name));
  await dropzone.setInputFiles(filePayload);

  // Wait for hash-verified result panel. The component shows
  // data-testid="result-ok" once FNV-1a matches.
  const result = page.getByTestId("result-ok");
  await expect(result).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("btn-review")).toBeVisible();

  // Give the browser a beat to settle layout + fonts before capture.
  await sleep(500);

  // 1. Screenshot into tests/e2e/screenshots/result.png
  await mkdir(resolve(__dirname, "screenshots"), { recursive: true });
  await page.screenshot({ path: SCREENSHOT_PATH, fullPage: true });

  // 2. Mirror into docs/screenshots/result.png (what the README references).
  await mkdir(resolve(ROOT, "docs/screenshots"), { recursive: true });
  await copyFile(SCREENSHOT_PATH, DOC_SCREENSHOT);

  expect(existsSync(SCREENSHOT_PATH)).toBe(true);
  expect(existsSync(DOC_SCREENSHOT)).toBe(true);

  console.log(`[screenshot] saved → ${SCREENSHOT_PATH}`);
  console.log(`[screenshot] mirrored → ${DOC_SCREENSHOT}`);
});