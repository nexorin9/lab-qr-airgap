// Vitest configuration — golden tests live under tests/golden and exercise
// the LT/frame primitives as fast, deterministic units. They run in the
// Node environment (no jsdom needed; no DOM peers). E2E/browser tests
// are configured separately under tests/e2e (playwright).

import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Restrict default test discovery to tests/golden; smoke e2e specs
    // (smoke_main_path / smoke_concurrent / smoke_failure_path) live under
    // tests/e2e/ alongside the playwright screenshot spec. The screenshot
    // spec is the only file playwright owns — vitest picks up the rest.
    include: [
      "tests/golden/**/*.test.ts",
      "tests/golden/**/*.test.tsx",
      "tests/golden/**/*.spec.ts",
      "tests/e2e/smoke_main_path.spec.ts",
      "tests/e2e/smoke_concurrent.spec.ts",
      "tests/e2e/smoke_failure_path.spec.ts",
    ],
    exclude: ["node_modules", "dist", "tests/e2e/screenshot.spec.ts", "tests/e2e/.results/**"],
    environment: "node",
    testTimeout: 60_000, // 30%-drop robustness sweeps run ~100 trials each
    hookTimeout: 60_000,
    reporters: ["default"],
    // Module alias: from tests/golden/*.ts the imports `../../src/core/...`
    // already work via NodeNext relative paths; no aliases needed.
    pool: "forks",
    poolOptions: {
      forks: {
        // Single fork is sufficient — these tests are CPU-bound on small
        // inputs, and parallelism hides ordering bugs that would surface
        // under real serial decoder usage.
        singleFork: false,
        isolate: true,
      },
    },
  },
  resolve: {
    extensions: [".ts", ".tsx", ".js"],
  },
  // esbuild needs to know about JSX before parsing *.tsx inside vitest
  // (without this, .tsx files fail to transform in test files). Mirrors
  // the tsconfig.json setting so React 18 + react/jsx-dev-runtime are used.
  esbuild: {
    jsx: "automatic",
  },
  // Force React / react-dom through Vite's transform so the CJS/ESM
  // boundary doesn't load two copies of React (which would leave the
  // hooks dispatcher unset when renderToString runs in the test).
  server: {
    deps: {
      inline: ["react", "react-dom", "react-dom/server"],
    },
  },
});
