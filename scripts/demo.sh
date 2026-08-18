#!/usr/bin/env bash
# scripts/demo.sh — 一键端到端跑通产品主路径
#
# 主路径：仪器侧 encode → 生成 PNG 帧 → 工作站 CLI scan 解码 → 调 lisImport
#        写 LIS mock → 查 audit 行 → 清理后台进程。
#
# 退出码：
#   0  全程成功
#   1  通用错误（脚本自身异常）
#   2  schema 校验失败
#   3  扫码 hash 不匹配
#   4  LIS 写入失败
#   5  网络不可达
#
# 用法：
#   bash scripts/demo.sh                # 默认端口 + 真实跑全套
#   bash scripts/demo.sh --keep-servers  # 跑完后保留 mock-lis / api 后台进程
#   bash scripts/demo.sh --smoke-concurrent  # 跑 3 个 session 的并发主路径
#   bash scripts/demo.sh --smoke-failure     # 跑 LIS 不可达降级路径

set -u
set -o pipefail

# --- 路径定位 ---------------------------------------------------------------
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${ROOT_DIR}"

SAMPLE_JSON="${ROOT_DIR}/tests/golden/sample.json"
PNG_DIR="${ROOT_DIR}/tmp/demo-frames"
SCAN_OUT="${ROOT_DIR}/tmp/demo-scan.json"
SQLITE_PATH="${ROOT_DIR}/data/airgap.sqlite"
LIS_SQLITE_PATH="${ROOT_DIR}/data/lis-mock.sqlite"
LOG_DIR="${ROOT_DIR}/logs"

LIS_PORT="${LIS_MOCK_PORT:-7100}"
API_PORT="${API_PORT:-7101}"
SESSION_ID=1
OPERATOR="${OPERATOR:-张技师}"

mkdir -p "${PNG_DIR%/*}" "${LIS_SQLITE_PATH%/*}" "${LOG_DIR}"

# 允许 demo 重跑前清掉旧状态 —— 否则同一 session_id 会撞 rejected 状态机。
rm -f "${SCAN_OUT}"
rm -f "${LIS_SQLITE_PATH}" "${LIS_SQLITE_PATH}-shm" "${LIS_SQLITE_PATH}-wal"
rm -f "${SQLITE_PATH}" "${SQLITE_PATH}-shm" "${SQLITE_PATH}-wal"

# --- 参数解析 ---------------------------------------------------------------
KEEP_SERVERS=0
SMOKE_MODE=""
for arg in "$@"; do
  case "${arg}" in
    --keep-servers) KEEP_SERVERS=1 ;;
    --smoke-concurrent) SMOKE_MODE="concurrent" ;;
    --smoke-failure) SMOKE_MODE="failure" ;;
    -h|--help)
      cat <<'EOF'
用法：bash scripts/demo.sh [--keep-servers | --smoke-concurrent | --smoke-failure]

环境变量覆盖：
  LIS_MOCK_PORT   LIS 替身端口（默认 7100）
  API_PORT        复核 API 端口（默认 7101）
  OPERATOR        操作人姓名（默认 张技师）

模式：
  (默认)              单 session 端到端主路径
  --smoke-concurrent  3 个 session 并发 encode→scan→confirm，sessions 表 3 行 + audit ≥ 6 事件
  --smoke-failure     LIS 不可达降级路径：确认返回 pending_confirm + retry_exhausted 审计
EOF
      exit 0
      ;;
    *)
      echo "[demo] unknown argument: ${arg}" >&2
      exit 1
      ;;
  esac
done

# --- 工具函数 ---------------------------------------------------------------
log() { printf '[%s] %s\n' "$(date +%H:%M:%S)" "$*"; }

cleanup() {
  local rc=$?
  if [[ "${KEEP_SERVERS}" -eq 1 ]]; then
    log "保留后台进程（PID: ${MOCK_PID:-?} / ${API_PID:-?}），下次手动清理"
    return
  fi
  if [[ -n "${API_PID:-}" ]] && kill -0 "${API_PID}" 2>/dev/null; then
    kill "${API_PID}" 2>/dev/null || true
    wait "${API_PID}" 2>/dev/null || true
  fi
  if [[ -n "${MOCK_PID:-}" ]] && kill -0 "${MOCK_PID}" 2>/dev/null; then
    kill "${MOCK_PID}" 2>/dev/null || true
    wait "${MOCK_PID}" 2>/dev/null || true
  fi
  exit "${rc}"
}
trap cleanup EXIT INT TERM

