/**
 * fst-offline-hooks.spec.ts — the editor when Descript misbehaves.
 *
 * A live project can't be made to fail on demand, so these paths used to be checked by hand or
 * not at all. The offline backend can (POST /test/inject → LocalBackend.inject):
 *   - a save fails          → the edit is rolled back and the hint says so
 *   - a save loses the race → rolled back, and the blocking "changed in Descript" modal
 *   - an edit makes a document the app would refuse → rolled back, never sent
 *   - the head moves        → the head poll notices and raises the same modal
 *   - saves are slow        → edits still apply at once, in order; the durable barrier waits
 *
 * Plan: docs/fst-offline-plan.md (step 9).
 */

import type { Page } from "@playwright/test";
import { test, expect, inject } from "./fst-offline-server.js";
import { asTrackName, trackByName } from "../lib/id-types.js";
import { COMP, SETTLE, getLintRows, freeFillers, postBody } from "./fst-e2e-helpers.js";

test.use({ offlineEdits: false }); // what a failure does to an edit that is not kept

type FstWin = Window & typeof globalThis & { __optimisticStats: Record<string, number>; __fst(): { segs: unknown[] } };

async function openEditor(page: Page): Promise<void> {
  await page.goto("/");
  await page.waitForFunction(() => typeof (window as FstWin).__fst === "function" && (window as FstWin).__fst().segs.length > 0);
  await page.locator("#typefilter .tierseg .segbtn", { hasText: "All" }).click();
}

/** Click Remove on the first free filler and wait for the request to go out. */
async function removeFreeFiller(page: Page): Promise<void> {
  const cut = page.waitForResponse((r) => r.url().includes("/edit/cut"));
  await page.locator('#probbody tr[data-rule="tau-filler"][data-cat="free"]').first().getByRole("button", { name: /^Remove / }).click();
  await cut;
}

