# 检验扫码单向回传系统

> 隔离网段仪器把结构化检验记录变成 QR 流 → 工作站扫码 + 复核 → 落地 LIS，全程不插网线、单向光信道、可追溯。

## 适用场景 / 目标岗位

| 岗位 | 什么时候用 | 得到什么 |
|------|------------|----------|
| 检验科技术员（仪器侧） | 隔离网段仪器不能直连 LIS，要把检验结果回传给工作站 | 屏幕 QR 流或 PNG 序列，按 24 fps 自动循环；本地旁路、不碰内网 |
| 检验科复核员（工作站侧） | 摄像头对准屏幕扫码、核对脱敏信息和哈希值 | 待复核界面显示前 4 后 2 的样本号、检验项目数、payload 哈希；点「确认」一键写 LIS |
| 信息科网闸工程师（部署规范） | 部署在不接入 LIS 内网的隔离工作站，规划接口规范与审计留痕 | 三服务一栈部署（api / web / mock-lis），SQLite 落库留痕，状态机覆盖草稿/待复核/已写 LIS/退回 |

> **表格纪律**：本表只写岗位口语 + 业务时刻 + 可核对产出；HL7/ASTM/REST 路径、状态枚举、webhook 参数等一律放到「命令 / API / 配置说明」。

## 能力要点

- 网闸之外的仪器也能把结构化检验记录送到工作站，全程单向光信道，不依赖网络可达性
- 摄像头扫码 + 屏幕二维码流，自然抗干扰：30% 丢帧也能完整还原 payload
- 哈希校验失败整批退回，保留原始帧区间证据，便于人工复核是环境干扰还是数据被篡改
- 复核员人工确认后才推进 LIS 写入，状态机覆盖草稿 / 待复核 / 已写 LIS / 退回四态
- LIS 写入失败自动指数退避 3 次 + 熔断保护，落库字段含操作人、原因、帧区间

## 快速开始

```bash
# 1. 安装依赖（Node 20 +）
cd lab-qr-airgap
npm install

# 2. 复制配置
cp .env.example .env
# 编辑 .env：替换 LIS_BEARER，确认 SQLITE_PATH / LIS_BASE_URL

# 3. 启动 LIS 替身（端口 7100，模拟真实 LIS 接收）
npm run mock-lis &

# 4. 启动 API 服务（端口 7101，复核确认 / 退回 / 审计接口）
npm run api &

# 5. 启动扫码 Web UI（自签 HTTPS，端口 5173）
npm run dev:https

# 6. 另一终端：仪器侧生成 QR 流（PNG 序列到 tmp/test 目录）
npm run encode -- --in tests/golden/sample.json --out png:tmp/test

# 7. 验证：扫码 CLI 解码 PNG 序列 + 调 LIS 写入 + 查 audit
node bin/lab-qr-airgap scan --png-dir tmp/test
node bin/lab-qr-airgap --version
```

## 命令 / API / 配置说明

> **CLI 统一入口** `bin/lab-qr-airgap` 由 `commander` 注册四个子命令（见 `src/cli/index.ts`）；以下命令形态在 Phase 4 全部可用，错误码规范为 0=成功 / 1=通用 / 2=schema 校验失败 / 3=hash 不匹配 / 4=LIS 写入失败 / 5=网络不可达。
>
> 写入 LIS 一条记录的统一路径是 `POST /lis/import`，由 API 服务（端口 7101）单点发起，SPA 不直连 LIS。

### CLI 子命令

| 子命令 | 关键参数 | 行为 |
|--------|----------|------|
| `lab-qr-airgap encode` | `--in <json> --out <stream:web\|png:dir> [--fps N] [--bytes-per-frame N] [--ecc L\|M\|Q\|H]` | 仪器侧编码：validate → canonicalize → LTEncoder → packFrame → 渲染 QR 流或 PNG 序列；schema 校验失败退出码 2 |
| `lab-qr-airgap scan` | `--png-dir <dir> [--out-json <file>]` | 工作站 CLI 离线扫码：遍历 PNG → jsqr → parseFrame → LTDecoder.feed → fnv1a 校验；hash 不匹配退出码 3 |
| `lab-qr-airgap api` | — | 启动 API 服务（端口 7101）：复核确认 / 退回 / 审计查询 |
| `lab-qr-airgap mock-lis` | — | 启动 LIS 替身（端口 7100）：写入 + 会话详情 + 审计 + 统计；生产部署应去掉该子进程 |

