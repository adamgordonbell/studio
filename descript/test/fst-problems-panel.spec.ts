/**
 * fst-problems-panel.spec.ts — what the Problems panel shows and offers, row by row.
 *
 * Offline server (test/fst-offline-server.ts). A test that needs a row or a failure the
 * fixture doesn't have rewrites the /lint response on its way to the page (`page.route`): the
 * panel is what is under test here, not the rules.
 */

import type { Page } from "@playwright/test";
import { test, expect } from "./fst-offline-server.js";
import { PROJECT, SETTLE, nextBody, postBody, sentBody } from "./fst-e2e-helpers.js";
import type { RouteBody } from "../lib/fst/routes.js";

type FstWin = Window & typeof globalThis & { __fst(): { segs: unknown[] } };

const ROWS = "#probbody tr";

/** Serve these findings as the whole /lint, whatever the server would say. */
async function serveRows(page: Page, issues: Record<string, unknown>[]): Promise<void> {
  await page.route("**/lint?*", (r) => r.fulfill({ json: { issues, ignored: 0, questions: [] } }));
}

/** A finding on adam inside the fixture's first clip (5 s in), as /lint would send it. */
const finding = (rule: string, more: Record<string, unknown> = {}): Record<string, unknown> => ({
  rule, severity: "warning", tier: "check", message: rule + " row", speaker: "adam",
  compTime: 5, compTimeEnd: 5.5, srcStart: 5665, srcEnd: 5665.5, spanClock: "seq", ...more,
});

/** Open the editor with every open finding listed. */
async function openPanel(page: Page): Promise<void> {
  await page.goto("/");
  await page.waitForFunction(() => typeof (window as FstWin).__fst === "function" && (window as FstWin).__fst().segs.length > 0);
  await page.locator("#typefilter .tierseg .segbtn", { hasText: "All" }).click({ timeout: SETTLE });
}

test.describe("a /lint that fails", () => {
  /** Redraw the composition at another fold threshold: it asks for /lint again. */
  const reload = (page: Page) => page.locator(".thr:not(.on)").first().click();

  test("keeps the rows, dimmed, under an error badge with the reason; the next good load clears both", async ({ page, request }) => {
    await openPanel(page);
    await expect(page.locator(ROWS).first()).toBeVisible();
    const before = await page.locator(ROWS).count();
    const badge = page.locator("#linterr");
    await expect(badge).toHaveCount(0);

    // the server's own failure: a question set on disk that /lint cannot read
    await request.post("/test/questions", { data: { set: "broken", marks: [{ id: "a", text: "about nothing" }] } });
    await reload(page);
    await expect(badge, "a server error is said, not read as no problems").toBeVisible();
    await expect(badge).toHaveAttribute("title", /item "a" needs a "finding"/);
    await expect(page.locator(ROWS)).toHaveCount(before);
    await expect(page.locator("#probbody")).toHaveCSS("opacity", "0.45");

    expect((await postBody(request, "/marks/clear", { set: "broken", projectId: PROJECT })).ok()).toBeTruthy();
    await reload(page);
    await expect(badge).toHaveCount(0);
    await expect(page.locator("#probbody")).toHaveCSS("opacity", "1");
    await expect(page.locator(ROWS)).toHaveCount(before);

    await page.route("**/lint?*", (r) => r.abort());
    await reload(page);
    await expect(badge, "so is a server that does not answer").toBeVisible();
    await expect(page.locator(ROWS)).toHaveCount(before);
  });
});

test("a badge counts the rules that did not look, and says why; a lint where all looked has none", async ({ page }) => {
  const badge = page.locator("#lintnotrun");
  await page.route("**/lint?*", (r) => r.fulfill({ json: { issues: [], ignored: 0, questions: [], notRun: ["not run: tau-filler: no usable word labels", "not run: tau-cut-sound: no usable word labels"] } }));
  await openPanel(page);
  await expect(badge).toHaveText("⊘ 2 not run");
  await expect(badge).toHaveAttribute("title", /does not mean clean\n\nnot run: tau-filler: no usable word labels/);
  await page.unroute("**/lint?*");
  await serveRows(page, []);
  await page.locator(".thr:not(.on)").first().click();
  await expect(badge).toHaveCount(0);
});

