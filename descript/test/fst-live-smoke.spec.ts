/**
 * fst-live-smoke.spec.ts — the few FST checks that must reach real Descript.
 *
 * Everything else runs offline (playwright.config.ts). These prove the parts offline mode
 * stands in for: an edit really commits to the Descript fixture project, a re-fetch
 * from Descript sees it, and undo commits the reversal. Run on demand, not on every change:
 *
 *   just test-fst-live        (npx playwright test -c playwright.live.config.ts)
 *
 * The fixture project is one you import into your own account and name in
 * DESCRIPT_FIXTURE_PROJECT (see playwright.live.config.ts); with it unset the suite skips.
 *
 * The fixture project drifts when a run dies mid-edit. Rather than stop with "reset it", this
 * suite checks for drift first and resets the project itself (cli/reset-fixture.ts — one
 * in-place commit back to test/fixtures/ui-edit/document.json.gz), and resets again at the end
 * if anything it wrote is still standing.
 */

import { test, expect, type APIRequestContext } from "@playwright/test";
import { execFileSync } from "node:child_process";
import * as path from "node:path";
import { asTrackName, trackByName } from "../lib/id-types.js";
import { postBody } from "./fst-e2e-helpers.js";

const COMP = "ui-edit-fixture";
const SETTLE = 120_000;
const ROOT = path.join(__dirname, "..");

type Row = {
  rule: string;
  redact?: boolean;
  category?: string;
  speaker?: string;
  srcStart?: number;
  srcEnd?: number;
  resolved?: boolean;
};

async function openRows(request: APIRequestContext): Promise<Row[]> {
  const d = await (await request.get(`/lint?comp=${COMP}`, { timeout: SETTLE })).json();
  return (d.issues as Row[]).filter((i) => !i.resolved);
}
const bleeds = async (request: APIRequestContext) =>
  (await openRows(request)).filter((i) => i.rule === "tau-cut-sound").length;
const freeFillers = async (request: APIRequestContext) =>
  (await openRows(request)).filter((i) => i.rule === "tau-filler" && i.category === "free").length;
async function settle(request: APIRequestContext): Promise<{ last?: { ok?: boolean; error?: string } | null }> {
  return (await request.get("/edit-state?settled=1", { timeout: SETTLE })).json();
}
/** Re-fetch the project from Descript — what the server shows afterwards is the live head. */
async function reloadFromDescript(request: APIRequestContext): Promise<void> {
  expect((await request.post("/reload", { timeout: SETTLE })).ok(), "re-fetch from Descript").toBeTruthy();
}

/** The fixture project back to canonical, then the server re-fetches it. */
async function resetLiveFixture(request: APIRequestContext): Promise<void> {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  execFileSync("npx", ["tsx", "cli/reset-fixture.ts"], { cwd: ROOT, env, stdio: "inherit", timeout: 180_000 });
  await reloadFromDescript(request);
}

test.describe.serial("FST live smoke — real Descript", () => {
  test.skip(
    !process.env.DESCRIPT_FIXTURE_PROJECT,
    "DESCRIPT_FIXTURE_PROJECT is not set — no live fixture project to run against",
  );

  test.beforeAll(async ({ request }) => {
    if ((await bleeds(request)) !== 2 || (await freeFillers(request)) !== 3) {
      console.log("fixture project drifted — resetting it before the smoke run");
      await resetLiveFixture(request);
    }
    expect(await bleeds(request), "fixture has 2 cuts through the other speaker's word").toBe(2);
    expect(await freeFillers(request), "fixture has 3 free fillers").toBe(3);
  });

  test.afterAll(async ({ request }) => {
    await settle(request).catch(() => {});
    await reloadFromDescript(request).catch(() => {});
    if ((await bleeds(request)) !== 2 || (await freeFillers(request)) !== 3) {
      console.log("smoke run left an edit standing — resetting the fixture project");
      await resetLiveFixture(request);
    }
  });

  test("an edit commits to Descript, and its undo commits the reversal", async ({ request }) => {
    const b = (await openRows(request)).find((i) => i.rule === "tau-cut-sound")!;
    expect(
      (
        await postBody(request, "/edit/redact", { clock: "track", track: trackByName(asTrackName(b.speaker!)), s0: b.srcStart!, s1: b.srcEnd! }, { timeout: SETTLE })
      ).ok(),
    ).toBeTruthy();
    expect((await settle(request)).last?.ok, "the redact saved to Descript").not.toBe(false);
    await reloadFromDescript(request);
    expect(await bleeds(request), "a fresh fetch from Descript has the redact").toBe(1);

    expect((await postBody(request, "/undo", {}, { timeout: SETTLE })).ok()).toBeTruthy();
    expect((await settle(request)).last?.ok, "the undo saved to Descript").not.toBe(false);
    await reloadFromDescript(request);
    expect(await bleeds(request), "a fresh fetch from Descript has the undo").toBe(2);
  });

  test("the editor page loads the live project and its findings", async ({ page }) => {
    await page.goto("/");
    await page.waitForFunction(() => {
      const w = window as unknown as { __fst?: () => { segs: unknown[] } };
      return typeof w.__fst === "function" && w.__fst().segs.length > 0;
    });
    await page.locator("#typefilter .tierseg .segbtn", { hasText: "All" }).click();
    await expect(page.locator('#probbody tr[data-rule="tau-filler"]').first()).toBeVisible();
  });
});
