# Lab QR Air-Gap One-Way Transfer System

> An isolated-network analyzer turns structured lab records into a QR stream → the workstation scans + reviews → commits to LIS. No network cable is plugged in, only a one-way optical channel, fully traceable.

## Applicable Scenarios / Target Roles

| Role | When to Use | What You Get |
|------|-------------|--------------|
| Lab technician (instrument side) | When the isolated-network analyzer cannot connect to LIS directly and must send results back to the workstation | A screen QR stream or PNG sequence, auto-cycling at 24 fps; runs on a local bypass without touching the intranet |
| Lab reviewer (workstation side) | When aiming a camera at the screen to scan codes and verify desensitized info and the hash value | The pending-review UI shows the first 4 and last 2 digits of the sample ID, the number of test items, and the payload hash; click "Confirm" to write to LIS in one step |
| Information security gateway engineer (deployment spec) | When deploying on an isolated workstation that does not join the LIS network, planning interface specs and audit trails | A three-service stack deployment (api / web / mock-lis), SQLite-backed logging, and a state machine covering draft / pending_confirm / lis_written / rejected |

> **Table discipline**: This table only lists the role colloquialism + business moment + verifiable output. HL7/ASTM/REST paths, status enums, webhook parameters, etc. are all placed under "Commands / API / Configuration".

## Key Capabilities

- Instruments outside the network gateway can also send structured lab records to the workstation through a fully one-way optical channel, without depending on network reachability
- Camera scanning + on-screen QR stream naturally resists interference: even 30% frame loss can fully reconstruct the payload
- Hash check failure rejects the entire batch and preserves evidence from the original frame range, making it easy for manual review to determine whether it is environmental interference or data tampering
- The reviewer only advances the LIS write after manual confirmation; the state machine covers four states: draft / pending_confirm / lis_written / rejected
- LIS write failures automatically retry with exponential backoff up to 3 times + circuit-breaker protection; the log fields include operator, reason, and frame range

## Quick Start

```bash
# 1. Install dependencies (Node 20+)
cd lab-qr-airgap
npm install

# 2. Copy config
cp .env.example .env
# Edit .env: replace LIS_BEARER, confirm SQLITE_PATH / LIS_BASE_URL

# 3. Start the LIS stand-in (port 7100, simulating the real LIS receiver)
npm run mock-lis &

# 4. Start the API service (port 7101, for review confirm / reject / audit)
npm run api &

# 5. Start the scan Web UI (self-signed HTTPS, port 5173)
npm run dev:https

# 6. Another terminal: instrument side generates the QR stream (PNG sequence to tmp/test directory)
npm run encode -- --in tests/golden/sample.json --out png:tmp/test

# 7. Verify: scan CLI decodes PNG sequence + invokes LIS write + queries audit
node bin/lab-qr-airgap scan --png-dir tmp/test
node bin/lab-qr-airgap --version
```

## Commands / API / Configuration

> **Unified CLI entry** `bin/lab-qr-airgap` registers four subcommands via `commander` (see `src/cli/index.ts`); the following command forms are all available in Phase 4. The error code convention is: 0 = success / 1 = generic / 2 = schema validation failure / 3 = hash mismatch / 4 = LIS write failure / 5 = network unreachable.
>
> The unified path for writing one record to LIS is `POST /lis/import`, initiated from a single point by the API service (port 7101); the SPA does not connect directly to LIS.

### CLI Subcommands

| Subcommand | Key Parameters | Behavior |
|------------|----------------|----------|
| `lab-qr-airgap encode` | `--in <json> --out <stream:web\|png:dir> [--fps N] [--bytes-per-frame N] [--ecc L\|M\|Q\|H]` | Instrument-side encoding: validate → canonicalize → LTEncoder → packFrame → render QR stream or PNG sequence; schema validation failure exits with code 2 |
| `lab-qr-airgap scan` | `--png-dir <dir> [--out-json <file>]` | Workstation CLI offline scan: iterate PNG → jsqr → parseFrame → LTDecoder.feed → fnv1a check; hash mismatch exits with code 3 |
| `lab-qr-airgap api` | — | Start the API service (port 7101): review confirm / reject / audit queries |
| `lab-qr-airgap mock-lis` | — | Start the LIS stand-in (port 7100): write + session details + audit + stats; this sub-process should be removed in production deployment |

### API Service REST Paths (port 7101 started by `api` subcommand)

