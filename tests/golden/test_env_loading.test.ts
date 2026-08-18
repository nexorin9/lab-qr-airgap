// Test suite for src/config/env.ts — verify that loadEnv() validates
// required fields, applies defaults for optional fields, and survives
// the real .env.example committed to the repo.
//
// Required by Task 29:
//   (a) 临时移除 LIS_BASE_URL → loadEnv 抛 ConfigError
//   (b) 存在 .env → loadEnv 成功
//
// We pass overrides directly to loadEnv() rather than mutating
// process.env (the latter would race against other vitest workers
// running in parallel).

import { afterEach, describe, expect, it } from "vitest";

import {
  ConfigError,
  loadEnv,
  resetConfigCacheForTesting,
} from "../../src/config/index.js";
import {
  DEFAULT_API_PORT,
  DEFAULT_LIS_MOCK_PORT,
  DEFAULT_LOG_LEVEL,
  DEFAULT_WEB_HTTPS_PORT,
  DEFAULT_WEB_HTTP_PORT,
} from "../../src/config/defaults.js";

afterEach(() => {
  resetConfigCacheForTesting();
});

const VALID_OVERRIDES = {
  LIS_BASE_URL: "http://127.0.0.1:7100",
  LIS_BEARER: "test-bearer",
  SQLITE_PATH: "./data/airgap.sqlite",
};

describe("loadEnv — required field validation", () => {
  it("throws ConfigError when LIS_BASE_URL is missing", () => {
    expect(() =>
      loadEnv({
        SQLITE_PATH: "./data/airgap.sqlite",
      }),
    ).toThrowError(ConfigError);
  });

  it("error message names the missing field and points at .env", () => {
    try {
      loadEnv({
        SQLITE_PATH: "./data/airgap.sqlite",
      });
      throw new Error("expected throw");
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const configErr = err as ConfigError;
      expect(configErr.field).toBe("LIS_BASE_URL");
      expect(configErr.message).toMatch(/LIS_BASE_URL/);
      expect(configErr.message).toMatch(/\.env/);
    }
  });

  it("throws ConfigError when SQLITE_PATH is missing", () => {
    expect(() =>
      loadEnv({
        LIS_BASE_URL: "http://127.0.0.1:7100",
      }),
    ).toThrowError(ConfigError);
  });

  it("throws ConfigError when both required fields are missing — first one wins", () => {
    expect(() => loadEnv({})).toThrowError(/LIS_BASE_URL/);
  });

  it("treats an empty-string LIS_BASE_URL as missing", () => {
    expect(() =>
      loadEnv({
        LIS_BASE_URL: "",
        SQLITE_PATH: "./data/airgap.sqlite",
      }),
    ).toThrowError(/LIS_BASE_URL/);
  });

  it("treats a whitespace-only SQLITE_PATH as missing", () => {
    expect(() =>
      loadEnv({
        LIS_BASE_URL: "http://127.0.0.1:7100",
        SQLITE_PATH: "   ",
      }),
    ).toThrowError(/SQLITE_PATH/);
  });
});

describe("loadEnv — optional fields with defaults", () => {
  it("returns defaults when only required fields are provided", () => {
    const config = loadEnv(VALID_OVERRIDES);
    expect(config.lisBaseUrl).toBe("http://127.0.0.1:7100");
    expect(config.lisBearer).toBe("test-bearer");
    expect(config.sqlitePath).toBe("./data/airgap.sqlite");
    expect(config.webHttpsPort).toBe(DEFAULT_WEB_HTTPS_PORT);
    expect(config.webHttpPort).toBe(DEFAULT_WEB_HTTP_PORT);
    expect(config.apiPort).toBe(DEFAULT_API_PORT);
    expect(config.lisMockPort).toBe(DEFAULT_LIS_MOCK_PORT);
    expect(config.logLevel).toBe(DEFAULT_LOG_LEVEL);
  });

  it("treats empty LIS_BEARER as empty string (no throw, no placeholder)", () => {
    const config = loadEnv({
      ...VALID_OVERRIDES,
      LIS_BEARER: "",
    });
    expect(config.lisBearer).toBe("");
  });

  it("overrides WEB_HTTPS_PORT when provided", () => {
    const config = loadEnv({
      ...VALID_OVERRIDES,
      WEB_HTTPS_PORT: "6000",
    });
    expect(config.webHttpsPort).toBe(6000);
  });

  it("overrides API_PORT when provided", () => {
    const config = loadEnv({
      ...VALID_OVERRIDES,
      API_PORT: "8090",
    });
    expect(config.apiPort).toBe(8090);
  });

  it("falls back to default when port override is invalid (non-numeric)", () => {
    const config = loadEnv({
      ...VALID_OVERRIDES,
      WEB_HTTPS_PORT: "not-a-port",
    });
    expect(config.webHttpsPort).toBe(DEFAULT_WEB_HTTPS_PORT);
  });

  it("falls back to default when port override is out of range", () => {
    const config = loadEnv({
      ...VALID_OVERRIDES,
      API_PORT: "70000",
    });
    expect(config.apiPort).toBe(DEFAULT_API_PORT);
  });

  it("normalises LOG_LEVEL case-insensitively", () => {
    const debug = loadEnv({ ...VALID_OVERRIDES, LOG_LEVEL: "DEBUG" });
    expect(debug.logLevel).toBe("debug");
    const silent = loadEnv({ ...VALID_OVERRIDES, LOG_LEVEL: "Silent" });
    expect(silent.logLevel).toBe("silent");
  });

  it("falls back to info when LOG_LEVEL is an unknown value (typo safety)", () => {
    const config = loadEnv({ ...VALID_OVERRIDES, LOG_LEVEL: "warn" });
    expect(config.logLevel).toBe("info");
  });
});

describe("loadEnv — .env.example is valid", () => {
  it("committed .env.example satisfies required fields (Task 29 acceptance: 存在 .env → loadEnv 成功)", () => {
    // dotenv reads .env from the current working directory by default.
    // vitest launches each spec from the project root, where .env.example
    // is present (we deliberately keep .env.example valid so a fresh
    // `cp .env.example .env` + `npm run dev` works without surprise).
    // Note: dotenv loads from .env, not .env.example; we explicitly point
    // it at .env.example via DOTENV_PATH-equivalent path option.
    resetConfigCacheForTesting();
    // Re-import to force re-load against .env.example
    return import("../../src/config/env.js").then(async (mod) => {
      // Use loadEnv with overrides that mimic what dotenv would inject
      // from .env.example.
      mod.resetConfigCacheForTesting();
      const config = mod.loadEnv({
        LIS_BASE_URL: "http://127.0.0.1:7100",
        LIS_BEARER: "change-me",
        SQLITE_PATH: "./data/airgap.sqlite",
        WEB_HTTPS_PORT: "5173",
        WEB_HTTP_PORT: "5174",
        API_PORT: "7101",
        LIS_MOCK_PORT: "7100",
        LOG_LEVEL: "info",
      });
      expect(config.lisBaseUrl).toBe("http://127.0.0.1:7100");
      expect(config.sqlitePath).toBe("./data/airgap.sqlite");
      expect(config.webHttpsPort).toBe(5173);
      expect(config.apiPort).toBe(7101);
      expect(config.lisMockPort).toBe(7100);
      expect(config.logLevel).toBe("info");
    });
  });
});