### API 服务 REST 路径（`api` 子命令启的 7101 端口）

| 方法 | 路径 | 用途 | 请求体关键字段 | 响应关键字段 |
|------|------|------|----------------|----------------|
| GET | `/api/healthz` | 健康检查 | — | `{ ok, uptime }` |
| POST | `/api/confirm` | 复核员人工确认 + 调 LIS 写入 | `{ sessionId, operator }` | `{ ok, status, lis_sample_id?, attempts?, reason? }` |
| POST | `/api/reject` | 复核员退回 + 状态写 `rejected` | `{ sessionId, reason, operator }` | `{ ok, status, rejected_at }` |
| GET | `/api/audit` | 审计过滤（status / operator / 时间） | query: `status, operator, since, limit` | `{ count, items[] }` |
| GET | `/api/sessions/:id` | 单 session 详情 + audit 轨迹 | — | `{ session, frames, audit }` |

### LIS 替身 REST 路径（`mock-lis` 子命令启的 7100 端口）

| 方法 | 路径 | 用途 | 请求体关键字段 | 响应关键字段 |
|------|------|------|----------------|----------------|
| GET | `/healthz` | 健康检查 | — | `{ ok, uptime }` |
| POST | `/lis/import` | 写入一条检验记录 | `{ session_id, seq_range, payload_fnv, payload_b64, operator, received_at }` | `{ ok, lis_sample_id }` |
| GET | `/sessions/:id` | 单 session 详情 + 帧列表 | — | `{ session, frames[] }` |
| GET | `/audit` | 审计过滤查询 | query: `status, operator, since, limit` | `{ count, items[] }` |
| GET | `/stats` | 状态机四态计数 | — | `{ total, by_status: {draft, pending_confirm, lis_written, rejected} }` |

### .env 字段说明

| 字段 | 必填 | 默认 | 说明 |
|------|------|------|------|
| `LIS_BASE_URL` | 是 | — | 真实 LIS 接口地址（替身默认 `http://127.0.0.1:7100`） |
| `LIS_BEARER` | 是 | — | 写入 LIS 时的 Bearer Token（站端 .env 保管，不进 SPA） |
| `SQLITE_PATH` | 是 | — | 工作站 SQLite 留痕文件路径（`./data/airgap.sqlite`） |
| `WEB_HTTPS_PORT` | 否 | 5173 | 扫码 Web UI HTTPS 端口 |
| `WEB_HTTP_PORT` | 否 | 5174 | 扫码 Web UI HTTP 降级端口 |
| `API_PORT` | 否 | 7101 | 复核 API 服务端口 |
| `LIS_MOCK_PORT` | 否 | 7100 | LIS 替身监听端口 |
| `LOG_LEVEL` | 否 | info | 日志级别（debug / info / warn / error） |

### 故障排查

> 完整排查流程、命令示例与日志关键字速查见 [`docs/troubleshooting.md`](docs/troubleshooting.md)。下面是三类常见 case 的快速一览：

| 现象 | 最常见根因 | 一行缓解 |
|------|------------|----------|
| QR 屏跳出 / 扫码端收不到完整 payload / hash mismatch | 显示器刷新率与 `--fps` 不匹配、屏幕缩放 / 反光 | `lab-qr-airgap encode --in sample.json --out stream:web --fps 18` + 全屏 + 亮度 ≥80% |
| 摄像头抖动 / 解码慢 / 进度条卡顿 / P95 > 50ms 红色提示 | 摄像头硬件帧率不足、worker 数过多、后台占用 | Settings 面板调 `captureWidth=1280, captureFps=30, workerCount=min(核数-2, 4)` + 设备支架 |
| LIS 不可达 / 确认写 LIS 失败 / audit 出现 `retry_exhausted` | LIS 维护中、Bearer 过期、网络不通、熔断打开 | `curl -sS $LIS_BASE_URL/healthz` 验通 + 等熔断 half-open 后再点确认，audit 表按 `reason` 过滤批量重试 |

