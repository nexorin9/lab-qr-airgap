// Default values for optional configuration knobs.
//
// Required fields (LIS_BASE_URL / LIS_BEARER / SQLITE_PATH) are NOT defaulted
// here — loadEnv() demands them explicitly. Anything listed below may be
// overridden via .env / process.env / CLI flag, but a sensible default is
// always available so a fresh checkout can boot with `npm run dev`.
//
// Keep this file dependency-free so it can be imported by anything
// (Node-only services, the browser scanner never reaches here because
// Vite's root is src/scanner/web).

/** HTTPS port for the Vite SPA dev/preview server. */
export const DEFAULT_WEB_HTTPS_PORT = 5173;

/** Plain HTTP port for the Vite SPA fallback (used when HTTPS handshake fails). */
export const DEFAULT_WEB_HTTP_PORT = 5174;

/** Workstation API server port (POST /api/confirm + audit endpoints). */
export const DEFAULT_API_PORT = 7101;

/** LIS mock substitute port (POST /lis/import + audit views). */
export const DEFAULT_LIS_MOCK_PORT = 7100;

/** LIS_BASE_URL fallback used only by `mock-lis` sub-command on the
 *  workstation's loopback; the workstation API server itself requires an
 *  explicit LIS_BASE_URL via .env. */
export const DEFAULT_LIS_BASE_URL_LOOPBACK = "http://127.0.0.1:7100";

/** LIS bearer token placeholder; demo deployments override via .env. */
export const DEFAULT_LIS_BEARER_PLACEHOLDER = "change-me";

/** Default log level (silent | info | debug). */
export const DEFAULT_LOG_LEVEL = "info";

/** SQLite database path default — relative to process.cwd(). */
export const DEFAULT_SQLITE_PATH = "./data/airgap.sqlite";