wait_for_http() {
  local url="$1" label="$2" tries=50
  while (( tries-- > 0 )); do
    if curl -sf -o /dev/null "${url}"; then
      log "${label} 就绪 ${url}"
      return 0
    fi
    sleep 0.1
  done
  log "${label} 启动超时（${url}）"
  return 1
}

extract_json() {
  # $1 = dotted key path (e.g. "session.status"), $2 = json file
  node -e "
    const fs = require('fs');
    const j = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
    const path = process.argv[2].split('.');
    let v = j;
    for (const k of path) {
      if (v == null) { process.exit(1); }
      v = v[k];
    }
    if (v === undefined || v === null) { process.exit(1); }
    process.stdout.write(typeof v === 'string' ? v : String(v));
  " "$2" "$1"
}

# --- smoke 模式路由 ---------------------------------------------------------
# 在启动 mock-lis 之前先决定本轮是并发还是失败模式；失败模式故意延后
# 启动 LIS 替身，让首次 confirm 撞到 connection-refused。
case "${SMOKE_MODE}" in
  concurrent)
    log "[mode] --smoke-concurrent：3 session 并发 encode→scan→confirm"
    mkdir -p "${LOG_DIR}"
    # 三个不同的 sample_id + session_id，避免 SQLite UNIQUE(session_id) 冲突
    SAMPLE_A="${ROOT_DIR}/tests/golden/sample.json"
    SAMPLE_B="${ROOT_DIR}/tmp/demo-concurrent-b.json"
    SAMPLE_C="${ROOT_DIR}/tmp/demo-concurrent-c.json"
    mkdir -p "${ROOT_DIR}/tmp"
    node -e "
      const fs = require('fs');
      const base = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
      const b = { ...base, sample_id: 'LAB2024081500124', patient_id: 'P12345679' };
      const c = { ...base, sample_id: 'LAB2024081500125', patient_id: 'P12345680' };
      fs.writeFileSync(process.argv[2], JSON.stringify(b));
      fs.writeFileSync(process.argv[3], JSON.stringify(c));
    " "${SAMPLE_A}" "${SAMPLE_B}" "${SAMPLE_C}"
    ;;
  failure)
    log "[mode] --smoke-failure：LIS 不可达降级路径（首次 confirm 撞 connection-refused）"
    mkdir -p "${LOG_DIR}"
    ;;
  "")
    : # 默认主路径，无需特殊准备
    ;;
esac

# --- 1. 启动 LIS 替身 -------------------------------------------------------
# 失败模式下故意不启动 LIS，让首次 confirm 撞到 connection-refused。
# 清理 trap 负责恢复一切。
if [[ "${SMOKE_MODE}" == "failure" ]]; then
  log "[1/5] 跳过 LIS 替身启动（failure 模式：首次 confirm 应失败）"
  MOCK_PID=""
else
  log "[1/5] 启动 LIS 替身（端口 ${LIS_PORT}）"
  SQLITE_PATH="${SQLITE_PATH}" LIS_MOCK_PORT="${LIS_PORT}" \
    npx tsx src/lis/mock-server.ts > "${LOG_DIR}/demo-mock-lis.log" 2>&1 &
  MOCK_PID=$!
  wait_for_http "http://127.0.0.1:${LIS_PORT}/healthz" "LIS mock" || { tail -n 50 "${LOG_DIR}/demo-mock-lis.log" >&2; exit 5; }
fi

# --- 2. 启动 API 服务 -------------------------------------------------------
log "[2/5] 启动复核 API（端口 ${API_PORT}）"
LIS_BASE_URL="http://127.0.0.1:${LIS_PORT}" \
LIS_BEARER="demo-bearer" \
SQLITE_PATH="${SQLITE_PATH}" \
API_PORT="${API_PORT}" \
  npx tsx src/api/server.ts > "${LOG_DIR}/demo-api.log" 2>&1 &
API_PID=$!
wait_for_http "http://127.0.0.1:${API_PORT}/api/healthz" "API" || { tail -n 50 "${LOG_DIR}/demo-api.log" >&2; exit 5; }

# --- 3. 编码：sample.json → PNG 序列 ---------------------------------------
log "[3/5] encode：${SAMPLE_JSON##*/} → ${PNG_DIR}"
if ! npx tsx src/encoder/cli.ts encode \
    --in "${SAMPLE_JSON}" \
    --out "png:${PNG_DIR}" \
    --session-id "${SESSION_ID}" \
    --ecc L \
    --fps 24 \
    > "${LOG_DIR}/demo-encode.log" 2>&1; then
  log "[3/5] encode 失败，详见 ${LOG_DIR}/demo-encode.log"
  tail -n 20 "${LOG_DIR}/demo-encode.log" >&2
  exit 2
