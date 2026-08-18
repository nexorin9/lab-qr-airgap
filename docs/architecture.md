# 架构与数据流

> 单向光信道 + LT 编解码 + 人工复核 + 审计留痕，四段串成一条可核对、可追溯的现场切片。

## 端到端数据流（mermaid）

```mermaid
flowchart LR
    subgraph Instrument[隔离网段仪器侧]
        I_CLI[CLI encode<br/>读 JSON + schema 校验]
        I_CANON[canonicalize<br/>键顺序固定 + NFC + FNV-1a]
        I_LT[LTEncoder<br/>Robust-soliton + 确定性 dlog]
        I_PACK[packFrame<br/>20 字节自描述头]
        I_QR[QR 渲染<br/>QRv27 + ECC L + fps=24]
        I_GEN[generation 自增<br/>payloadCache]
    end

    subgraph Channel[单向光信道]
        QR_Stream([QR 流 / PNG 序列])
    end

    subgraph Workstation[工作站扫码侧]
        W_CAM[摄像头 / PNG 拖拽]
        W_DEC[decoder<br/>jsQR / Latin-1 字节]
        W_LT[LTDecoder<br/>peel 级联]
        W_FNV[fnv1a 校验<br/>≠ header.payloadFnv 整批退回]
        W_REDACT[redact<br/>sample_id / patient_id / test_time]
        W_UI[复核面板<br/>人工确认 / 退回]
    end

    subgraph ApiServer[API server 端口 7101]
        A_CONFIRM[POST /api/confirm]
        A_REJECT[POST /api/reject]
        A_AUDIT[GET /api/audit / /api/sessions/:id]
        A_STATE[SQLite 4 态机<br/>draft / pending_confirm / lis_written / rejected]
    end

    subgraph LisClient[LIS 客户端]
        L_RETRY[指数退避 200/400/800ms<br/>5s 超时 + 4xx 不重试]
        L_FAULT[错误分类<br/>retry / retry_exhausted / client_error]
    end

    subgraph RealLis[真实 LIS 或替身 端口 7100]
        R_IMPORT[POST /lis/import]
        R_AUDIT[GET /audit / /sessions/:id / /stats]
    end

    I_CLI --> I_CANON --> I_LT --> I_PACK --> I_QR --> QR_Stream --> W_CAM
    W_CAM --> W_DEC --> W_LT --> W_FNV
    W_FNV -- 通过 --> W_REDACT --> W_UI
    W_FNV -- 失败 --> A_REJECT
    W_UI -- 确认 --> A_CONFIRM
    W_UI -- 退回 --> A_REJECT
    A_CONFIRM --> A_STATE --> L_RETRY --> L_FAULT --> R_IMPORT
    A_REJECT --> A_STATE
    A_STATE --> A_AUDIT
    R_IMPORT --> R_AUDIT
```

## 关键设计点

- **单向光信道**：仪器侧 `encode` 输出 QR 流（屏幕）或 PNG 序列（外接盒/降级场景）；工作站侧通过摄像头或拖拽 PNG 接收，全程不插网线。
- **LT 编码 = 抗丢失 + 自去重**：payload 切成 K 个原始块、按 Robust-soliton 度分布生成约 K×1.18 个编码块。扫码端 30% 丢帧仍能 peel 完成，hash 校验通过后才信任数据。
- **FNV-1a 是单点完整性门**：编解码两端 `canonicalize` 字节级一致 → fnv1a 比对 header.payloadFnv。任一字节被篡改即整批退回，保留原始帧区间证据供复核员定位。
- **人工确认才推进状态**：扫码完成 → 复核员看到脱敏 ID + payload 哈希 → 输入操作人 → 点「确认写 LIS」才推进到 `lis_written`。LIS 不可达时状态停留在 `pending_confirm`，记 audit `retry_exhausted`，可继续点确认。
- **审计留痕 = 双侧 SQLite**：工作站维护 4 态机 + 帧区间证据；LIS 替身/真实 LIS 维护写入轨迹。两侧都以 append-only 写入 audit 表，按 status / operator / 时间可过滤查询。

## ASCII 简图（读屏场景）

```
┌─────────────┐  QR 流（屏幕）     ┌─────────────┐
│ 仪器侧 CLI   │  ─────────────────→│ 工作站 SPA   │
│  encode     │    24 fps          │ 摄像头扫码  │
│ LTEncoder   │                    │ LTDecoder   │
│ packFrame   │                    │ fnv1a 校验  │
│ generation++│                    └──────┬──────┘
└─────────────┘                           │ peel + hash OK
                                          ▼
                                    ┌─────────────┐
                                    │ 复核面板     │
                                    │ 脱敏展示     │
                                    │ 人工确认     │
                                    └──────┬──────┘
                                           │ POST
                                    ┌──────▼──────┐
                                    │ API server   │
                                    │ /api/confirm │
                                    │ /api/reject  │
                                    └──────┬──────┘
                                           │
                              ┌────────────┼────────────┐
                              ▼                         ▼
                        ┌─────────────┐           ┌─────────────┐
                        │ SQLite      │           │ LIS 客户端   │
                        │ sessions    │           │ retry+Circuit│
                        │ frames      │           └──────┬──────┘
                        │ audit       │                  │ POST
                        └─────────────┘           ┌──────▼──────┐
                                                  │ 真实 LIS     │
                                                  │ (或 mock)    │
                                                  └─────────────┘
```

## 数据流字段契约

| 阶段 | 输入 | 处理 | 输出 |
|------|------|------|------|
| 编码 | `LabRecord JSON` | `validateLabRecord` → `canonicalize` → `LTEncoder.encode` → `packFrame` | 20 字节头 + blockLen 字节 payload 的 QR 帧序列 |
| 扫码 | QR 帧 RGBA 像素 | `decodeQrBytes`（Latin-1 字节保真）→ `parseFrame` → `LTDecoder.feed` → `fnv1a 比对` | canonical bytes + sessionId + seq 区间 + payloadFnv |
| 复核 | canonical bytes | `validateLabRecord`（再次）+ `redact` + `setStatus(pending_confirm)` | `pending_confirm` 记录 + audit 事件 |
| LIS 写入 | `{sessionId, seqRange, payloadFnv, operator, payload_b64}` | `lisImport`（5s timeout + 200/400/800ms 退避 + 4xx 不重试） | `{ok, lis_sample_id}` 或 `lis_unreachable` |
| 审计 | transition / write_lis / reject | `appendAudit(sessionId, event, payload, operator, reason)` | `audit` 表一行 + `audit_operator` / `audit_session` 索引 |

## 端口与进程拓扑

| 端口 | 进程 | 职责 |
|------|------|------|
| 5173 | `vite preview`（自签 HTTPS） | 扫码 Web SPA |
| 7101 | `node dist/api/server.js` | 复核 API（/api/confirm /reject /audit /sessions/:id） |
| 7100 | `node dist/lis/mock-server.js` | LIS 替身（/lis/import /sessions /audit /stats） |

生产部署去掉 LIS 替身进程，把 api 的 `LIS_BASE_URL` 改为真实 LIS 地址；端口约定与 compose.yaml 一致。
