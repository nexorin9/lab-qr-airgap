// Capture settings panel — extracted from main.tsx so the operator can tune
// the receive half of the optical channel without recompiling:
//
//   captureWidth — 640 / 960 / 1280 / 1920. Wider frames = more QR pixels
//                  = faster decode, but each frame costs more memory and
//                  worker time. Most webcams + iPad back cameras peak at
//                  1280; 1920 only matters on the external box camera in
//                  the workstation ceiling.
//   captureFps   — 30 / 60. rVFC fires per-frame, so 60 halves the latency
//                  between capture and decode at the cost of doubled CPU.
//                  iOS silently downgrades {ideal: 60} to 30; that lives
//                  in scan.ts as the exact→ideal fallback.
//   workerCount  — 1 / 2 / 4 / 6 / 8. The QR decoder is single-threaded per
//                  call; multiple workers let decode run in parallel with
//                  capture. 4 is the sweet spot on a 2020-era laptop; 8
//                  saturates the bus on a phone.
//
// The Settings panel is collapsed by default — operators rarely change these
// after first install, and an open-by-default accordion above the start
// button is noise.

import type { ScanSettings } from "../scan.js";

const WIDTH_OPTIONS = [640, 960, 1280, 1920];
const FPS_OPTIONS = [30, 60];
const WORKER_OPTIONS = [1, 2, 4, 6, 8];

export interface CaptureSettingsProps {
  value: ScanSettings;
  onChange(next: ScanSettings): void;
}

export function CaptureSettings({ value, onChange }: CaptureSettingsProps) {
  return (
    <details style={{ marginTop: 10 }} data-testid="capture-settings">
      <summary
        className="muted"
        style={{ cursor: "pointer", fontSize: 13 }}
        data-testid="capture-settings-summary"
      >
        采集参数
      </summary>
      <div className="row" style={{ marginTop: 10, gap: 16, flexWrap: "wrap" }}>
        <label>
          取景宽度{" "}
          <select
            value={value.captureWidth}
            onChange={(e) =>
              onChange({ ...value, captureWidth: Number(e.target.value) })
            }
            data-testid="capture-width"
          >
            {WIDTH_OPTIONS.map((w) => (
              <option key={w} value={w}>
                {w}
              </option>
            ))}
          </select>
        </label>
        <label>
          采集帧率{" "}
          <select
            value={value.captureFps}
            onChange={(e) =>
              onChange({ ...value, captureFps: Number(e.target.value) })
            }
            data-testid="capture-fps"
          >
            {FPS_OPTIONS.map((f) => (
              <option key={f} value={f}>
                {f}
              </option>
            ))}
          </select>
        </label>
        <label>
          解码线程{" "}
          <select
            value={value.workerCount}
            onChange={(e) =>
              onChange({ ...value, workerCount: Number(e.target.value) })
            }
            data-testid="worker-count"
          >
            {WORKER_OPTIONS.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </label>
      </div>
    </details>
  );
}