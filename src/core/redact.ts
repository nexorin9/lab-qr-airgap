// 复核面板与审计视图使用的脱敏策略集中地。
//
// 纪律（spec.md「安全与合规边界」 + 院方习惯）：
//
//  - sample_id 显示前 4 + *** + 后 2：保留仪器序列与流水尾段供人工核对，
//    中段最易暴露患者身份的部分全部隐藏。长度不足时整串 ***，不暴露前缀。
//  - patient_id 仅显示末 4：his / 病案号 8–10 位居多，前缀几乎不携带信息。
//    长度不足 4 时整串 ****。
//  - test_time 只到分钟：秒级精度对复核无意义，反而会被日志、截图带走。
//  - device_sn 保留完整：是设备资产编号，不是身份信息，但允许人工核对。
//  - payload_fnv 保留完整：技术核对字段，不是身份信息。
//
// 这些函数被 src/scanner/web/ui/confirm.tsx 与 src/scanner/web/ui/result.tsx
// 调用；它们必须是纯函数（无副作用、无时区依赖、UTF-16 code-unit 计数
// 即可），以便 vitest 在 Node 环境下稳定覆盖。

const PLACEHOLDER_SAMPLE = "***";
const PLACEHOLDER_PATIENT = "****";

/** 样本号脱敏：前 4 + "***" + 后 2；不足 6 字符整串 ***。 */
export function redactSampleId(id: string): string {
  if (typeof id !== "string") return PLACEHOLDER_SAMPLE;
  if (id.length === 0) return PLACEHOLDER_SAMPLE;
  // 不足 6 字符（边界 = 6 时仍按规则脱敏；含空白与不可见字符也按 UTF-16
  // code-unit 计长度）— 整串隐藏，避免暴露前缀。
  if (id.length < 6) return "*".repeat(Math.max(1, id.length));
  return `${id.slice(0, 4)}${PLACEHOLDER_SAMPLE}${id.slice(-2)}`;
}

/** 患者标识脱敏：仅显示末 4；不足 4 字符整串 ****。 */
export function redactPatientId(id: string): string {
  if (typeof id !== "string") return PLACEHOLDER_PATIENT;
  if (id.length === 0) return PLACEHOLDER_PATIENT;
  if (id.length <= 4) return "*".repeat(Math.max(1, id.length));
  return `${PLACEHOLDER_PATIENT}${id.slice(-4)}`;
}

/** 检验时间脱敏：ISO-8601 → "YYYY-MM-DD HH:mm"。解析失败时原样返回但截断秒。 */
export function redactTestTime(ts: string): string {
  if (typeof ts !== "string") return "****";
  if (ts.length === 0) return "****";
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(ts);
  if (m) return `${m[1]} ${m[2]}`;
  // 不是 ISO 格式：截到分钟粒度（去掉秒及之后部分）
  const fallback = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2})/.exec(ts);
  if (fallback) return fallback[1];
  // 解析不出来就全 ****，避免泄露奇怪格式的原始串
  return "****";
}

/** 设备序列号保留完整（用于核对而非身份）。空值兜底 ****。 */
export function redactDeviceSn(sn: string): string {
  if (typeof sn !== "string" || sn.length === 0) return "****";
  return sn;
}