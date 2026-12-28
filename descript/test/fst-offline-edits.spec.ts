/**
 * fst-offline-edits.spec.ts — edits made with no connection, in the browser: they stay on the screen, wait in the
 * browser through a reload, and each is made once when the line is back (`--offline-edits`).
 *
 * What the queue does over every order of lost and doubled answers is test/outbox.test.ts; here it is only that
 * the page, IndexedDB, the service worker, the badge and the window are wired to it. Without the switch:
 * test/fst-offline-hooks.spec.ts.
 */
import type { APIRequestContext, Page } from "@playwright/test";
import { test, expect } from "./fst-offline-server.js";
import { COMP, SETTLE, postBody } from "./fst-e2e-helpers.js";

type FstWin = Window & typeof globalThis & { __fst(): { segs: { type: string; tauId?: string; sourceStart?: number; sourceEnd?: number; outEnd?: number }[] } };

const removeRow = (page: Page) => page.locator('#probbody tr[data-rule="tau-filler"][data-cat="free"]').first().getByRole("button", { name: /^Remove / });
const badge = (page: Page) => page.locator("#waiting");
const length = (page: Page): Promise<number> => page.evaluate(() => Math.max(...(window as FstWin).__fst().segs.map((s) => s.outEnd ?? 0)));
const SHOTS = process.env.FST_TEST_SHOTS;
const shot = async (page: Page, name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` }); };

async function openEditor(page: Page): Promise<void> {
  await page.goto("/");
  await ready(page);
  await page.locator("#typefilter .tierseg .segbtn", { hasText: "All" }).click();
}
const ready = (page: Page) => page.waitForFunction(() => typeof (window as FstWin).__fst === "function" && (window as FstWin).__fst().segs.length > 0);
/** How many edits are to be undone on the server, and how many changes it has had since the test began. */
let first = 0;
test.beforeEach(async ({ request }) => { first = 0; first = (await onServer(request)).seq; });
async function onServer(request: APIRequestContext): Promise<{ undo: number; seq: number }> {
  const st = await (await request.get("/edit-state?settled=1", { timeout: SETTLE })).json();
  return { undo: st.undo, seq: st.head.seq - first };
}
/** Cut out of the clip of the first free filler, by somebody else: from `from` before the filler's start, `len` long. */
async function theirCut(request: APIRequestContext, i: number, from: number, len: number): Promise<void> {
  const { issues } = (await (await request.get(`/lint?comp=${COMP}`, { timeout: SETTLE })).json()) as { issues: { rule: string; category?: string; resolved?: boolean; tauId: string; refId: string; seqStart?: number; srcStart?: number }[] };
  const f = issues.filter((r) => !r.resolved && r.rule === "tau-filler" && r.category === "free")[i];
  const s0 = (f.seqStart ?? f.srcStart ?? 0) - from;
  const r = await postBody(request, "/edit/cut", { comp: COMP, tauId: f.tauId, refId: f.refId, s0, s1: s0 + len }, { timeout: SETTLE });
  expect(r.ok(), await r.text()).toBeTruthy();
  await onServer(request);
}

test.use({ offlineEdits: true });

test("offline: the edit shows, waits through a reload, and is made once when the line is back", async ({ page, request, context }) => {
  await openEditor(page);
  await expect.poll(() => page.evaluate(async () => (await (await caches.open("fst-page")).keys()).length), { timeout: SETTLE }).toBe(2);
  const whole = await length(page);
  await context.setOffline(true);
  await expect(badge(page)).toHaveText("◌ offline");
  await removeRow(page).click();
  await expect.poll(() => length(page)).toBeLessThan(whole);
  await expect(badge(page)).toHaveText("◌ offline · 1");
  await removeRow(page).click();
  await expect(badge(page)).toHaveText("◌ offline · 2");
  await shot(page, "badge-offline");
  const cut = await length(page);
  // the timeline is copied into the browser a moment later
  await page.waitForFunction(() => (window as unknown as { __docCache: { writes: number } }).__docCache.writes > 0, undefined, { timeout: SETTLE });
  await page.reload();
  await ready(page);
  await expect.poll(() => length(page), "the page opens with the edits on it").toBeCloseTo(cut, 3);
  await expect(badge(page)).toHaveText("◌ offline · 2");
  expect((await onServer(request)).seq, "nothing came through").toBe(0);
  await context.setOffline(false);
  await expect(badge(page)).toBeHidden({ timeout: SETTLE });
  expect(await onServer(request)).toEqual({ undo: 2, seq: 2 });
  await expect.poll(() => length(page)).toBeCloseTo(cut, 3);
});

test("the page was kept without its script when the line went: it does not open as a page that never starts", async ({ page, context }) => {
  await openEditor(page);
  const kept = () => page.evaluate(async () => (await (await caches.open("fst-page")).keys()).length);
  await expect.poll(kept, { timeout: SETTLE }).toBe(2);
  await page.evaluate(async () => { await (await caches.open("fst-page")).delete("/app.js"); });
  await context.setOffline(true);
  await context.setOffline(false);
  await expect.poll(kept, { message: "kept again when the line is back", timeout: SETTLE }).toBe(2);
  await page.evaluate(async () => { await (await caches.open("fst-page")).delete("/app.js"); });
  await context.setOffline(true);
  await expect(page.reload()).rejects.toThrow(/ERR_/);
});

test("the tab is closed with an edit waiting: the next one opened sends it", async ({ page, request, context }) => {
  await openEditor(page);
  await context.setOffline(true);
  await expect(badge(page)).toHaveText("◌ offline");
  await removeRow(page).click();
  await expect(badge(page)).toHaveText("◌ offline · 1");
  await page.waitForTimeout(500); // it is on the disk a moment after it is on the screen
  await page.close(); // the browser ends the outage a moment before the page: now and then it still sends the edit itself
  await context.setOffline(false);
  const next = await context.newPage();
  await next.goto("/");
  await expect.poll(async () => (await onServer(request)).seq, { timeout: SETTLE }).toBe(1);
  await expect(badge(next)).toBeHidden({ timeout: SETTLE });
  await next.waitForTimeout(1_000);
  expect(await onServer(request), "once, whoever sent it").toEqual({ undo: 1, seq: 1 });
});

test("a row ignored with no connection is ignored when it is back; a spread is refused at once, and why", async ({ page, request, context }) => {
  await openEditor(page);
  const whole = await length(page);
  await context.setOffline(true);
  await expect(badge(page)).toHaveText("◌ offline");
  await page.locator("#probbody tr").getByRole("button", { name: /Spread/ }).first().click();
  await expect(page.locator("#hint")).toContainText("spread not made: there is no connection, and how much silence goes in is worked out from the labels, on the server");
  expect(await length(page)).toBe(whole);
  const ignored = async (): Promise<number> => (await (await request.get(`/lint?comp=${COMP}`, { timeout: SETTLE })).json()).issues.filter((r: { ignored?: boolean }) => r.ignored).length;
  const before = await ignored();
  await page.locator('#probbody tr[data-rule="tau-filler"][data-cat="free"]').first().getByRole("button", { name: "Ignore" }).click();
  await expect(badge(page)).toHaveText("◌ offline · 1");
  expect(await ignored()).toBe(before);
  await context.setOffline(false);
  await expect(badge(page)).toBeHidden({ timeout: SETTLE });
  await expect.poll(ignored, { timeout: SETTLE }).toBeGreaterThan(before);
  expect((await onServer(request)).seq).toBe(0);
});

test("undo and redo with no connection", async ({ page, request, context }) => {
  await openEditor(page);
  const whole = await length(page);
  await context.setOffline(true);
  await expect(badge(page)).toHaveText("◌ offline");
  await removeRow(page).click();
  await expect(badge(page)).toHaveText("◌ offline · 1");
  const cut = await length(page);
  await page.locator("#undoBtn").click();
  await expect.poll(() => length(page)).toBeCloseTo(whole, 6);
  await expect(badge(page)).toHaveText("◌ offline");
  await page.locator("#redoBtn").click();
  await expect.poll(() => length(page)).toBeCloseTo(cut, 6);
  await context.setOffline(false);
  await expect(badge(page)).toBeHidden({ timeout: SETTLE });
  expect(await onServer(request)).toEqual({ undo: 1, seq: 1 });
});

test("an answer that is lost is asked for: the edit stays, and is made once", async ({ page, request }) => {
  await openEditor(page);
  const whole = await length(page);
  let lost = 0;
  await page.route("**/edit/cut", async (route) => {
    if (lost++ > 0) return route.continue();
    await route.fetch();
    await route.abort();
  });
  await removeRow(page).click();
  await expect(badge(page)).toHaveText("◌ offline · 1");
  expect(await length(page)).toBeLessThan(whole);
  await expect(badge(page)).toBeHidden({ timeout: SETTLE });
  expect(lost).toBeGreaterThan(1);
  expect(await onServer(request)).toEqual({ undo: 1, seq: 1 });
  expect(await length(page)).toBeLessThan(whole);
});

test("somebody else edits meanwhile: ours goes to its own words", async ({ page, request, context }) => {
  await openEditor(page);
  await context.setOffline(true);
  await expect(badge(page)).toHaveText("◌ offline");
  await removeRow(page).click();
  await expect(badge(page)).toHaveText("◌ offline · 1");
  await theirCut(request, 1, 0, 0.1);
  await context.setOffline(false);
  await expect(badge(page)).toBeHidden({ timeout: SETTLE });
  expect((await onServer(request)).seq).toBe(2);
  await expect(page.locator("#waitbox")).toHaveCount(0);
});

test("one with no place any more is asked about: where it was, why, and drop it", async ({ page, request, context }) => {
  await openEditor(page);
  await context.setOffline(true);
  await expect(badge(page)).toHaveText("◌ offline");
  await removeRow(page).click();
  await expect(badge(page)).toHaveText("◌ offline · 1");
  await theirCut(request, 0, 0.1, 0.2);
  await context.setOffline(false);
  const box = page.locator("#waitbox");
  await expect(box).toBeVisible({ timeout: SETTLE });
  await expect(box).toContainText("1 edit could not be put in");
  await expect(box).toContainText("part of it is already taken out");
  await expect(badge(page)).toHaveText("⚠ 1");
  await shot(page, "conflict-window");
  expect((await onServer(request)).seq, "only theirs").toBe(1);
  await box.getByRole("button", { name: "go there" }).click();
  await expect(box).toHaveCount(0);
  await badge(page).click();
  await page.locator("#waitbox").getByRole("button", { name: "drop it" }).click();
  await expect(page.locator("#waitbox")).toHaveCount(0);
  await expect(badge(page)).toBeHidden();
  await page.reload();
  await ready(page);
  await expect(badge(page)).toBeHidden();
});