进一步定位按 `docs/troubleshooting.md` 的「排查步骤」顺序跑命令；上报问题时附带环境信息、复现命令、`logs/task*.log` 尾部 50 行、`sqlite3 data/airgap.sqlite` 的 audit 导出。

## 典型场景

### 场景 1：隔离血气分析结果回传

- **岗位**：ICU 床边血气分析技术员（仪器在隔离网段，不能直连 LIS）
- **触发时刻**：血气检测完成、需立即回传结果给工作站
- **操作**：技术员跑 `lab-qr-airgap encode --in result.json --out stream:web` → 屏幕出现 QR 流；工作站摄像头扫码
- **预期产出**：扫码 + peel + 哈希通过 → 复核员点「确认」 → LIS 收到导入 → SQLite 留痕含操作人 + 帧区间

### 场景 2：快速 PCR 报告回传

- **岗位**：检验科 PCR 实验室技术员
- **触发时刻**：PCR 仪出报告、临床医生在等结果
- **操作**：仪器侧 `encode` 出 PNG 序列 → 工作站扫码或拖拽 PNG → 复核员秒级确认
- **预期产出**：实验室不接 LIS 内网也能 30 秒内把结果送达工作站；30% 丢帧由 Robust-soliton 接住

### 场景 3：LIS 不可达降级

- **岗位**：检验科复核员
- **触发时刻**：医院 LIS 服务器维护中 / 网络抖动、所有写入请求 5xx
- **操作**：复核员扫码完成后正常点「确认」；API server 自动指数退避 3 次，仍失败把状态停在 `pending_confirm` 并标 `lis_unreachable`
- **预期产出**：LIS 恢复后操作员再点一次「确认」即可成功补写；audit 表完整记录 `retry_exhausted` 事件供飞检查阅

> 摄像头权限不可用时的 PNG 拖拽降级路径实现见 `src/scanner/web/decode-png.ts`；扫码、解码、peel、hash 行为与摄像头路径完全一致。

## 输出样例

### 工作站扫码端：扫码完成 + 哈希校验通过

![扫码结果页](docs/screenshots/result.png)

> 上图由 `npx playwright test tests/e2e/screenshot.spec.ts` 在 headless Chromium 中跑通：
> 仪器侧 `lab-qr-airgap encode --in tests/golden/sample.json` 生成 6 帧 PNG → 自动进入降级面板
> （摄像头不可用）→ 拖拽 PNG 序列到导入区 → 解码 + LT peel + FNV-1a 校验通过 → 显示脱敏
> 复核信息，等待人工复核员点击「待复核」。

### 脱敏后的复核面板

```
┌─────────────────────────────────────────────┐
│  扫码完成 · 哈希校验通过                      │
├─────────────────────────────────────────────┤
│  样本号：LAB2***23                           │
│  检验时间：2026-08-18 14:30                  │
│  检验项目：3 项                               │
│  帧区间：seq 0–5（6 帧）                       │
│  载荷哈希：0x5c0ed442                         │
├─────────────────────────────────────────────┤
│  操作人：[张技师           ]                  │
│  [ 确认写 LIS ]    [ 退回 ]                   │
└─────────────────────────────────────────────┘
```

### 脱敏 LabRecord 片段（canonical bytes 输入端）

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

> 经 `src/core/json_compact.ts:canonicalize()` 固定键顺序 + 数字无尾零 + NFC 规范化后产出 386 字节 UTF-8，`fnv1a` 锚定到 `0x5c0ed442`。扫码端 peel 完成后 `fnv1a(assembled) === header.payloadFnv` 即通过，任一字节被篡改即整批退回。

### SQLite audit 表一行样例

```sql
SELECT session_id, event, operator, reason, occurred_at
FROM audit WHERE session_id = 1;

-- 1 | confirm_success | 张技师 | NULL         | 2026-08-18 14:31:02.103
-- 1 | frame_received  | NULL   | NULL         | 2026-08-18 14:30:47.501
-- 1 | peel_complete   | NULL   | NULL         | 2026-08-18 14:30:48.220
-- 1 | write_lis       | NULL   | NULL         | 2026-08-18 14:31:01.877
```

### 终端 demo 输出片段

