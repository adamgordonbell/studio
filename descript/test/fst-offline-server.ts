/**
 * fst-offline-server.ts — one offline FST server per Playwright worker.
 *
 * The browser suites run against `fst-serve --offline` on the saved UI-edit fixture
 * (test/fixtures/ui-edit/document.json.gz): edits apply in memory, nothing reaches Descript,
 * and state goes to a temp dir. Each worker gets its own server on its own port, so tests run
 * in parallel, and `resetFixture` puts the document back before every test, so they don't
 * depend on order. Plan: docs/fst-offline-plan.md.
 *
 * Import `test` / `expect` from here instead of @playwright/test. `baseURL` (and with it
 * `page.goto("/")` and the `request` fixture) points at this worker's server.
 *
 * The fixture's audio is test/fixtures/ui-edit/audio/ (DVC — `dvc pull` once): the two ep122
 * tracks, full length but silent outside the span the fixture plays, as FLAC.
 *
 * `test.use({ bleeds: true })` (a worker option) serves the fixture with two true bleeds added
 * instead (test/ui-edit-bleed.ts): the fixture as saved has no mute row (a tau-cut-sound row with a Redact button) to click.
 * `test.use({ twins: true })` serves it with a second sequence over the same recordings
 * (test/ui-edit-twins.ts).
 */

import { test as base, expect, type APIRequestContext } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { writeBleedFixture } from "./ui-edit-bleed.js";
import { writeTwinFixture } from "./ui-edit-twins.js";

// __dirname, not import.meta: Playwright loads specs as CommonJS (package "type": "commonjs").
const ROOT = path.join(__dirname, "..");
const FIXTURE = "test/fixtures/ui-edit/document.json.gz";
const BASE_PORT = Number(process.env.FST_TEST_BASE_PORT ?? 8940);

async function waitUp(url: string, proc: ChildProcess, log: () => string, ms = 240_000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (proc.exitCode != null) throw new Error(`offline fst-serve exited (${proc.exitCode}):\n${log()}`);
    try {
      if ((await fetch(`${url}/edit-state`)).ok) return;
    } catch {
      /* not listening yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`offline fst-serve did not come up in ${ms}ms:\n${log()}`);
}

export const test = base.extend<{ fstReset: void }, { fstServer: { url: string }; bleeds: boolean; twins: boolean }>({
  bleeds: [false, { scope: "worker", option: true }],
  twins: [false, { scope: "worker", option: true }],
  fstServer: [
    async ({ bleeds, twins }, use, workerInfo) => {
      const port = BASE_PORT + workerInfo.workerIndex;
      const env = { ...process.env };
      delete env.NODE_OPTIONS; // the harness preload breaks child node processes
      delete env.FST_STATE_DIR; // the server makes its own temp dir under --offline
      // The fixture ships trimmed audio (test/fixtures/ui-edit/audio/, DVC); its decodes and
      // energy caches live apart from the live cache, which keys energy by asset guid.
      env.STUDIO_AUDIO_CACHE = path.join(os.homedir(), ".cache", "studio", "descript", "audio-offline");
      const bleedDir = bleeds || twins ? mkdtempSync(path.join(os.tmpdir(), twins ? "fst-twins-" : "fst-bleed-")) : undefined;
      const fixture = bleedDir ? (twins ? writeTwinFixture(bleedDir) : writeBleedFixture(bleedDir)) : FIXTURE;
      const proc = spawn(
        "npx",
        ["tsx", "cli/fst-serve.ts", "--offline", fixture, "--comp", "ui-edit-fixture", "--allow-write",
          "--no-open", "--labels-dir", "test/fixtures/ui-edit/labels", "--port", String(port)],
        { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] },
      );
      let out = "";
      const keep = (b: Buffer): void => {
        out = (out + b.toString()).slice(-20_000);
      };
      proc.stdout!.on("data", keep);
      proc.stderr!.on("data", keep);
      const url = `http://127.0.0.1:${port}`;
      try {
        await waitUp(url, proc, () => out);
        // Warm it: the first lint decodes both tracks and computes their energy (tens of
        // seconds on a cold cache, with every worker doing it at once). Pay that here, inside
        // the worker fixture's budget, not inside the first test's reset.
        const warm = await fetch(`${url}/lint?comp=ui-edit-fixture`);
        if (!warm.ok) throw new Error(`offline fst-serve warm-up /lint: ${warm.status}\n${out}`);
        await use({ url });
      } finally {
        proc.kill("SIGTERM");
        await new Promise((r) => (proc.exitCode != null ? r(null) : proc.once("exit", r)));
        if (bleedDir) rmSync(bleedDir, { recursive: true, force: true }); // the copy; its audio link, not the audio
      }
    },
    { scope: "worker", timeout: 300_000 },
  ],
  baseURL: async ({ fstServer }, use) => {
    await use(fstServer.url);
  },
  // Every test starts from the fixture as saved. Auto: runs before the test's own beforeEach
  // hooks open the page, so the page loads the clean head.
  fstReset: [
    async ({ request }, use) => {
      await resetFixture(request);
      await use();
    },
    { auto: true },
  ],
});

/** Back to the saved fixture, empty state, no injected failures. */
export async function resetFixture(request: APIRequestContext): Promise<void> {
  const r = await request.post("/test/reset", { timeout: 60_000 });
  expect(r.ok(), `POST /test/reset: ${r.status()} ${await r.text()}`).toBeTruthy();
}

/** Make the offline backend fail on purpose (see LocalBackend.inject). */
export async function inject(
  request: APIRequestContext,
  i: { rejectPersists?: number; failPersists?: number; persistDelayMs?: number; moveHead?: boolean },
): Promise<void> {
  const r = await request.post("/test/inject", { data: i });
  expect(r.ok(), `POST /test/inject: ${r.status()}`).toBeTruthy();
}

export { expect };
