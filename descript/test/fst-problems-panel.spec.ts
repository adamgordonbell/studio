/**
 * fst-problems-panel.spec.ts — what the Problems panel shows and offers, row by row.
 *
 * Offline server (test/fst-offline-server.ts). A test that needs a row or a failure the
 * fixture doesn't have rewrites the /lint response on its way to the page (`page.route`): the
 * panel is what is under test here, not the rules.
 */

import type { Page } from "@playwright/test";
import { test, expect } from "./fst-offline-server.js";
import { SETTLE } from "./fst-e2e-helpers.js";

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

  test("keeps the rows, dimmed, under an error badge with the reason; the next good load clears both", async ({ page }) => {
    await openPanel(page);
    await expect(page.locator(ROWS).first()).toBeVisible();
    const before = await page.locator(ROWS).count();
    const badge = page.locator("#linterr");
    await expect(badge).toHaveCount(0);

    await page.route("**/lint?*", (r) => r.fulfill({ status: 500, contentType: "application/json", body: '{"error":"no labels for adam"}' }));
    await reload(page);
    await expect(badge, "a server error is said, not read as no problems").toBeVisible();
    await expect(badge).toHaveAttribute("title", /no labels for adam/);
    await expect(page.locator(ROWS)).toHaveCount(before);
    await expect(page.locator("#probbody")).toHaveCSS("opacity", "0.45");

    await page.unroute("**/lint?*");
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
