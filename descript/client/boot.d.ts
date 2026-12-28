// Ambient types for the boot object fst-serve injects before the module bundle.
// Emitted by cli/fst-html.ts (ui:"next") as `window.__FST_BOOT = {...}`; read by
// client/main.ts at module top. These began as the nine JSON.stringify'd
// interpolations of the old inline-string client (Chunk 0 de-stringify).

interface FstBoot {
  project: string;
  projectId: string;
  projects: { id: string; name: string }[];
  comps: string[];
  srcNames: string[];
  defaultComp: string;
  allowWrite: boolean;
  /** edits made while the server cannot be reached are kept in the browser, and sent when it is back */
  offlineEdits: boolean;
  /** which process sent the page: another one may not speak alike */
  serverSession: string;
  warnings: { id: string; message: string }[];
  /** Data-quality notices (truncated labelings) — same banner, no dismiss. */
  notices: { id: string; message: string }[];
  /** The return gate stopped this project on load (lib/episode/return-gate.ts). */
  returnGate: { action: "stop" | "alarm"; message: string } | null;
  hesitations: string[];
}

interface Window {
  __FST_BOOT: FstBoot;
  // Playwright test hooks the client assigns explicitly (test/fst-edit-ui.spec.ts).
  __fst?: (...args: unknown[]) => unknown;
  __src?: (...args: unknown[]) => unknown;
  __srcFocusAt?: (t: number, px?: number) => unknown;
  __previewAB?: (rowIdx?: number, variant?: number) => unknown;
  // Optimistic-apply confirmation tally the console/tests read (main.ts logConfirm).
  __optimisticStats?: Record<string, number>;
  /** where the last /doc came from (client/doc-cache.ts) — boot timing + the cache spec */
  __docCache?: { source: string; reason?: string; writes: number };
  // Transport event ring buffer (widgets/transport.ts audLog) — the field-report diagnostic:
  // every arm/disarm/play/pause/seek/window-load with its args, last 80 events. Read it in
  // the console after a misbehaving gesture instead of reconstructing the sequence by guess.
  __audLog?: { t: number; ev: string; a?: unknown }[];
  // Legacy WebKit-prefixed constructor probed as an AudioContext fallback (main.ts pvEnsureAudio).
  webkitAudioContext?: typeof AudioContext;
}