| Method | Path | Purpose | Key Request Body Fields | Key Response Fields |
|--------|------|---------|--------------------------|----------------------|
| GET | `/api/healthz` | Health check | — | `{ ok, uptime }` |
| POST | `/api/confirm` | Reviewer manual confirm + invoke LIS write | `{ sessionId, operator }` | `{ ok, status, lis_sample_id?, attempts?, reason? }` |
| POST | `/api/reject` | Reviewer reject + write status `rejected` | `{ sessionId, reason, operator }` | `{ ok, status, rejected_at }` |
| GET | `/api/audit` | Audit filter (status / operator / time) | query: `status, operator, since, limit` | `{ count, items[] }` |
| GET | `/api/sessions/:id` | Single session detail + audit trail | — | `{ session, frames, audit }` |

### LIS Stand-In REST Paths (port 7100 started by `mock-lis` subcommand)

| Method | Path | Purpose | Key Request Body Fields | Key Response Fields |
|--------|------|---------|--------------------------|----------------------|
| GET | `/healthz` | Health check | — | `{ ok, uptime }` |
| POST | `/lis/import` | Write one lab record | `{ session_id, seq_range, payload_fnv, payload_b64, operator, received_at }` | `{ ok, lis_sample_id }` |
| GET | `/sessions/:id` | Single session detail + frame list | — | `{ session, frames[] }` |
| GET | `/audit` | Audit filter query | query: `status, operator, since, limit` | `{ count, items[] }` |
| GET | `/stats` | State machine 4-state counts | — | `{ total, by_status: {draft, pending_confirm, lis_written, rejected} }` |

### .env Field Reference

| Field | Required | Default | Description |
|-------|----------|---------|-------------|
| `LIS_BASE_URL` | Yes | — | Real LIS endpoint address (stand-in default `http://127.0.0.1:7100`) |
| `LIS_BEARER` | Yes | — | Bearer Token for writing to LIS (kept in station-side .env, not in SPA) |
| `SQLITE_PATH` | Yes | — | Workstation SQLite logging file path (`./data/airgap.sqlite`) |
| `WEB_HTTPS_PORT` | No | 5173 | Scan Web UI HTTPS port |
| `WEB_HTTP_PORT` | No | 5174 | Scan Web UI HTTP fallback port |
| `API_PORT` | No | 7101 | Review API service port |
| `LIS_MOCK_PORT` | No | 7100 | LIS stand-in listening port |
| `LOG_LEVEL` | No | info | Log level (debug / info / warn / error) |

### Troubleshooting

