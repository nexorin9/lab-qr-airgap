// Type contracts shared between RetransmitButton / RejectedPanel (renderer)
// and the host component that holds the ScanSession reference. Splitting the
// types out keeps the renderer module import-light — main.tsx can construct
// the onRetransmit closure without ScanSession ever entering the renderer's
// module graph (which is what lets the component tests stay plain React).

/**
 * Reset hook called BEFORE the host's onRetransmit handler so the old
 * capture chain is guaranteed retired before any new state is set.
 *
 * Mirrors ScanSession.reset() — see src/scanner/web/scan.ts. Declared here
 * structurally (not as an imported type) so this file has no runtime deps.
 */
export type ResetFn = () => void;

/** Context shown next to the button. */
export interface RetransmitContext {
  /** The session id of the failed transfer, so it's referenceable later. */
  sessionId?: number;
}