test("a silence already trimmed offers no Trim", async ({ page }) => {
  await serveRows(page, [
    finding("tau-silence", { savedS: 0.3 }),
    finding("tau-silence", { savedS: 0.3, srcStart: 5667, srcEnd: 5667.5, resolved: true, resolvedOp: "edit silence" }),
  ]);
  await openPanel(page);
  await expect(page.locator(ROWS).getByRole("button", { name: /^Trim/ })).toHaveCount(1);
  await page.locator("#doneView").click();
  await expect(page.locator('#probbody tr[data-state="done"]')).toHaveCount(1);
  await expect(page.locator(ROWS).getByRole("button", { name: /^Trim/ })).toHaveCount(0);
});

test("an overlap's category is its badge, its chip and its tier; crosstalk and continuer are one rule", async ({ page }) => {
  const over = (category: string, at: number, tier: string) => finding("tau-crosstalk", { category, tier, srcStart: at, srcEnd: at + 0.3, mutes: [], spreads: [] });
  await serveRows(page, [over("crosstalk", 5665, "fix"), over("continuer", 5667, "check")]);
  await openPanel(page);
  await expect(page.locator(ROWS).locator(".tdtag")).toHaveText(["⇄ crosstalk", "◗ continuer"]);
  await page.locator("#typefilter .chip", { hasText: "◗ continuer" }).click();
  await expect(page.locator(ROWS)).toHaveCount(1);
  await expect(page.locator(ROWS)).toHaveAttribute("data-cat", "continuer");
});

test("a queued write the server refuses says why, and never ends on its success message", async ({ page, request }) => {
  await serveRows(page, [
    finding("tau-crosstalk", { mutes: [], spreads: [{ first: "adam", second: "don", d: 0.3 }] }),
    finding("tau-filler", { category: "free", text: "um", spanClock: "track", srcStart: 5667, srcEnd: 5667.3, seqStart: 5667, seqEnd: 5667.3 }),
    finding("tau-silence", { srcStart: 5668, srcEnd: 5668.5, resolved: true, resolvedOp: "trim-silence", entryId: "row", revert: { ok: true } }),
  ]);
  // The panel's own requests, each asking for something the server can't do.
  const spoil = <P extends "/edit/spread" | "/edit/remove-pool" | "/edit/revert">(path: P, by: Partial<RouteBody<P>>) =>
    page.route("**" + path, (r) => r.continue({ postData: JSON.stringify(Object.assign({}, sentBody(r.request(), path), by)) }));
  await spoil("/edit/spread", { second: "nobody" });
  await spoil("/edit/remove-pool", { comp: "no-such-comp" });
  await spoil("/edit/revert", { id: "no-such-row" });
  await openPanel(page);
  const hint = page.locator("#hint");
  const refused = async (name: string): Promise<void> => {
    await expect(hint).toContainText(`${name} refused: `, { timeout: SETTLE });
    const last = ((await (await request.get("/edit-state")).json()) as { last: { ok: boolean; error: string } }).last;
    expect(last.ok).toBe(false);
    await page.waitForTimeout(1000);   // the refresh behind it has landed too
    await expect(hint, "the reason stays up").toHaveText(`${name} refused: ${last.error}`);
  };

  await page.getByRole("button", { name: "adam ⇄ don" }).click();
  await refused("spread");

  await page.locator("#typefilter .chip", { hasText: "filler·auto" }).click();
  await page.locator("#removeAllBtn").click();
  await page.locator("#removeAllBtn").click();
  // a composition the project does not have is refused on the request, before the queue
  const unknown = 'remove-pool failed: composition "no-such-comp" not found';
  await expect(hint).toContainText(unknown, { timeout: SETTLE });
  await page.waitForTimeout(1000);
  await expect(hint, "the reason stays up").toContainText(unknown);

  await page.locator("#doneView").click();
  await page.getByRole("button", { name: "↩ revert" }).click();
  await refused("revert");
});