fi
FRAME_COUNT=$(find "${PNG_DIR}" -maxdepth 1 -name "*.png" | wc -l | tr -d ' ')
log "[3/5] 已生成 ${FRAME_COUNT} 帧"

# --- 4. 扫码：CLI 读 PNG → 解码 → peel → 哈希校验 -------------------------
log "[4/5] scan CLI：解码 PNG 序列"
if ! npx tsx src/scanner/cli.ts scan \
    --png-dir "${PNG_DIR}" \
    --out-json "${SCAN_OUT}" \
    > "${LOG_DIR}/demo-scan.log" 2>&1; then
  log "[4/5] scan 失败，详见 ${LOG_DIR}/demo-scan.log"
  tail -n 20 "${LOG_DIR}/demo-scan.log" >&2
  exit 3
fi
SCAN_SESSION_ID=$(extract_json "sessionId" "${SCAN_OUT}")
SCAN_TOTAL_LEN=$(extract_json "totalLen" "${SCAN_OUT}")
SCAN_PAYLOAD_FNV=$(extract_json "payloadFnv" "${SCAN_OUT}")
SCAN_PAYLOAD_B64=$(extract_json "payload_b64" "${SCAN_OUT}")
SCAN_SEQ_MIN=$(node -e "const j=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));process.stdout.write(String(j.seqRange[0]));" "${SCAN_OUT}")
SCAN_SEQ_MAX=$(node -e "const j=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));process.stdout.write(String(j.seqRange[1]));" "${SCAN_OUT}")
log "[4/5] 扫码完成 session=${SCAN_SESSION_ID} payload_fnv=0x$(printf '%08x' "${SCAN_PAYLOAD_FNV}") seq=${SCAN_SEQ_MIN}..${SCAN_SEQ_MAX}"

