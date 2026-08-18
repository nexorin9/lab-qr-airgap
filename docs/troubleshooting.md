# 故障排查手册

> 本文给出产品在三类典型场景下的现象、根因定位步骤与缓解措施。所有命令默认在 `lab-qr-airgap/` 目录下执行。
>
> 配套速查表见 README「故障排查」子节。

---

## 1. QR 屏跳出 / 扫码端始终收不到完整 payload

### 现象

- 工作站摄像头对准屏幕后，扫码 UI 进度条停在 30%–70%，长时间无 `blocks solved K/K` 提示
- 解码帧数明显少于期望（`frame range` 在 SQLite audit 里偏短）
- peel 完成后 FNV-1a 校验失败（`hash mismatch`，退回 `rejected`）

### 根因定位

1. **显示器刷新率 / 分辨率不匹配**
   - 二维码版本（QRv27 / QRv36）由 payload 大小决定，QRv36 模块数更多，低分辨率屏幕（<1920×1080）容易糊帧
   - 60 Hz 显示器在 24 fps 流下每 2.5 帧一个周期，相机快门若与屏幕刷新相位错位会造成连续吞帧
2. **帧间隔过短**
   - `--fps 30` 配合 60 Hz 屏相邻两帧可能同相位，扫码端 capture loop 抓不到完整 QR
3. **屏幕亮度 / 缩放**
   - Windows 缩放 125%+ 实际像素尺寸与系统报告不一致，扫码端坐标映射错位
4. **环境光 / 反光**
   - 强光直射屏幕使 QR 边缘模糊，zxing 解码器连续抛 `NotFoundException`

### 排查步骤

```bash
# Step 1: 查看显示器分辨率与刷新率
# macOS
system_profiler SPDisplaysDataType | grep -E "Resolution|UI Looks like"
# Windows
wmic path Win32_VideoController get CurrentHorizontalResolution,CurrentVerticalResolution

# Step 2: 降低帧率 + 调高亮度
lab-qr-airgap encode --in sample.json --out stream:web --fps 18
# 系统设置 → 显示器 → 亮度 ≥80%

# Step 3: 缩窄 QR 流窗口或全屏显示
# F11 全屏；浏览器 zoom 100%；移除浏览器扩展避免样式干扰

# Step 4: 输出 PNG 序列做对比验证（不依赖摄像头）
lab-qr-airgap encode --in sample.json --out png:tmp/diag
# 扫码端 CLI 解码（确认非环境问题）
lab-qr-airgap scan --png-dir tmp/diag
# 期望: payload bytes == 输入 JSON 字节数; hash 通过

# Step 5: 查 audit 帧区间
curl -sS http://127.0.0.1:7101/api/audit?limit=20 | jq '.items[] | {session_id, event, reason}'
# 预期: frame_received 事件 ≥ K×1.18
```

### 缓解措施

- **首选**：将 `--fps` 调到 **18 或更低**（24 fps 仅在 60 Hz 屏相位稳态时可靠）
- **首选**：QR 窗口全屏 + 浏览器缩放 100%
- **次选**：输出 PNG 序列改走 `lab-qr-airgap scan --png-dir` 离线路径
- **次选**：改用 ECC=M（中等纠错）提高 zxing 解码成功率
- **禁用**：`--fps 30+` 配合 60 Hz 屏

---

## 2. 摄像头抖动 / 解码慢 / 帧丢失

### 现象

- 扫码 UI 解码耗时 P95 > 80 ms（红色提示「解码较慢」）
- 进度条推进忽快忽慢，capture 循环偶发中断
- `decodeTimes` 滑动窗口 P95 持续走高

### 根因定位

1. **摄像头硬件帧率不足**
   - 部分外置 USB 摄像头在 1080p 下仅支持 15 fps，无法满足 24 fps QR 流
2. **CPU 抢占**
   - 浏览器后台标签、其他摄像头占用、杀毒软件实时扫描会让 zxing WASM worker 调度延迟
3. **worker pool 数量与 CPU 核数不匹配**
   - `workerCount` 设 8 但设备仅 4 核，调度开销反而高于解码本身
4. **光线变化 / 摄像头自动曝光**
   - 室内灯管频闪（50 Hz / 60 Hz）与摄像头自动曝光叠加，每 N 帧出现一次解码失败

### 排查步骤

```bash
# Step 1: 浏览器 DevTools → Performance 录制扫码循环 5 秒
# 观察: requestVideoFrameCallback 回调频率 / worker busy 队列长度

# Step 2: 调整 workerCount 与 captureWidth
# 浏览器右上角 Settings 折叠面板:
#   captureWidth: 1280 (默认)
#   captureFps:   30   (exact:30, ideal:30)
#   workerCount:  min(CPU 核数 - 2, 4)

# Step 3: 检查 getUserMedia 实际分辨率与帧率
# 浏览器控制台:
navigator.mediaDevices.getUserMedia({
  video: { frameRate: { exact: 30, ideal: 30 }, width: { ideal: 1280 } }
}).then(s => {
  const t = s.getVideoTracks()[0];
  console.log('settings:', t.getSettings());
  // 期望: {frameRate: 30, width: 1280}; 否则硬件不支持
  t.stop();
});

# Step 4: 临时禁用浏览器扩展 + 关闭其他占用摄像头的进程
# macOS: sudo killall VDCAssistant
# Windows: 设置 → 隐私 → 摄像头 → 关闭「允许桌面应用访问摄像头」以外的 App

# Step 5: 用物理方式稳定摄像头
# 设备支架 + 屏幕距离 50-80 cm + QR 流居中
```

### 缓解措施