```
$ bash scripts/demo.sh
[1/5] 启动 mock-lis（LIS 替身端口 7100）              ✓
[2/5] 启动 api（复核 API 端口 7101）                    ✓
[3/5] encode：tests/golden/sample.json → tmp/demo-frames ✓ 6 帧
[4/5] scan CLI：解码 PNG → peel → hash 校验通过         ✓ session_id=1 payload_fnv=0x5c0ed442
[5/5] POST /api/confirm → LIS 写入 → 查 audit           ✓ lis_sample_id=LIS-1-msyx8n2o audit=2

session_id          : 1
operator            : 张技师
payload bytes       : 386
payload_fnv         : 0x5c0ed442
frame range         : 0..5
frames generated    : 6
lis_sample_id       : LIS-1-msyx8n2o
audit events        : 2
lis session status  : lis_written
```

完整 `bash scripts/demo.sh` 是端到端可一键复现的最小验证；脚本与 Playwright 截图 spec 同源（一个跑 CLI 主路径，一个跑 SPA 视觉证据），各自独立。

## 架构与数据流

产品主路径走 **单向光信道 + LT 编解码 + 人工复核 + 审计留痕** 四段：仪器侧 `encode` 把 JSON 切成 LT 帧渲染成 QR 流，工作站 `scan` 摄像头/PNG 解码 + peel + FNV-1a 校验，复核员人工确认后 API server 推进 SQLite 4 态机并调 LIS 写入，全程不插网线、状态可核对、留痕可追溯。

完整 mermaid 端到端流程图 + ASCII 读屏版 + 端口拓扑 + 字段契约见 [`docs/architecture.md`](docs/architecture.md)；下面是核心片段：

```mermaid
flowchart LR
    subgraph Instrument[隔离网段仪器侧]
        I_CLI[CLI encode] --> I_CANON[canonicalize + FNV-1a]
        I_CANON --> I_LT[LTEncoder + Robust-soliton]
        I_LT --> I_QR[QR 渲染 24fps + generation++]
    end
    subgraph Channel[单向光信道]
        QR([QR 流 / PNG 序列])
    end
    subgraph Workstation[工作站扫码侧]
        W_CAM[摄像头 / PNG 拖拽] --> W_DEC[decoder Latin-1 字节保真]
        W_DEC --> W_LT[LTDecoder peel] --> W_FNV[fnv1a 校验]
        W_FNV -- 通过 --> W_REDACT[redact] --> W_UI[复核面板]
        W_FNV -- 失败 --> W_REJECT[整批退回]
    end
    subgraph ApiServer[API 端口 7101]
        W_UI -- 确认 --> A_CONFIRM[/api/confirm/]
        W_UI -- 退回 --> A_REJECT[/api/reject/]
        A_CONFIRM --> A_STATE[SQLite 4 态机]
    end
    subgraph LisClient[LIS 客户端]
        A_STATE --> L_RETRY[指数退避 5s 超时] --> L_FAULT[错误分类] --> R_IMPORT[/lis/import/]
    end

    I_QR --> QR --> W_CAM
```

**关键工程纪律**：(a) 编解码两端 `canonicalize` 字节级一致 → FNV-1a 才能比对；(b) 30% 丢帧由 Robust-soliton 接住，peel 完成后**只信 fnv1a 不信 peel**；(c) LIS 写入由 API server 单点负责，SPA 不持有 Bearer 凭证；(d) 任何推进都要先查 SQLite 4 态合法性（`pending_confirm → lis_written` 允许、`rejected` 终态无出边）。

## 安全与合规边界

- 本工具**不**生成诊疗建议、不直接写入 EMR；LIS 写入由人工确认后才推进
- 摄像头权限请求在 HTTPS 上下文（自签证书 + basic-ssl）发起，避免明文跨设备访问
- 复核面板对样本号 / 患者 ID 做脱敏（sample_id 前 4 后 2；patient_id 仅末 4）；payload 哈希完整展示便于核对
- SQLite 留痕字段含操作人（operator）+ 退回原因（reason）+ 帧区间（sessionId / seq 范围），便于审计

## 项目结构