> The full troubleshooting flow, command examples and log keyword cheat sheet are in [`docs/troubleshooting.md`](docs/troubleshooting.md`). Here is a quick overview of three common cases:

| Symptom | Most Common Root Cause | One-Line Mitigation |
|---------|------------------------|---------------------|
| QR screen jumps out / scanner can't get the full payload / hash mismatch | Display refresh rate doesn't match `--fps`, screen scaling / reflection | `lab-qr-airgap encode --in sample.json --out stream:web --fps 18` + full screen + brightness ≥ 80% |
| Camera shake / slow decoding / progress bar stalls / P95 > 50ms red warning | Insufficient camera hardware frame rate, too many workers, background occupancy | Adjust Settings panel `captureWidth=1280, captureFps=30, workerCount=min(cores-2, 4)` + device mount |
| LIS unreachable / confirm write to LIS fails / audit shows `retry_exhausted` | LIS under maintenance, Bearer expired, network down, circuit-breaker open | `curl -sS $LIS_BASE_URL/healthz` to check connectivity + wait for circuit-breaker half-open before clicking confirm; filter the audit table by `reason` for batch retry |

For further localization, run commands in the order of "Troubleshooting Steps" in `docs/troubleshooting.md`; when reporting issues, attach environment info, reproduction commands, the last 50 lines of `logs/task*.log`, and the audit export from `sqlite3 data/airgap.sqlite`.

## Typical Scenarios

### Scenario 1: Isolated Blood Gas Analyzer Result Transfer

- **Role**: ICU bedside blood gas analyzer technician (the analyzer is in an isolated network segment and cannot connect to LIS directly)
- **Trigger moment**: Blood gas test completed and the result needs to be sent back to the workstation immediately
- **Operation**: The technician runs `lab-qr-airgap encode --in result.json --out stream:web` → the QR stream appears on the screen; the workstation camera scans the code
- **Expected output**: Scan + peel + hash pass → the reviewer clicks "Confirm" → LIS receives the import → SQLite log contains operator + frame range

### Scenario 2: Rapid PCR Report Transfer

- **Role**: PCR lab technician in the lab
- **Trigger moment**: The PCR instrument outputs a report and the clinician is waiting for results
- **Operation**: The instrument side runs `encode` to produce a PNG sequence → the workstation scans or drags in the PNGs → the reviewer confirms within seconds
- **Expected output**: The lab can deliver results to the workstation within 30 seconds without connecting to the LIS intranet; 30% frame loss is absorbed by Robust-soliton

### Scenario 3: LIS Unreachable Fallback

- **Role**: Lab reviewer
- **Trigger moment**: Hospital LIS server is under maintenance / network jitter, all write requests return 5xx
- **Operation**: The reviewer clicks "Confirm" normally after scanning; the API server automatically retries with exponential backoff up to 3 times. If still failing, it parks the status at `pending_confirm` and marks `lis_unreachable`
- **Expected output**: After LIS recovers, the operator clicks "Confirm" again to successfully backfill the write; the audit table fully records `retry_exhausted` events for inspection review

> The PNG drag-and-drop fallback path when camera permissions are unavailable is implemented in `src/scanner/web/decode-png.ts`; the scanning, decoding, peeling, and hashing behavior is fully consistent with the camera path.

## Output Examples

### Workstation Scanner Side: Scan Complete + Hash Check Passed

![Scan result page](docs/screenshots/result.png)

> The above screenshot is generated by `npx playwright test tests/e2e/screenshot.spec.ts` running in headless Chromium:
> instrument-side `lab-qr-airgap encode --in tests/golden/sample.json` produces 6 PNG frames → automatically enters the fallback panel
> (camera unavailable) → drag the PNG sequence into the import area → decode + LT peel + FNV-1a check pass → display the desensitized
> review info, waiting for the human reviewer to click "Pending Review".

### Desensitized Review Panel

```
┌─────────────────────────────────────────────┐
│  Scan Complete · Hash Check Passed            │
├─────────────────────────────────────────────┤
│  Sample ID: LAB2***23                          │
│  Test Time: 2026-08-18 14:30                   │
│  Test Items: 3                                 │
│  Frame Range: seq 0–5 (6 frames)               │
│  Payload Hash: 0x5c0ed442                      │
├─────────────────────────────────────────────┤
│  Operator: [Tech Zhang          ]              │
│  [ Confirm Write LIS ]    [ Reject ]           │
└─────────────────────────────────────────────┘
```

### Desensitized LabRecord Fragment (canonical bytes input side)

```json
{
  "sample_id": "LAB2024081500123",
  "patient_id": "P12345678",
  "test_time": "2026-08-18T14:30:00Z",
  "device_sn": "BC-6800-A07",
  "items": [
    { "code": "WBC", "value": 6.8, "unit": "10^9/L", "ref_low": 4.0, "ref_high": 10.0, "flag": "normal" },
    { "code": "HGB", "value": 142, "unit": "g/L", "ref_low": 120, "ref_high": 160, "flag": "normal" },
    { "code": "PLT", "value": 230, "unit": "10^9/L", "ref_low": 100, "ref_high": 300, "flag": "normal" }
  ]
}
```

> After `src/core/json_compact.ts:canonicalize()` fixes key order, removes trailing zeros from numbers, and applies NFC normalization, it produces 386 bytes of UTF-8, anchored by `fnv1a` to `0x5c0ed442`. After peel completion on the scanner side, `fnv1a(assembled) === header.payloadFnv` means pass; any tampered byte causes the entire batch to be rejected.

### Sample SQLite Audit Table Row

```sql
SELECT session_id, event, operator, reason, occurred_at
FROM audit WHERE session_id = 1;

-- 1 | confirm_success | Tech Zhang | NULL         | 2026-08-18 14:31:02.103
-- 1 | frame_received  | NULL       | NULL         | 2026-08-18 14:30:47.501
-- 1 | peel_complete   | NULL       | NULL         | 2026-08-18 14:30:48.220
-- 1 | write_lis       | NULL       | NULL         | 2026-08-18 14:31:01.877
```

### Terminal Demo Output Fragment

```
$ bash scripts/demo.sh
[1/5] Start mock-lis (LIS stand-in port 7100)                    ✓
[2/5] Start api (review API port 7101)                          ✓
[3/5] encode: tests/golden/sample.json → tmp/demo-frames         ✓ 6 frames
[4/5] scan CLI: decode PNG → peel → hash check pass             ✓ session_id=1 payload_fnv=0x5c0ed442
[5/5] POST /api/confirm → LIS write → query audit               ✓ lis_sample_id=LIS-1-msyx8n2o audit=2

session_id          : 1
operator            : Tech Zhang
payload bytes       : 386
payload_fnv         : 0x5c0ed442
frame range         : 0..5
frames generated    : 6
lis_sample_id       : LIS-1-msyx8n2o
audit events        : 2
lis session status  : lis_written
```

The full `bash scripts/demo.sh` is the minimal one-shot end-to-end reproducible verification; the script and the Playwright screenshot spec share the same source (one runs the CLI main path, the other runs the SPA visual evidence), each independently.

## Architecture and Data Flow

The product's main path runs through **one-way optical channel + LT codec + manual review + audit trail** in four segments: the instrument-side `encode` slices the JSON into LT frames and renders them as a QR stream; the workstation `scan` decodes via camera/PNG + peel + FNV-1a check; after manual confirmation by the reviewer, the API server advances the SQLite 4-state machine and invokes the LIS write. No network cable is plugged in throughout, statuses are verifiable, and logs are traceable.

The complete mermaid end-to-end flow chart + ASCII reading version + port topology + field contract are in [`docs/architecture.md`](docs/architecture.md`); here is the core fragment:

