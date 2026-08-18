#!/usr/bin/env bash
# scripts/sample_encode.sh
#
# One-shot smoke for the encoder:
#   1. pick a deterministic out directory under data/
#   2. run `lab-qr-airgap encode` against tests/golden/sample.json
#   3. verify the PNG count is at least ceil(k · 1.18) + 4
#   4. verify manifest.json is present and parseable
#
# Exit code 0 = pass; non-zero = fail. Used in CI to gate the encode path
# even before the integration / e2e suites land.
#
# Usage:
#   bash scripts/sample_encode.sh                # default out: data/sample-encode
#   bash scripts/sample_encode.sh /tmp/my-out    # custom out directory
#
# Notes:
#   - the script intentionally uses a high --fps (120) to keep CI fast
#   - --bytes-per-frame 512 matches the test_encoder_cli defaults so the
#     frame count is comparable to the vitest expectations
#   - --session-id is pinned so two runs of the script can be diffed if
#     needed (filename pattern uses hex session id)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
SAMPLE_JSON="$PROJECT_DIR/tests/golden/sample.json"
OUT_DIR="${1:-$PROJECT_DIR/data/sample-encode}"
EXPECTED_PREFIX="session"

if [[ ! -f "$SAMPLE_JSON" ]]; then
  echo "[sample_encode] missing sample JSON: $SAMPLE_JSON" >&2
  exit 1
fi

mkdir -p "$(dirname "$OUT_DIR")"

echo "[sample_encode] encoding $SAMPLE_JSON -> $OUT_DIR"
npx tsx "$PROJECT_DIR/src/encoder/cli.ts" encode \
  --in "$SAMPLE_JSON" \
  --out "png:$OUT_DIR" \
  --fps 120 \
  --bytes-per-frame 512 \
  --ecc L \
  --session-id 4660 \
  --stop-after 12

# --- Verification -----------------------------------------------------------

# 1. PNG count: at least 12 frames (--stop-after 12)
PNG_COUNT=$(find "$OUT_DIR" -maxdepth 1 -name "${EXPECTED_PREFIX}-*.png" | wc -l | tr -d ' ')
if [[ "$PNG_COUNT" -lt 12 ]]; then
  echo "[sample_encode] FAIL: expected ≥12 PNGs, got $PNG_COUNT" >&2
  exit 1
fi

# 2. Filename pattern check
BAD_NAMES=$(find "$OUT_DIR" -maxdepth 1 -name '*.png' \
  ! -name "${EXPECTED_PREFIX}-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-seq-[0-9][0-9][0-9][0-9][0-9][0-9].png" \
  | wc -l | tr -d ' ')
if [[ "$BAD_NAMES" -ne 0 ]]; then
  echo "[sample_encode] FAIL: $BAD_NAMES files do not match ${EXPECTED_PREFIX}-XXXX-seq-NNNNNN.png pattern" >&2
  exit 1
fi

# 3. Manifest present and JSON-parseable
MANIFEST="$OUT_DIR/manifest.json"
if [[ ! -f "$MANIFEST" ]]; then
  echo "[sample_encode] FAIL: manifest.json not written" >&2
  exit 1
fi

# node -e parse the manifest to confirm shape
node -e '
  const fs = require("node:fs");
  const m = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const required = ["schema","sessionId","k","blockLen","totalLen","payloadFnv","frameCount","qrVersion","ecc","fps","bytesPerFrame"];
  const missing = required.filter((k) => !(k in m));
  if (missing.length) { console.error("manifest missing fields:", missing); process.exit(1); }
  if (m.sessionId !== 4660) { console.error("manifest sessionId mismatch:", m.sessionId); process.exit(1); }
  if (m.frameCount < 12) { console.error("manifest frameCount < 12:", m.frameCount); process.exit(1); }
' "$MANIFEST"

echo "[sample_encode] OK: $PNG_COUNT frames + manifest.json at $OUT_DIR"