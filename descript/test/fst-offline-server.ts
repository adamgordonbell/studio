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
 * (test/ui-edit-twins.ts). `test.use({ damaged: true })`: with two clips of one id.
 * `test.use({ sections: true })`: with headings (test/ui-edit-sections.ts).
 *
 * Each server listens on a free port found when it starts, so runs in several worktrees at once do
 * not meet. `FST_TEST_BASE_PORT=<n>` pins them instead: worker i gets n + i.
 */

import { test as base, expect, type APIRequestContext } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { InjectBody } from "../lib/fst/routes.js";
import { postBody } from "./fst-e2e-helpers.js";
import { writeBleedFixture, writeDamagedFixture } from "./ui-edit-bleed.js";
import { writeTwinFixture } from "./ui-edit-twins.js";
import { writeSectionsFixture } from "./ui-edit-sections.js";

// __dirname, not import.meta: Playwright loads specs as CommonJS (package "type": "commonjs").
const ROOT = path.join(__dirname, "..");
const FIXTURE = "test/fixtures/ui-edit/document.json.gz";
const BASE_PORT = process.env.FST_TEST_BASE_PORT ? Number(process.env.FST_TEST_BASE_PORT) : undefined;

const isFree = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", () => resolve(false));
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });

/** A port nothing listens on. Picked at random below the range the system hands to outgoing
 *  connections (49152 up), so nothing but another run of this takes it before the server listens. */
async function freePort(): Promise<number> {
  for (let i = 0; i < 50; i++) {
    const port = 20_000 + Math.floor(Math.random() * 25_000);
    if (await isFree(port)) return port;
  }
  throw new Error("no free port found for the offline fst-serve");
}

/** Wait until THIS server listens: its own line saying so, then an answer. An answer alone could
 *  come from another server already on the port. */
async function waitUp(url: string, proc: ChildProcess, log: () => string, ms = 240_000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (proc.exitCode != null) throw new Error(`offline fst-serve exited (${proc.exitCode}):\n${log()}`);
    try {
      if (log().includes(`→ ${url}/`) && (await fetch(`${url}/edit-state`)).ok) return;
    } catch {
      /* not listening yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`offline fst-serve did not come up in ${ms}ms:\n${log()}`);
}

export const test = base.extend<{ fstReset: void }, { fstServer: { url: string }; bleeds: boolean; twins: boolean; damaged: boolean; sections: boolean }>({
  bleeds: [false, { scope: "worker", option: true }],
  twins: [false, { scope: "worker", option: true }],
  damaged: [false, { scope: "worker", option: true }],
  sections: [false, { scope: "worker", option: true }],
  fstServer: [
    async ({ bleeds, twins, damaged, sections }, use, workerInfo) => {
      const env = { ...process.env };
      delete env.NODE_OPTIONS; // the harness preload breaks child node processes
      delete env.FST_STATE_DIR; // the server makes its own temp dir under --offline
      // The fixture ships trimmed audio (test/fixtures/ui-edit/audio/, DVC); its decodes and
      // energy caches live apart from the live cache, which keys energy by asset guid.
      // FST_TEST_AUDIO_CACHE names another directory for them (a run that must not touch the shared one).
      env.STUDIO_AUDIO_CACHE =
        process.env.FST_TEST_AUDIO_CACHE ?? path.join(os.homedir(), ".cache", "studio", "descript", "audio-offline");
      const fixture = damaged ? writeDamagedFixture() : sections ? writeSectionsFixture() : twins ? writeTwinFixture() : bleeds ? writeBleedFixture() : FIXTURE;
      let out = "";
      const start = async (): Promise<{ proc: ChildProcess; url: string }> => {
        const port = BASE_PORT != null ? BASE_PORT + workerInfo.workerIndex : await freePort();
        out = "";
        const proc = spawn(
          "npx",
          ["tsx", "cli/fst-serve.ts", "--offline", fixture, "--comp", "ui-edit-fixture", "--allow-write",
            "--no-open", "--labels-dir", "test/fixtures/ui-edit/labels", "--port", String(port)],
          { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] },
        );
        const keep = (b: Buffer): void => {
          out = (out + b.toString()).slice(-20_000);
        };
        proc.stdout!.on("data", keep);
        proc.stderr!.on("data", keep);
        const url = `http://127.0.0.1:${port}`;
        try {
          await waitUp(url, proc, () => out);
        } catch (e) {
          await stop(proc);
          throw e;
        }
        return { proc, url };
      };
      const stop = async (proc: ChildProcess): Promise<void> => {
        if (proc.exitCode != null || proc.signalCode != null) return;
        proc.kill("SIGTERM");
        await new Promise((r) => proc.once("exit", r));
      };
      const { proc, url } = await start().catch((e: Error) => {
        // someone took the port between the look and the listen: one more try, on another
        if (BASE_PORT == null && /EADDRINUSE/.test(e.message)) return start();
        throw e;
      });
      try {
        // Warm it: the first lint decodes both tracks and computes their energy (tens of
        // seconds on a cold cache, with every worker doing it at once). Pay that here, inside
        // the worker fixture's budget, not inside the first test's reset.
        const warm = await fetch(`${url}/lint?comp=ui-edit-fixture`);
        if (!warm.ok) throw new Error(`offline fst-serve warm-up /lint: ${warm.status}\n${out}`);
        await use({ url });
      } finally {
        await stop(proc);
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

/** Back to the saved fixture, empty state, no injected failures. Costs nothing after a test that
 *  posted nothing: the server knows it has nothing to put back. */
export async function resetFixture(request: APIRequestContext): Promise<void> {
  const r = await request.post("/test/reset", { timeout: 60_000 });
  expect(r.ok(), `POST /test/reset: ${r.status()} ${await r.text()}`).toBeTruthy();
}

/** Make the offline backend fail on purpose (see LocalBackend.inject). */
export async function inject(
  request: APIRequestContext,
  i: InjectBody,
): Promise<void> {
  const r = await postBody(request, "/test/inject", i);
  expect(r.ok(), `POST /test/inject: ${r.status()}`).toBeTruthy();
}

export { expect };