```mermaid
flowchart LR
    subgraph Instrument[Isolated-Network Instrument Side]
        I_CLI[CLI encode] --> I_CANON[canonicalize + FNV-1a]
        I_CANON --> I_LT[LTEncoder + Robust-soliton]
        I_LT --> I_QR[QR render 24fps + generation++]
    end
    subgraph Channel[One-Way Optical Channel]
        QR([QR stream / PNG sequence])
    end
    subgraph Workstation[Workstation Scanner Side]
        W_CAM[Camera / PNG drag-in] --> W_DEC[decoder Latin-1 byte fidelity]
        W_DEC --> W_LT[LTDecoder peel] --> W_FNV[fnv1a check]
        W_FNV -- pass --> W_REDACT[redact] --> W_UI[Review panel]
        W_FNV -- fail --> W_REJECT[Reject entire batch]
    end
    subgraph ApiServer[API Port 7101]
        W_UI -- confirm --> A_CONFIRM[/api/confirm/]
        W_UI -- reject --> A_REJECT[/api/reject/]
        A_CONFIRM --> A_STATE[SQLite 4-state machine]
    end
    subgraph LisClient[LIS Client]
        A_STATE --> L_RETRY[Exponential backoff 5s timeout] --> L_FAULT[Error classification] --> R_IMPORT[/lis/import/]
    end

    I_QR --> QR --> W_CAM
```

**Key engineering discipline**: (a) The encoder and decoder sides use byte-identical `canonicalize` so that FNV-1a can be compared; (b) 30% frame loss is absorbed by Robust-soliton; after peel completion, **only trust fnv1a, not peel**; (c) LIS write is the sole responsibility of the API server; the SPA does not hold the Bearer credential; (d) Any state advance must first check the validity of the SQLite 4-state (`pending_confirm → lis_written` is allowed, `rejected` is terminal with no outgoing edge).

## Safety and Compliance Boundaries

- This tool **does not** generate diagnostic or therapeutic advice, and **does not** write directly to EMR; LIS writes only proceed after manual confirmation
- Camera permission requests are issued in an HTTPS context (self-signed certificate + basic-ssl), avoiding plaintext cross-device access
- The review panel desensitizes sample ID / patient ID (sample_id first 4 last 2; patient_id only last 4); the full payload hash is shown for verification
- SQLite log fields include operator + reject reason (reason) + frame range (sessionId / seq range), facilitating audit

## Project Structure

