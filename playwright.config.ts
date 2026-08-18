// Playwright config for the lab-qr-airgap e2e suite.
//
// Why a dedicated config (and not @playwright/test's auto-discovery):
//   - The screenshot spec needs a known dev-server URL + port (5173 over HTTPS).
//   - Other e2e specs (smoke_main_path, smoke_concurrent) live under
//     tests/e2e/ and don't need a UI server at all — they shell out via the
//     same scripts/demo.sh plumbing.
//   - We pin a chromium project only (no firefox/webkit) because the SPA
//     doesn't have cross-browser rendering requirements — this saves
//     ~600 MB of browser binaries we don't need.

import { defineConfig, devices } from "@playwright/test";
import { existsSync } from "node:fs";
import { execSync } from "node:child_process";

// Detect an existing Chromium binary so we don't pay the ~120 MB download
// every time the Playwright version mismatches the cache. We probe several
// known locations: the playwright cache root (full chromium AND headless
// shell), an explicit env override, and the system Chrome. The first hit wins.
function detectChromium(): string | undefined {
  const candidates: string[] = [];
  if (process.env.PLAYWRIGHT_CHROMIUM) candidates.push(process.env.PLAYWRIGHT_CHROMIUM);
  try {
    const cacheRoot = execSync("node -e \"console.log(require('os').homedir())\"", { encoding: "utf8" }).trim();
    // Prefer the headless_shell — Playwright is happy to launch it under
    // the same executablePath seam when we set headless: true.
    candidates.push(`${cacheRoot}/Library/Caches/ms-playwright/chromium_headless_shell-1228/chrome-headless-shell-mac-arm64/chrome-headless-shell`);
    candidates.push(`${cacheRoot}/Library/Caches/ms-playwright/chromium-1228/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`);
    candidates.push(`${cacheRoot}/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell`);
    candidates.push(`${cacheRoot}/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`);
  } catch {
    /* ignore */
  }
  for (const c of candidates) {
    if (c && existsSync(c)) {
      console.log(`[playwright] using chromium: ${c}`);
      return c;
    }
  }
  console.warn("[playwright] no cached chromium detected; falling back to default (may download)");
  return undefined;
}

export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: /screenshot\.spec\.ts/,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: 1,
  reporter: [["list"], ["html", { open: "never", outputFolder: "../../logs/playwright-html" }]],
  outputDir: "./tests/e2e/.results",
  use: {
    baseURL: "https://127.0.0.1:5173",
    trace: "off",
    screenshot: "off",
    video: "off",
    ignoreHTTPSErrors: true,
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        channel: undefined,
        executablePath: detectChromium(),
        headless: true,
        // The SPA needs `secure context` for camera APIs to exist; we don't
        // intend to use the camera in the screenshot test, but Vite serves
        // the page over HTTPS and Playwright should match that.
        launchOptions: {
          args: [
            "--use-fake-ui-for-media-stream",
            "--use-fake-device-for-media-stream",
            "--no-sandbox",
          ],
        },
      },
    },
  ],
});