// Generation counter — thin wrapper around stream.ts that exposes the
// bump/current API with a stable name for the encoder side. The stream
// server bumps the same counter, so external code (CLI handlers, future
// SSE bridge consumers) can use this module without importing stream.ts
// directly.
//
// send/main.ts uses a local `generation` variable on the browser side;
// we keep that pattern but on the Node side. The wrapper exists so the
// encoder surface area stays tidy: `import { bump, current } from
// "./generation.js"` instead of pulling stream.ts into renderer code
// that shouldn't need the LT encoder.

import { bumpGeneration, currentGeneration, _resetStreamState } from "./stream.js";

/** Bump the encoder-side generation. Returns the new value. */
export function bump(): number {
  return bumpGeneration();
}

/** Current encoder-side generation (read-only). */
export function current(): number {
  return currentGeneration();
}

/** Test helper — resets state between vitest cases. */
export function _resetForTests(): void {
  _resetStreamState();
}