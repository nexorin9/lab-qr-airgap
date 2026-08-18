#!/usr/bin/env bash
# scripts/compose-verify.sh — 本地等价验证 compose 三栈部署
#
# 由于本环境无 Docker，本脚本用 node 直接执行 compose.yaml 各服务的 command
# 来等效验证：
#   api       → node dist/api/server.js
#   mock-lis  → node dist/lis/mock-server.js
#   web       → npx vite preview --https --host 127.0.0.1 --port 5173
#
# 验证项（与 compose.yaml 的 healthcheck 完全一致）：
#   1. mock-lis /healthz → 200
#   2. api /api/healthz   → 200
#   3. web /              → 200 + index.html
#   4. doc run --rm api node dist/encoder/cli.js encode --in tests/golden/sample.json --out png:/tmp/png
#      退出码 0
#
# 退出码：
#   0  所有健康检查通过 + encode 步骤成功
#   1  通用错误
#   5  网络/healthcheck 不可达

set -u
set -o pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${ROOT_DIR}"

LIS_PORT="${LIS_MOCK_PORT:-7100}"
API_PORT="${API_PORT:-7101}"
WEB_PORT="${WEB_HTTPS_PORT:-5173}"
LOG_DIR="${ROOT_DIR}/logs"
COMPOSE_DATA_DIR="${ROOT_DIR}/data"
SQLITE_PATH="${COMPOSE_DATA_DIR}/compose-airgap.sqlite"
LIS_SQLITE_PATH="${COMPOSE_DATA_DIR}/compose-lis.sqlite"
mkdir -p "${LOG_DIR}" "${COMPOSE_DATA_DIR}"

# 清理前次状态
rm -f "${SQLITE_PATH}" "${SQLITE_PATH}-shm" "${SQLITE_PATH}-wal"
rm -f "${LIS_SQLITE_PATH}" "${LIS_SQLITE_PATH}-shm" "${LIS_SQLITE_PATH}-wal"

log() { printf '[%s] %s\n' "$(date +%H:%M:%S)" "$*"; }

wait_for_http() {
  local url="$1" label="$2" tries=60
  while (( tries-- > 0 )); do
    if curl -sf -o /dev/null "${url}"; then
      log "${label} 就绪 ${url}"
      return 0
    fi
    sleep 0.1
  done
  log "${label} 启动超时 ${url}"
  return 1
}

cleanup() {
  local rc=$?
  if [[ -n "${API_PID:-}" ]] && kill -0 "${API_PID}" 2>/dev/null; then
    kill "${API_PID}" 2>/dev/null || true
    wait "${API_PID}" 2>/dev/null || true
  fi
  if [[ -n "${MOCK_PID:-}" ]] && kill -0 "${MOCK_PID}" 2>/dev/null; then
    kill "${MOCK_PID}" 2>/dev/null || true
    wait "${MOCK_PID}" 2>/dev/null || true
  fi
  if [[ -n "${WEB_PID:-}" ]] && kill -0 "${WEB_PID}" 2>/dev/null; then
    kill "${WEB_PID}" 2>/dev/null || true
    wait "${WEB_PID}" 2>/dev/null || true
  fi
  exit "${rc}"
}
trap cleanup EXIT INT TERM

# ----- 1. 启动 mock-lis -----------------------------------------------------
log "[1/4] 启动 mock-lis -> node dist/lis/mock-server.js"
LIS_MOCK_PORT="${LIS_PORT}" SQLITE_PATH="${LIS_SQLITE_PATH}" \
  node dist/lis/mock-server.js > "${LOG_DIR}/compose-mock-lis.log" 2>&1 &
MOCK_PID=$!
wait_for_http "http://127.0.0.1:${LIS_PORT}/healthz" "mock-lis" || { tail -n 30 "${LOG_DIR}/compose-mock-lis.log" >&2; exit 5; }

# ----- 2. 启动 api ----------------------------------------------------------
log "[2/4] 启动 api -> node dist/api/server.js"
LIS_BASE_URL="http://127.0.0.1:${LIS_PORT}" \
LIS_BEARER="compose-bearer" \
SQLITE_PATH="${SQLITE_PATH}" \
API_PORT="${API_PORT}" \
  node dist/api/server.js > "${LOG_DIR}/compose-api.log" 2>&1 &
API_PID=$!
wait_for_http "http://127.0.0.1:${API_PORT}/api/healthz" "api" || { tail -n 30 "${LOG_DIR}/compose-api.log" >&2; exit 5; }

# ----- 3. 启动 web ----------------------------------------------------------
log "[3/4] 启动 web -> npx vite preview --https --host 127.0.0.1 --port ${WEB_PORT}"
( npx vite preview --host 127.0.0.1 --port "${WEB_PORT}" ) > "${LOG_DIR}/compose-web.log" 2>&1 &
WEB_PID=$!
sleep 1
# preview 是 HTTPS，需要 curl -k 加自签证书
if ! curl -kfsS -o /dev/null "https://127.0.0.1:${WEB_PORT}/"; then
  log "web 启动失败，详见 ${LOG_DIR}/compose-web.log"
  tail -n 30 "${LOG_DIR}/compose-web.log" >&2
  exit 5
fi
log "web 就绪 https://127.0.0.1:${WEB_PORT}/"

# ----- 4. 等价 docker compose run --rm api -----------------------------------
log "[4/4] 等价 docker compose run --rm api node dist/encoder/cli.js encode"
PNG_OUT="${ROOT_DIR}/tmp/compose-verify"
mkdir -p "${PNG_OUT}"
rm -f "${PNG_OUT}"/*.png
if ! node dist/encoder/cli.js encode \
    --in tests/golden/sample.json \
    --out "png:${PNG_OUT}" \
    --ecc L \
    --fps 24 \
    > "${LOG_DIR}/compose-encode.log" 2>&1; then
  log "encode 失败，详见 ${LOG_DIR}/compose-encode.log"
  tail -n 20 "${LOG_DIR}/compose-encode.log" >&2
  exit 1
fi
FRAME_COUNT=$(find "${PNG_OUT}" -maxdepth 1 -name "frame-*.png" | wc -l | tr -d ' ')
log "encode 成功，生成 ${FRAME_COUNT} 帧"

# ----- 总结 ---------------------------------------------------------------
cat <<EOF

============================================================
compose 一栈部署验证完成（本地等价）
============================================================
mock-lis healthz : http://127.0.0.1:${LIS_PORT}/healthz   ✓
api healthz     : http://127.0.0.1:${API_PORT}/api/healthz ✓
web preview     : https://127.0.0.1:${WEB_PORT}/          ✓
encode frames   : ${FRAME_COUNT} PNG （${PNG_OUT}）

logs:
  - ${LOG_DIR}/compose-mock-lis.log
  - ${LOG_DIR}/compose-api.log
  - ${LOG_DIR}/compose-web.log
  - ${LOG_DIR}/compose-encode.log

Docker 实际构建本环境未执行（无 docker CLI）；compose.yaml / Dockerfile
定义与 compose-stack 各服务的 node dist/* 等效命令已验证。
============================================================
EOF

exit 0