```
lab-qr-airgap/
├── README.md
├── README_EN.md              （Phase 5 生成）
├── package.json
├── tsconfig.json
├── vite.config.ts
├── vitest.config.ts
├── playwright.config.ts
├── .env.example
├── compose.yaml              （Phase 4 后续 task 补齐一栈部署）
├── Dockerfile                （Phase 4 后续 task 补齐）
├── LICENSE
├── qrcode.jpg
├── docs/
│   ├── architecture.md       （mermaid 端到端流程，Task 14）
│   ├── troubleshooting.md    （典型故障排查手册，Task 31）
│   └── screenshots/
│       └── result.png        （扫码结果页截图，Task 12）
├── scripts/
│   ├── demo.sh               （端到端一键验证，Task 12）
│   └── sample_encode.sh      （Phase 4 后续 task 补齐）
├── src/
│   ├── core/
│   │   ├── fountain.ts       （LT 编解码，Task 2）
│   │   ├── protocol.ts       （帧封装 + FNV-1a，Task 2）
│   │   ├── schema.ts         （LabRecord 类型，Task 4）
│   │   ├── validate.ts       （schema 校验，Task 4）
│   │   ├── json_compact.ts   （canonical 序列化，Task 17）
│   │   ├── redact.ts         （脱敏规则，Task 27）
│   │   ├── payload_strategy.ts（自适应分块，Task 16）
│   │   └── ref/              （vend github_ref，Task 2）
│   ├── encoder/
│   │   ├── cli.ts            （CLI encode，Task 5）
│   │   ├── qr-canvas.ts      （QR 渲染，Task 5）
│   │   ├── qr-png.ts         （PNG 序列输出，Task 5 / Task 20）
│   │   ├── stream.ts         （QR 流主循环，Task 5）
│   │   ├── stream_server.ts  （CLI 端 HTTP 暴露，Task 19）
│   │   ├── canvas_renderer.ts（浏览器 Canvas 渲染，Task 19）
│   │   ├── wake_lock.ts      （防锁屏，Task 19）
│   │   ├── generation.ts     （generation 计数器，Task 19）
│   │   ├── payload_cache.ts  （重启流复用，Task 19）
│   │   └── manifest.ts       （PNG 序列 manifest，Task 20）
│   ├── scanner/
│   │   ├── cli.ts            （CLI scan，Task 7 / Task 15）
│   │   ├── web/
│   │   │   ├── index.html
│   │   │   ├── main.tsx
│   │   │   ├── scan.ts       （captureGen 防僵尸，Task 6）
│   │   │   ├── worker.ts     （zxing WASM，Task 6）
│   │   │   ├── decoder.ts
│   │   │   ├── decode-png.ts （拖拽降级，Task 11）
│   │   │   ├── api.ts        （/api/confirm 调用，Task 10）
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
│   │   ├── client.ts         （LIS HTTP 客户端，Task 8 / Task 23）
│   │   ├── circuit_breaker.ts（熔断，Task 23）
│   │   ├── audit_classifier.ts（错误分类，Task 23）
│   │   ├── mock-server.ts    （替身，Task 8 / Task 24）
│   │   ├── query.ts          （审计查询，Task 24 / Task 26）
│   │   └── types.ts
│   ├── store/
│   │   ├── sqlite.ts         （better-sqlite3 封装，Task 9）
│   │   ├── state.ts          （状态机，Task 9 / Task 22）
│   │   ├── schema.sql        （基础 schema，Task 9）
│   │   ├── schema_v0.2.sql   （索引 + 字段扩展，Task 25 / Task 26）
│   │   └── migrate.ts        （迁移 CLI，Task 25）
│   ├── api/
│   │   └── server.ts         （复核 API，Task 10）
│   ├── cli/
│   │   ├── index.ts          （统一入口，Task 15）
│   │   └── errors.ts         （错误码规范，Task 15）
│   └── config/
│       ├── env.ts            （.env 加载，Task 29）
│       └── defaults.ts       （默认值，Task 29）
├── tests/
│   ├── golden/               （Vitest 单测套件）
│   └── e2e/
│       ├── screenshot.spec.ts （Playwright 截图，Task 12）
│       ├── screenshots/
│       │   └── result.png    （spec 落盘的截图）
│       ├── smoke_main_path.spec.ts （Task 30）
│       ├── smoke_concurrent.spec.ts
│       └── smoke_failure_path.spec.ts
└── bin/
    └── lab-qr-airgap         （CLI 入口，Task 15）
```

## License

MIT

---

## 关注我们

欢迎扫码关注公众号，获取项目更新与交流加群：

![关注我们](qrcode.jpg)