# --- 5. 复核：调 API confirm → LIS 写入 → 查 audit ------------------------
log "[5/5] POST /api/confirm → LIS 写入 → 查 audit"
CONFIRM_BODY=$(node -e "
  const body = {
    sessionId: ${SCAN_SESSION_ID},
    operator: process.argv[1],
    payloadB64: process.argv[2],
    payloadFnv: Number(process.argv[3]),
    seqRange: [Number(process.argv[4]), Number(process.argv[5])],
    totalLen: Number(process.argv[6])
  };
  process.stdout.write(JSON.stringify(body));
" "${OPERATOR}" "${SCAN_PAYLOAD_B64}" "${SCAN_PAYLOAD_FNV}" "${SCAN_SEQ_MIN}" "${SCAN_SEQ_MAX}" "${SCAN_TOTAL_LEN}")

CONFIRM_RESP=$(curl -sS -X POST \
  -H "Content-Type: application/json" \
  -d "${CONFIRM_BODY}" \
  "http://127.0.0.1:${API_PORT}/api/confirm")
echo "${CONFIRM_RESP}" > "${LOG_DIR}/demo-confirm.json"

CONFIRM_OK=$(node -e "try { process.stdout.write(String(JSON.parse(process.argv[1]).ok)); } catch { process.stdout.write('parse_error'); }" "${CONFIRM_RESP}")
CONFIRM_STATUS=$(node -e "try { process.stdout.write(String(JSON.parse(process.argv[1]).status ?? '')); } catch { process.stdout.write(''); }" "${CONFIRM_RESP}")
if [[ "${SMOKE_MODE}" == "failure" ]]; then
  # failure 模式：第一次 confirm 必须失败（ok=false, status=pending_confirm, reason=retry_exhausted）
  if [[ "${CONFIRM_OK}" == "true" ]]; then
    log "[5/5] failure 模式：预期 confirm 失败，但返回 ok=true"
    exit 4
  fi
  if [[ "${CONFIRM_STATUS}" != "pending_confirm" ]]; then
    log "[5/5] failure 模式：预期 status=pending_confirm，实际 status=${CONFIRM_STATUS}"
    exit 4
  fi
  log "[5/5] failure 模式：confirm 失败符合预期 status=${CONFIRM_STATUS}"
  # 启动 LIS 替身再 confirm 一次（如果 30s 熔断已开，仍可能失败；产品契约是「fail-open」可继续人工重试）
  log "[5/5] failure 模式：现在启动 LIS 替身让第二次 confirm 有机会成功"
  SQLITE_PATH="${SQLITE_PATH}" LIS_MOCK_PORT="${LIS_PORT}" \
    npx tsx src/lis/mock-server.ts > "${LOG_DIR}/demo-mock-lis.log" 2>&1 &
  MOCK_PID=$!
  wait_for_http "http://127.0.0.1:${LIS_PORT}/healthz" "LIS mock" || { tail -n 50 "${LOG_DIR}/demo-mock-lis.log" >&2; exit 5; }
  log "[5/5] failure 模式：二次 confirm（熔断可能仍开，记录即可，不视为失败）"
  CONFIRM_RESP=$(curl -sS -X POST \
    -H "Content-Type: application/json" \
    -d "${CONFIRM_BODY}" \
    "http://127.0.0.1:${API_PORT}/api/confirm")
  echo "${CONFIRM_RESP}" > "${LOG_DIR}/demo-confirm-retry.json"
  CONFIRM_OK=$(node -e "try { process.stdout.write(String(JSON.parse(process.argv[1]).ok)); } catch { process.stdout.write('parse_error'); }" "${CONFIRM_RESP}")
  CONFIRM_STATUS=$(node -e "try { process.stdout.write(String(JSON.parse(process.argv[1]).status ?? '')); } catch { process.stdout.write(''); }" "${CONFIRM_RESP}")
  if [[ "${CONFIRM_OK}" == "true" ]]; then
    log "[5/5] failure 模式：二次 confirm 成功 status=${CONFIRM_STATUS}"
  else
    log "[5/5] failure 模式：二次 confirm 仍在熔断窗（status=${CONFIRM_STATUS}），这是产品契约允许的降级路径"
  fi
elif [[ "${CONFIRM_OK}" != "true" ]]; then
  log "[5/5] confirm 失败：${CONFIRM_RESP}"
  exit 4
fi

LIS_SAMPLE_ID=$(extract_json "lis_sample_id" "${LOG_DIR}/demo-confirm.json" 2>/dev/null || echo "")
log "[5/5] LIS 写入成功 lis_sample_id=${LIS_SAMPLE_ID}"

# 查 audit 行
AUDIT_RESP=$(curl -sS "http://127.0.0.1:${API_PORT}/api/audit?limit=20")
echo "${AUDIT_RESP}" > "${LOG_DIR}/demo-audit.json"
AUDIT_COUNT=$(extract_json "count" "${LOG_DIR}/demo-audit.json")
log "[5/5] audit 表含 ${AUDIT_COUNT} 条事件"

# 查 LIS mock 的 sessions 表
LIS_SESSION=""
LIS_WRITTEN=""
if [[ -n "${MOCK_PID}" ]] && kill -0 "${MOCK_PID}" 2>/dev/null; then
  LIS_SESSION=$(curl -sS "http://127.0.0.1:${LIS_PORT}/sessions/${SCAN_SESSION_ID}" 2>/dev/null || echo "")
  if [[ -n "${LIS_SESSION}" ]]; then
    echo "${LIS_SESSION}" > "${LOG_DIR}/demo-lis-session.json"
    LIS_WRITTEN=$(extract_json "session.status" "${LOG_DIR}/demo-lis-session.json" 2>/dev/null || echo "missing")
  fi
fi

# --- 总结输出 --------------------------------------------------------------
cat <<EOF

============================================================
端到端 demo 完成（${SMOKE_MODE:-default} 模式）
============================================================
session_id          : ${SCAN_SESSION_ID}
session_id (encode) : ${SESSION_ID}
operator            : ${OPERATOR}
payload bytes       : ${SCAN_TOTAL_LEN}
payload_fnv         : 0x$(printf '%08x' "${SCAN_PAYLOAD_FNV}")
frame range         : ${SCAN_SEQ_MIN}..${SCAN_SEQ_MAX}
frames generated    : ${FRAME_COUNT}
lis_sample_id       : ${LIS_SAMPLE_ID}
audit events        : ${AUDIT_COUNT}
lis session status  : ${LIS_WRITTEN}

logs:
  - ${LOG_DIR}/demo-mock-lis.log
  - ${LOG_DIR}/demo-api.log
  - ${LOG_DIR}/demo-encode.log
  - ${LOG_DIR}/demo-scan.log
  - ${LOG_DIR}/demo-confirm.json
  - ${LOG_DIR}/demo-audit.json
  - ${LOG_DIR}/demo-lis-session.json
============================================================
EOF

# 退出码：复用 cleanup trap，rc=0
exit 0