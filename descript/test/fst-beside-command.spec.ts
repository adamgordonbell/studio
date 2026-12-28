/**
 * fst-beside-command.spec.ts — the editor open in a browser while a command edits the same project through the
 * server: the page follows, ⌘Z passes the command's edits over, and History shows them as one line that is taken
 * back, and put back, whole. Which rows make a line is test/history-lines.test.ts; whose edit a key takes,
 * test/undo-by-maker.test.ts.
 */
import type { APIRequestContext, Page } from "@playwright/test";
import { test, expect } from "./fst-offline-server.js";
import { COMP, PROJECT, SETTLE, editState, postBody } from "./fst-e2e-helpers.js";

type FstWin = Window & typeof globalThis & { __fst(): { segs: unknown[]; total: number } };

const head = async (r: APIRequestContext): Promise<string> => ((await editState(r)) as unknown as { head: { hash: string } }).head.hash;
const total = (page: Page): Promise<number> => page.evaluate(() => (window as FstWin).__fst().total);
async function open(page: Page): Promise<void> {
  await page.goto(`/#project=${PROJECT}&comp=${COMP}`);
  await page.waitForFunction(() => typeof (window as FstWin).__fst === "function" && (window as FstWin).__fst().segs.length > 0);
}
/** Cut stretches of composition time, as the page does or as one command does, each on the timeline the one before left. */
async function cut(request: APIRequestContext, at: number[], command?: string): Promise<void> {
  for (const t0 of at) {
    const r = await postBody(request, "/edit/delete-range", { kind: "comp", comp: COMP, t0, t1: t0 + 0.5, ...(command ? { maker: { command, run: "one-run" } } : {}) });
    expect(r.ok(), await r.text()).toBeTruthy();
  }
}
const run = (page: Page) => page.locator("#probbody tr.run");

test("a command edits while the page is open: ⌘Z does not take it back, its line in History does", async ({ page, request }) => {
  await open(page);
  const long = await total(page);
  await cut(request, [40]); // the editor's
  const mine = await head(request);
  await cut(request, [10, 20, 30], "edge");
  const full = await head(request);
  await expect.poll(() => total(page), { message: "the page follows", timeout: SETTLE }).toBeCloseTo(long - 2, 1);

  await page.keyboard.press("Meta+z");
  await expect.poll(() => total(page), { message: "⌘Z took the editor's cut, under the command's" }).toBeCloseTo(long - 1.5, 1);
  await expect(page.locator("#undoBtn"), "and there is no more of the editor's to undo").toBeDisabled();
  await page.keyboard.press("Meta+Shift+z");
  await expect.poll(() => head(request)).toBe(full);

  await page.locator("#historyChip").click();
  await expect(run(page)).toHaveCount(1, { timeout: SETTLE });
  await expect(run(page).locator(".bytag")).toHaveText("› edge ×3");
  await run(page).click();
  await expect(page.locator("#probbody tr.inrun")).toHaveCount(3);
  await expect(page.locator("#probbody tr.inrun button", { hasText: "↩ revert" })).toHaveCount(3);
  await run(page).click();
  await expect(page.locator("#probbody tr.inrun")).toHaveCount(0);

  await run(page).locator("button", { hasText: "↩ revert all" }).click();
  await expect.poll(() => head(request), { timeout: SETTLE }).toBe(mine);
  await expect.poll(() => total(page)).toBeCloseTo(long - 0.5, 1);
  await expect(run(page).first().locator(".bytag").first(), "the undo is a line of its own").toHaveText("↩ edge ×3", { timeout: SETTLE });
  await expect(run(page).last().locator(".undone")).toHaveText("↩ 3/3");

  await run(page).first().locator("button", { hasText: "↩ revert all" }).click();
  await expect.poll(() => head(request), { message: "taken back in its turn", timeout: SETTLE }).toBe(full);
  await expect(run(page)).toHaveCount(3, { timeout: SETTLE });
  await page.keyboard.press("Meta+z"); // ↩ was pressed here, so it is the editor's
  await expect.poll(() => head(request)).toBe(mine);
});
