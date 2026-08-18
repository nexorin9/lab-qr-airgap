// Re-export the public surface of src/config. Sub-commands import from
// here so the config module can be swapped or scoped without touching
// every consumer.

export type { AppConfig } from "./env.js";

export {
  ConfigError,
  getConfig,
  loadEnv,
  resetConfigCacheForTesting,
} from "./env.js";

export {
  DEFAULT_API_PORT,
  DEFAULT_LIS_BASE_URL_LOOPBACK,
  DEFAULT_LIS_BEARER_PLACEHOLDER,
  DEFAULT_LIS_MOCK_PORT,
  DEFAULT_LOG_LEVEL,
  DEFAULT_SQLITE_PATH,
  DEFAULT_WEB_HTTPS_PORT,
  DEFAULT_WEB_HTTP_PORT,
} from "./defaults.js";