test.describe("keys on the armed row", () => {
  // one of each kind of row, a few hundred ms apart in the fixture's first clip
  const at = (k: number) => ({ compTime: 2 + k * 0.7, compTimeEnd: 2.3 + k * 0.7, srcStart: 5662 + k * 0.7, srcEnd: 5662.3 + k * 0.7 });
  const filler = (k: number, more: object = {}) =>
    finding("tau-filler", { ...at(k), category: "free", text: "um" + k, spanClock: "track", seqStart: at(k).srcStart, seqEnd: at(k).srcEnd, ...more });
  const ROW = {
    filler: filler(0),
    sliver: finding("tau-suspect-sliver", { ...at(1), tauId: "1c3626e0-0000", durationS: 0.05 }),
    silence: finding("tau-silence", { ...at(2), savedS: 0.2 }),
    crosstalk: finding("tau-crosstalk", { ...at(3), mutes: [{ speaker: "adam", s0: 5664, s1: 5664.3 }], spreads: [{ first: "adam", second: "don", d: 0.3 }] }),
    seam: finding("tau-cut-sound", { ...at(4), tauId: "1c3626e0-0000", seamGap: 0.1, seamEdge: "end", seamFrom: 5669.65, seamTo: 5669.75 }),
    plain: finding("tau-suspect-seam", at(5)),
  };
  const arm = (page: Page, n: number) => page.locator(ROWS).nth(n).locator("td").first().click();

  test("x dismisses the finding on every kind of row and edits nothing", async ({ page }) => {
    await serveRows(page, Object.values(ROW));
    // the rows are made up: nothing of them is to be stored
    await page.route("**/ignore", (r) => r.fulfill({ json: { ok: true, ignored: 1 } }));
    const edits: string[] = [];
    page.on("request", (r) => { if (r.url().includes("/edit/")) edits.push(r.url()); });
    await openPanel(page);
    for (const f of Object.values(ROW)) {
      await arm(page, 0);   // the row before it has moved to Done
      const sent = nextBody(page, "/ignore");
      await page.keyboard.press("x");
      expect(await sent).toMatchObject({ rule: f.rule, s0: f.srcStart });
      await expect(page.locator(`#probbody tr.jump[data-rule="${f.rule as string}"]`)).toHaveCount(0);
    }
    expect(edits).toEqual([]);
  });

  test("f does the row's first button, named in the keys panel; a choice between speakers has none", async ({ page }) => {
    await serveRows(page, [ROW.silence, ROW.crosstalk]);
    await openPanel(page);
    const fKey = page.locator("#keylist .krow").filter({ has: page.locator("kbd", { hasText: /^f$/ }) });
    await expect(fKey).toHaveClass(/koff/);
    await arm(page, 1);
    await expect(fKey, "crosstalk: hear it and pick").toHaveClass(/koff/);
    await arm(page, 0);
    await expect(fKey).toContainText("Trim −0.20s");
    const sent = page.waitForRequest((r) => r.url().includes("/edit/"));
    let n = 0;
    page.on("request", (r) => { if (r.url().includes("/edit/trim-silence")) n++; });
    await page.keyboard.press("f");
    await page.keyboard.press("f");
    expect((await sent).url()).toContain("/edit/trim-silence");
    await page.waitForTimeout(300);
    expect(n, "a second press while it is on its way sends nothing").toBe(1);
  });

  test("a resolved row takes no edit from a key", async ({ page }) => {
    await serveRows(page, [filler(0, { resolved: true, resolvedOp: "cut" })]);
    await openPanel(page);
    await page.locator("#doneView").click();
    let sent = false;
    page.on("request", (r) => { if (r.method() === "POST" && /\/edit\/|\/ignore/.test(r.url())) sent = true; });
    await arm(page, 0);
    for (const k of ["f", "m", "x"]) await page.keyboard.press(k);
    await page.waitForTimeout(400);
    expect(sent).toBe(false);
    await expect(page.locator(ROWS).locator("button.redactact")).toHaveCount(0);
  });
});