```
lab-qr-airgap/
├── README.md
├── README_EN.md              (Generated by Phase 5)
├── package.json
├── tsconfig.json
├── vite.config.ts
├── vitest.config.ts
├── playwright.config.ts
├── .env.example
├── compose.yaml              (Phase 4 follow-up task to complete the stack deployment)
├── Dockerfile                (Phase 4 follow-up task to complete)
├── LICENSE
├── qrcode.jpg
├── docs/
│   ├── architecture.md       (mermaid end-to-end flow, Task 14)
│   ├── troubleshooting.md    (typical troubleshooting manual, Task 31)
│   └── screenshots/
│       └── result.png        (scan result page screenshot, Task 12)
├── scripts/
│   ├── demo.sh               (end-to-end one-shot verification, Task 12)
│   └── sample_encode.sh      (Phase 4 follow-up task to complete)
├── src/
│   ├── core/
│   │   ├── fountain.ts       (LT codec, Task 2)
│   │   ├── protocol.ts       (frame encapsulation + FNV-1a, Task 2)
│   │   ├── schema.ts         (LabRecord type, Task 4)
│   │   ├── validate.ts       (schema validation, Task 4)
│   │   ├── json_compact.ts   (canonical serialization, Task 17)
│   │   ├── redact.ts         (desensitization rules, Task 27)
│   │   ├── payload_strategy.ts (adaptive chunking, Task 16)
│   │   └── ref/              (vend github_ref, Task 2)
│   ├── encoder/
│   │   ├── cli.ts            (CLI encode, Task 5)
│   │   ├── qr-canvas.ts      (QR rendering, Task 5)
│   │   ├── qr-png.ts         (PNG sequence output, Task 5 / Task 20)
│   │   ├── stream.ts         (QR stream main loop, Task 5)
│   │   ├── stream_server.ts  (CLI side HTTP exposure, Task 19)
│   │   ├── canvas_renderer.ts (browser Canvas rendering, Task 19)
│   │   ├── wake_lock.ts      (prevent screen lock, Task 19)
│   │   ├── generation.ts     (generation counter, Task 19)
│   │   ├── payload_cache.ts  (restart stream reuse, Task 19)
│   │   └── manifest.ts       (PNG sequence manifest, Task 20)
│   ├── scanner/
│   │   ├── cli.ts            (CLI scan, Task 7 / Task 15)
│   │   ├── web/
│   │   │   ├── index.html
│   │   │   ├── main.tsx
│   │   │   ├── scan.ts       (captureGen anti-zombie, Task 6)
│   │   │   ├── worker.ts     (zxing WASM, Task 6)
│   │   │   ├── decoder.ts
│   │   │   ├── decode-png.ts (drag-in fallback, Task 11)
│   │   │   ├── api.ts        (/api/confirm invocation, Task 10)
│   │   │   └── ui/
│   │   │       ├── progress.tsx
│   │   │       ├── result.tsx
│   │   │       ├── confirm.tsx
│   │   │       ├── metrics.tsx
│   │   │       ├── capture_settings.tsx
│   │   │       ├── retransmit.tsx
│   │   │       ├── session_list.tsx
│   │   │       ├── session_detail.tsx
│   │   │       └── degraded.tsx
│   ├── lis/
│   │   ├── client.ts         (LIS HTTP client, Task 8 / Task 23)
│   │   ├── circuit_breaker.ts (circuit-breaker, Task 23)
│   │   ├── audit_classifier.ts (error classification, Task 23)
│   │   ├── mock-server.ts    (stand-in, Task 8 / Task 24)
│   │   ├── query.ts          (audit query, Task 24 / Task 26)
│   │   └── types.ts
│   ├── store/
│   │   ├── sqlite.ts         (better-sqlite3 wrapper, Task 9)
│   │   ├── state.ts          (state machine, Task 9 / Task 22)
│   │   ├── schema.sql        (base schema, Task 9)
│   │   ├── schema_v0.2.sql   (index + field extensions, Task 25 / Task 26)
│   │   └── migrate.ts        (migration CLI, Task 25)
│   ├── api/
│   │   └── server.ts         (review API, Task 10)
│   ├── cli/
│   │   ├── index.ts          (unified entry, Task 15)
│   │   └── errors.ts         (error code convention, Task 15)
│   └── config/
│       ├── env.ts            (.env loading, Task 29)
│       └── defaults.ts       (defaults, Task 29)
├── tests/
│   ├── golden/               (Vitest unit suite)
│   └── e2e/
│       ├── screenshot.spec.ts (Playwright screenshot, Task 12)
│       ├── screenshots/
│       │   └── result.png    (screenshot dropped by spec)
│       ├── smoke_main_path.spec.ts (Task 30)
│       ├── smoke_concurrent.spec.ts
│       └── smoke_failure_path.spec.ts
└── bin/
    └── lab-qr-airgap         (CLI entry, Task 15)
```

## License

MIT

---

## Follow Us

Scan the QR code to follow our official account for updates and community access:

![Follow Us](qrcode.jpg)