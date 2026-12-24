/**
 * fst-repair.spec.ts — a project that has damage which stops every save (two clips of one id) says so when it
 * is opened, and its Repair button gets saves going again. What the server does is test/fst-mend.test.ts's.
 */
import { test, expect } from "./fst-offline-server.js";
import { SETTLE, freeFillers, getLintRows } from "./fst-e2e-helpers.js";

type FstWin = Window & typeof globalThis & { __fst(): { segs: unknown[] } };

test.use({ damaged: true });

test("the notice is there on opening, says what Repair will do, and goes with it; undo brings it back", async ({ page, request }) => {
  await page.goto("/");
  await page.waitForFunction(() => typeof (window as FstWin).__fst === "function" && (window as FstWin).__fst().segs.length > 0);
  const bar = page.locator("#mergewarn"), note = bar.locator("div", { hasText: /stops? saving/ }), hint = page.locator("#hint");
  await expect(note).toHaveText(/^⚠\d+ problems? that stops? savingRepair$/);
  await expect(note).toHaveAttribute("title", /^Repair: 1 clip that shared an id given one of its own.*\nIt is one write: undo takes it back\.$/);

  await note.getByRole("button", { name: "Repair" }).click();
  await expect(hint).toContainText(/^repaired: 1 clip that shared an id.* — one undo$/, { timeout: SETTLE });
  await expect(note).toHaveCount(0);

  await page.locator("#typefilter .tierseg .segbtn", { hasText: "All" }).click();
  const before = freeFillers(await getLintRows(request)).length;
  await page.locator('#probbody tr[data-rule="tau-filler"][data-cat="free"]').first().getByRole("button", { name: /^Remove / }).click();
  await expect.poll(async () => freeFillers(await getLintRows(request)).length, { timeout: SETTLE }).toBe(before - 1);
  const state = async () => (await (await request.get("/edit-state?settled=1", { timeout: SETTLE })).json()) as { last: { ok: boolean }; avail: { undo: boolean } };
  expect((await state()).last.ok, "the edit is saved").toBe(true);

  await page.locator("#undoBtn").click();
  await expect.poll(async () => freeFillers(await getLintRows(request)).length, { timeout: SETTLE }).toBe(before);
  await state();
  await expect(note).toHaveCount(0);
  await page.locator("#undoBtn").click();
  await expect(note, "the repair is undone, and the damage is back").toBeVisible({ timeout: SETTLE });
  expect((await state()).last.ok).toBe(true);
});
