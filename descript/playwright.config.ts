import { defineConfig } from "@playwright/test";

// FST browser suites, OFFLINE (docs/fst-offline-plan.md). Each worker starts its own
// `fst-serve --offline` on the saved ep122 UI-edit fixture (test/fst-offline-server.ts), and
// every test resets it first — so tests are independent, run in parallel, and never touch
// Descript. The live smoke tests have their own config: playwright.live.config.ts.
//
//   fst-edit-ui.spec.ts       — real drag / click / key affordances in the editor
//   fst-no-drag.spec.ts       — ⇧ click, [ ] and the arrow keys: edits with no button held
//   fst-space.spec.ts         — space between two clips and a split clip: the drag, the keys, the menu, the sound
//   fst-play-ahead.spec.ts    — the next minute of audio is fetched while this one plays
//   fst-server-http.spec.ts   — the server over a port (no page); its routes are tested in node, fst-server-api.test.ts
//   fst-reality-audio.spec.ts — the browser's audio matches /audio (read-only)
//   fst-offline-hooks.spec.ts — failure injection: lost race, slow persist, foreign head
//   fst-offline-edits.spec.ts — edits with no connection: kept, sent once when it is back, asked about in a conflict
//   fst-questions.spec.ts     — questions on Problems rows: record-only checkboxes, filter, clear
//   fst-problems-panel.spec.ts — the Problems panel: a failed /lint, and what each row offers
//   fst-sped-clips.spec.ts    — a clip played at another speed is shown but not editable
//   fst-lane-gaps.spec.ts     — removed bands and spacers in the source lanes: hover, drag, ✕
//   fst-lane-words.spec.ts    — every word of a source lane has a mark, at any zoom
//   fst-goto.spec.ts          — a /goto link moves the page that is open
//   fst-beside-command.spec.ts — a command edits while the page is open: ⌘Z, and its line in History
//   fst-repair.spec.ts        — a project whose damage stops every save: the notice on opening, and its Repair
//   fst-music.spec.ts         — Music mode: beds drawn, heard, moved, set and undone, and speech pushed apart over them
export default defineConfig({
  testDir: "test",
  testMatch: ["fst-edit-ui.spec.ts", "fst-no-drag.spec.ts", "fst-space.spec.ts", "fst-sections.spec.ts", "fst-play-ahead.spec.ts", "fst-server-http.spec.ts", "fst-reality-audio.spec.ts", "fst-offline-hooks.spec.ts", "fst-offline-edits.spec.ts", "fst-doc-cache.spec.ts", "fst-questions.spec.ts", "fst-problems-panel.spec.ts", "fst-sped-clips.spec.ts", "fst-lane-gaps.spec.ts", "fst-lane-words.spec.ts", "fst-goto.spec.ts", "fst-repair.spec.ts", "fst-beside-command.spec.ts", "fst-music.spec.ts"],
  fullyParallel: true,
  // ~750 MB per server (the decoded fixture audio); 4 is comfortable on this machine.
  workers: process.env.FST_WORKERS ? Number(process.env.FST_WORKERS) : 4,
  // the second adds the run's durations to .test-times/ (`npm run test:slow`); a --reporter flag replaces both
  reporter: [["list"], ["./scripts/playwright-times.ts"]],
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 30_000 },
  // Tall viewport: the source-waveform panel grows with the mic count, so a short window
  // squeezes the Problems panel under the fixed footer (which would intercept row clicks).
  use: { actionTimeout: 20_000, viewport: { width: 1500, height: 1400 } },
  projects: [
    { name: "fst", grepInvert: /@timing/ },
    // Tests that measure playback against the wall clock (band length, rate, start latency).
    // They run one after another in a single worker, so they don't compete with each other for
    // CPU. They still read high if the machine is busy with something else.
    { name: "fst-timing", grep: /@timing/, fullyParallel: false },
  ],
});