test.describe("FST under backend failures (offline injection)", () => {
  test("a failed save rolls the edit back and says so — no modal", async ({ page, request }) => {
    await openEditor(page);
    await inject(request, { failPersists: 1 });
    await removeFreeFiller(page);
    await expect(page.locator("#hint"), "the failure is reported").toContainText(/save to Descript failed/, { timeout: SETTLE });
    await expect.poll(async () => freeFillers(await getLintRows(request)).length, { timeout: SETTLE }).toBe(3);
    const st = await (await request.get("/edit-state?settled=1", { timeout: SETTLE })).json();
    expect(st.last?.ok, "edit-state reports the failed write").toBe(false);
    expect(st.undo, "the abandoned lineage leaves nothing to undo").toBe(0);
    await expect(page.locator("#foreignhead"), "a plain failure is not a foreign head").toHaveCount(0);
  });

  test("an edit the app would refuse is rolled back; the hint says so with a glyph, and in full on hover", async ({ page, request }) => {
    await openEditor(page);
    await inject(request, { breakSaves: 1 });
    await removeFreeFiller(page);
    const hint = page.locator("#hint");
    await expect(hint).toContainText(/^⚠ edit undone: Descript would refuse the project · clip at \d+:\d\d/, { timeout: SETTLE });
    await expect(hint).toHaveAttribute("title", /^The Descript app would open.*\n.*text\[\d+\].* vs align\[\d+\]/s);
    await expect.poll(async () => freeFillers(await getLintRows(request)).length, { timeout: SETTLE }).toBe(3);
    await expect(page.locator("body"), "the next edit is allowed").not.toHaveClass(/frozen/);
  });

  test("a lost race (stale base) rolls back AND blocks with the changed-in-Descript modal", async ({ page, request }) => {
    await openEditor(page);
    await inject(request, { rejectPersists: 1 });
    await removeFreeFiller(page);
    await expect(page.locator("#foreignhead"), "the modal blocks further editing").toBeVisible({ timeout: SETTLE });
    await expect.poll(async () => freeFillers(await getLintRows(request)).length, { timeout: SETTLE }).toBe(3);
  });

  test("an external save (the head moves) raises the modal without any edit of ours", async ({ page, request }) => {
    await openEditor(page);
    await inject(request, { moveHead: true }); // also runs the head poll now
    await expect(page.locator("#foreignhead")).toBeVisible({ timeout: SETTLE });
  });

  test("slow saves: edits still apply at once and in order; ?settled=1 waits for the last save", async ({ request }) => {
    await inject(request, { persistDelayMs: 3_000 });
    const rows = (await (await request.get(`/lint?comp=${COMP}`)).json()).issues as {
      rule: string; redact?: boolean; category?: string; speaker?: string; srcStart?: number; srcEnd?: number;
      seqStart?: number; seqEnd?: number; tauId?: string; refId?: string; resolved?: boolean }[];
    // a cut through a sound to redact over: the fixture has no mute row (each of its two cuts has a
    // spread on offer instead, fst-server-api.test.ts), so the redact is over the row's own span
    const loudCut = (r: { resolved?: boolean; rule: string }) => !r.resolved && r.rule === "tau-cut-sound";
    const bleed = rows.find(loudCut)!;
    const filler = rows.find((i) => !i.resolved && i.rule === "tau-filler" && i.category === "free")!;
    const t0 = Date.now();
    // The second POST queues behind the first edit's apply + relint (not its save) — seconds,
    // more on a busy machine, so the request gets the settle budget, not the 20s default.
    expect((await postBody(request, "/edit/redact", { clock: "track", track: trackByName(asTrackName(bleed.speaker!)), s0: bleed.srcStart!, s1: bleed.srcEnd! }, { timeout: SETTLE })).ok()).toBeTruthy();
    expect((await postBody(request, "/edit/cut",
      { comp: COMP, tauId: filler.tauId, refId: filler.refId, s0: filler.seqStart ?? filler.srcStart!, s1: filler.seqEnd ?? filler.srcEnd! },
      { timeout: SETTLE })).ok()).toBeTruthy();
    // both applied in memory without waiting for the saves (relint lands on its own clock, so poll)
    await expect.poll(async () => { const l = await getLintRows(request); return [l.filter(loudCut).length, freeFillers(l).length]; },
      { timeout: SETTLE }).toEqual([1, 2]);
    const applied = Date.now() - t0;
    // the durable barrier waits for both saves, in order
    const st = await (await request.get("/edit-state?settled=1", { timeout: SETTLE })).json();
    const settled = Date.now() - t0;
    expect(st.last?.ok, "both saves landed").not.toBe(false);
    expect(settled, `settled (${settled}ms) waited for two serial 3s saves; applied at ${applied}ms`).toBeGreaterThanOrEqual(6_000);
    expect(st.avail?.undo, "both edits are undoable").toBe(true);
  });

  test("an answer that is lost on the way is asked for by the edit's name: nothing is taken back", async ({ page, request }) => {
    await openEditor(page);
    const { head } = await (await request.get("/edit-state")).json();
    let asked = 0;
    await page.route("**/edit/cut", async (route) => {
      if (asked++ > 0) return route.continue();
      await route.fetch();
      await route.abort();
    });
    await page.locator('#probbody tr[data-rule="tau-filler"][data-cat="free"]').first().getByRole("button", { name: /^Remove / }).click();
    await expect.poll(() => asked, { timeout: SETTLE }).toBe(2);
    await expect.poll(() => page.evaluate(() => (window as FstWin).__optimisticStats.match), { timeout: SETTLE }).toBe(1);
    const st = await (await request.get("/edit-state?settled=1", { timeout: SETTLE })).json();
    expect([st.undo, st.head.seq - head.seq], "made once").toEqual([1, 1]);
    expect(await page.evaluate(() => (window as FstWin).__optimisticStats.dropped)).toBe(0);
    await expect(page.locator("#waiting"), "no edit waits without --offline-edits").toHaveCount(0);
  });
});
