import { defineConfig } from "@playwright/test";

// LIVE smoke suite (test/fst-live-smoke.spec.ts): the few browser tests that must reach the
// real Descript fixture project — a commit that lands and is undone, a reload, audio parity
// against a live head. Run on demand: `just test-fst-live` (npx playwright test -c
// playwright.live.config.ts). Everything else runs offline (playwright.config.ts).
// Serial (workers:1): the tests mutate one live Descript fixture and undo.
//
// The fixture project is yours: DESCRIPT_FIXTURE_PROJECT names it. Without it no server starts
// and the suite skips (it needs a Descript account either way).
const PORT = 8913;
const FIXTURE_PROJECT = process.env.DESCRIPT_FIXTURE_PROJECT;

export default defineConfig({
  testDir: "test",
  testMatch: ["fst-live-smoke.spec.ts"],
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 30_000 },
  // Process-level shutdown barrier: after the last test, poll /edit-state until the fixture is
  // quiescent (undo drained + no persist in flight) BEFORE the webServer is torn down, so the
  // last afterEach /undo's background Descript persist can't be killed mid-flight.
  globalTeardown: FIXTURE_PROJECT ? "./test/fst-global-teardown.ts" : undefined,
  // Tall viewport: the source-waveform panel grows with the mic count, so a short window
  // squeezes the Problems panel under the fixed footer (which would intercept row clicks).
  use: { baseURL: `http://127.0.0.1:${PORT}`, actionTimeout: 20_000, viewport: { width: 1500, height: 1400 } },
  webServer: FIXTURE_PROJECT
    ? {
        // Create the fixture project from test/fixtures/ui-edit/document.json.gz: zip as a
        // .debackup → gen-backup-with-commits → import-with-commits, then export its id as
        // DESCRIPT_FIXTURE_PROJECT.
        // --no-resume is load-bearing, not tidiness: without it boot prefers .fst-session/last.json's
        // remembered project over this positional id, so a --allow-write suite could attach to
        // whatever real project was last open. It also stops this run from rewriting that memory.
        // --labels-dir is load-bearing too: without it the fixture server reads the repo's own
        // .labels/, i.e. whatever episode was last tiled, so the fixture's filler counts tracked
        // the developer's working tree. (It surfaced as a "fixture drifted — free-fillers=0"
        // failure once coverage validation started refusing a labeling that stops short.)
        command: `npx tsx cli/fst-serve.ts ${FIXTURE_PROJECT} --comp ui-edit-fixture --allow-write --no-open --no-resume --labels-dir test/fixtures/ui-edit/labels --port ${PORT}`,
        url: `http://127.0.0.1:${PORT}/edit-state`,
        // The first cold load downloads + decodes the full-episode combined ref; the audio
        // decode is disk-cached (.audio-cache/*.rms), so subsequent starts are fast. Generous
        // timeout covers a genuinely cold cache.
        reuseExistingServer: !process.env.CI,
        timeout: 240_000,
        stdout: "pipe",
        stderr: "pipe",
        // Stop the server with SIGTERM (not the default SIGKILL) and give it room to finish an
        // in-flight persist: fst-serve traps SIGTERM and drains its write+persist chains before
        // exiting (see cli/fst-serve.ts gracefulExit). Without this, a killed persist strands an
        // edit on the live fixture.
        gracefulShutdown: { signal: "SIGTERM", timeout: 30_000 },
      }
    : undefined,
});