- **首选**：`captureWidth=1280, captureFps=30, workerCount=min(核数-2, 4)`
- **首选**：设备支架固定摄像头，避免手持抖动
- **次选**：扫码 UI 的 Settings 面板临时调低 `captureWidth=960` 减少解码耗时
- **次选**：环境光改用恒流驱动 LED（避免频闪），关掉摄像头自动曝光（部分浏览器支持 `torch` / `exposureMode`）
- **禁用**：后台同时跑视频会议软件

---

## 3. LIS 不可达 / 写入失败 / 熔断打开

### 现象

- 复核员点「确认写 LIS」后 UI 弹「写入失败」红色提示
- API server 日志持续输出 `lis_unreachable` / `retry_exhausted` / `circuit_open`
- SQLite `sessions.status` 停留在 `pending_confirm`，`audit` 表累加 `retry_exhausted` 事件

### 根因定位

1. **LIS 服务器维护 / 网络抖动**
   - 5xx 错误持续 ≥5 次，circuit_breaker 自动 open 30s
2. **Bearer token 过期 / 撤销**
   - 401 响应被 `audit_classifier` 标记为 `client_error`，**不会**触发重试
3. **LIS_BASE_URL 写错 / DNS 不通**
   - fetch 抛 `ENOTFOUND` / `ECONNREFUSED`
4. **CORS / 跨域策略**
   - 浏览器直接调 LIS 被拒（SPA 不直连 LIS，由 API 服务单点发起，正常部署无此问题）

### 排查步骤

```bash
# Step 1: 验证 LIS_BASE_URL 与连通性
echo "LIS_BASE_URL=$LIS_BASE_URL"
curl -sS -o /dev/null -w "%{http_code}\n" "$LIS_BASE_URL/healthz"
# 期望: 200 / 204; 否则检查 URL 与 DNS

# Step 2: 验证 Bearer token 有效
curl -sS -X POST "$LIS_BASE_URL/lis/import" \
  -H "Authorization: Bearer $LIS_BEARER" \
  -H "Content-Type: application/json" \
  -d '{"session_id": 0, "seq_range": "0..0", "payload_fnv": "0x0", "payload_b64": "", "operator": "diag", "received_at": "2026-08-18T00:00:00Z"}'
# 期望: {"ok": true, "lis_sample_id": "..."}
# 401 → token 过期或撤销; 5xx → 服务端故障

# Step 3: 查熔断状态
# API server 启动日志会打印: "circuit breaker: closed (N failures)"
# 30s 内连续 5 次失败会切换到: "circuit breaker: OPEN (will half-open at T+30s)"

# Step 4: 等熔断 half-open 后再点确认
# UI 重新点击「确认写 LIS」, 观察 API server 日志:
#   - half-open probe 成功 → circuit closed → 正常写入
#   - probe 仍 5xx → 继续 open 30s

# Step 5: 查 audit 历史
curl -sS "http://127.0.0.1:7101/api/audit?operator=张技师&limit=20" | jq '.items[] | {session_id, event, reason}'
# 期望事件类型: confirm_success / retry_exhausted / circuit_open / network_error
```

### 缓解措施

- **首选**：确认 `LIS_BEARER` 仍在有效期内，更新 `.env` 后 `npm run api` 重启
- **首选**：联系 LIS 维护方确认服务状态，恢复后等熔断 half-open 自动探活
- **次选**：手动跑 `lab-qr-airgap mock-lis` 替身验证 API server 主路径无问题（替身≠生产边界）
- **次选**：audit 表中筛选 `reason=lis_unreachable` 的 session 集中重试：
  ```bash
  # 取出所有 pending_confirm 的 sessionId
  curl -sS "http://127.0.0.1:7101/api/audit?status=pending_confirm" \
    | jq -r '.items[].session_id' \
    | xargs -I{} curl -sS -X POST http://127.0.0.1:7101/api/confirm \
        -H 'Content-Type: application/json' \
        -d '{"sessionId": {}, "operator": "张技师"}'
  ```
- **禁用**：在熔断 open 状态下高频点「确认」（加重 LIS 负担）

---

## 附：常见日志关键字速查

| 关键字 | 来源 | 含义 |
|--------|------|------|
| `hash mismatch` | `src/core/fountain.ts` | FNV-1a 校验失败 → 状态置 `rejected` |
| `peel_complete` | `src/core/fountain.ts` | LT 解码完成（**只信 hash 不信 peel**） |
| `expected frames not collected` | `src/core/fountain.ts` | 90%+ 极端丢帧 → 显式报错 |
| `retry_exhausted` | `src/lis/client.ts` | 5xx 重试 3 次仍失败 |
| `client_error` | `src/lis/audit_classifier.ts` | 4xx 不重试，Bearer / payload 校验问题 |
| `circuit_open` | `src/lis/circuit_breaker.ts` | 熔断打开，30s 内拒绝请求 |
| `network_error` | `src/lis/audit_classifier.ts` | DNS / 连接拒绝 / 超时 |
| `decode slow` | `src/scanner/web/ui/metrics.tsx` | 解码 P95 > 50ms，UI 红色提示 |

---

## 附：上报问题时附带的信息

向项目维护方反馈问题时，请附上：

1. **环境**：操作系统 + 版本、Node 版本、浏览器 + 版本
2. **复现命令**：`lab-qr-airgap encode --in <...> --out <...>` 与扫码端触发步骤
3. **日志片段**：`logs/task*.log` 中相关 task 的尾部 50 行
4. **audit 表导出**：
   ```bash
   sqlite3 data/airgap.sqlite ".mode markdown" "SELECT * FROM audit ORDER BY occurred_at DESC LIMIT 20"
   ```
5. **显示器 / 摄像头参数**（仅 QR 跳出 / 抖动场景）