/**
 * fst-questions.spec.ts — questions in the Problems panel (lib/fst/marks.ts, docs/questions.md).
 *
 * An agent asks about a lint finding; the owner answers ON that finding's row with checkbox
 * chips that only record (no edit), the answer survives a reload, the "?" chip filters the
 * panel down to asked rows, a point question gets a row of its own, the digit keys answer the
 * current row, `#…&q=<set>` opens the question view, and clearing the set leaves the rows as
 * they were. Offline server (test/fst-offline-server.ts); the set is written through the
 * /test/questions hook, what `descript questions add` does against the real state dir.
 */

import type { APIRequestContext, Page } from "@playwright/test";
import { test, expect } from "./fst-offline-server.js";
import { COMP, SETTLE, getLintRows } from "./fst-e2e-helpers.js";

type FstWin = Window & typeof globalThis & { __fst(): { segs: unknown[] } };

const SET = "qs";
const CUT = 'tr[data-rule="tau-cut-sound"][data-q~="qs/a"]';
const POINT = 'tr[data-rule="mark-qs"]';

async function writeSet(request: APIRequestContext): Promise<void> {
  const d = (await (await request.get(`/lint?comp=${COMP}`, { timeout: SETTLE })).json()) as { issues: { rule: string; speaker?: string; srcStart?: number; srcEnd?: number; resolved?: boolean }[] };
  const cut = d.issues.find((r) => r.rule === "tau-cut-sound" && r.speaker === "adam" && !r.resolved);
  expect(cut, "the fixture has a cut-sound row on adam").toBeTruthy();
  const r = await request.post("/test/questions", {
    data: {
      set: SET,
      title: "Cuts",
      ask: "what to do with each cut",
      marks: [
        { id: "a", finding: { rule: "tau-cut-sound", speaker: "adam", s0: cut!.srcStart, s1: cut!.srcEnd }, text: "the adam cut", choices: ["spread", "ignore", "move to phrase boundary"] },
        { id: "b", track: "don", start: 5757.9, text: "a moment on don", choices: ["x", "y"], multi: false },
      ],
    },
  });
  expect(r.ok(), `POST /test/questions: ${r.status()} ${await r.text()}`).toBeTruthy();
}

async function openEditor(page: Page, hash = ""): Promise<void> {
  await page.goto("/" + hash);
  await page.waitForFunction(() => typeof (window as FstWin).__fst === "function" && (window as FstWin).__fst().segs.length > 0);
  await expect(page.locator("#qChip")).toBeVisible({ timeout: SETTLE });
}

async function answerOf(request: APIRequestContext, id: string): Promise<string[] | undefined> {
  const d = (await (await request.get(`/lint?comp=${COMP}&marks=1`)).json()) as { issues: { questions?: { id: string; answer: string[] }[] }[] };
  for (const i of d.issues) for (const q of i.questions ?? []) if (q.id === id) return q.answer;
  return undefined;
}

const chip = (page: Page, row: string, name: string) => page.locator(`#probbody ${row} button.qact[data-v="${name}"]`);

test.describe("questions on Problems rows", () => {
  test.beforeEach(async ({ request }) => writeSet(request));

  test("a finding question shows record-only checkboxes on the real row; two ticks persist across a reload", async ({ page, request }) => {
    await openEditor(page);
    const row = page.locator(`#probbody ${CUT}`);
    await expect(row, "the question rides on the cut-sound row itself").toHaveCount(1);
    await expect(row.locator(".qbadge")).toHaveText("?");
    await expect(row.locator("button.qact")).toHaveCount(3);
    await expect(page.locator('#probbody tr[data-rule="mark-qs"][data-q~="qs/a"]'), "no separate row for an anchored question").toHaveCount(0);
    // the row keeps what a cut-sound row has: its own action / ignore buttons beside the chips
    await expect(row.getByRole("button", { name: "Ignore", exact: true })).toHaveCount(1);

    for (const name of ["spread", "move to phrase boundary"]) {
      const saved = page.waitForResponse((r) => r.url().includes("/marks/feedback") && r.ok());
      await chip(page, CUT, name).click();
      await saved;
      await expect(chip(page, CUT, name)).toHaveAttribute("aria-pressed", "true");
      await expect(chip(page, CUT, name), "checked state is a glyph, not colour alone").toHaveText(/^☑ /);
    }
    await expect(chip(page, CUT, "ignore")).toHaveText(/^☐ 2 ignore$/);
    await expect(row.locator(".qbadge")).toHaveText("?✓");
    expect(await answerOf(request, "a")).toEqual(["spread", "move to phrase boundary"]);
    // nothing was edited: the finding is still open
    expect((await getLintRows(request)).some((r) => r.rule === "tau-cut-sound" && r.speaker === "adam")).toBe(true);

    await page.reload();
    await openEditor(page);
    await expect(chip(page, CUT, "spread")).toHaveAttribute("aria-pressed", "true");
    await expect(chip(page, CUT, "move to phrase boundary")).toHaveAttribute("aria-pressed", "true");
    await expect(chip(page, CUT, "ignore")).toHaveAttribute("aria-pressed", "false");
    // untick one
    const saved = page.waitForResponse((r) => r.url().includes("/marks/feedback") && r.ok());
    await chip(page, CUT, "spread").click();
    await saved;
    expect(await answerOf(request, "a")).toEqual(["move to phrase boundary"]);
  });

  test("the ? chip shows only asked rows with an answered count; unanswered narrows; keys answer; clear restores", async ({ page }) => {
    await openEditor(page);
    const qChip = page.locator("#qChip");
    await expect(qChip).toContainText("0/2");
    await qChip.click();
    const rows = page.locator("#probbody tr");
    await expect(rows, "only the two asked rows — the point question has its own row").toHaveCount(2);
    await expect(page.locator(`#probbody ${CUT}`)).toHaveCount(1);
    await expect(page.locator(`#probbody ${POINT}`)).toHaveCount(1);

    // keyboard: make the point row current, press 2 — a one-answer question picks y
    await page.locator(`#probbody ${POINT} td.c-msg span`).first().click();
    const saved = page.waitForResponse((r) => r.url().includes("/marks/feedback") && r.ok());
    await page.keyboard.press("2");
    await saved;
    await expect(chip(page, POINT, "y")).toHaveText(/^◉ 2 y$/);
    await expect(chip(page, POINT, "x")).toHaveText(/^○ 1 x$/);
    await expect(qChip).toContainText("1/2");

    await page.locator("#qOpenChip").click();
    await expect(rows, "answered rows drop out of the unanswered view").toHaveCount(1);
    await expect(page.locator(`#probbody ${CUT}`)).toHaveCount(1);

    // clear the set (two clicks) — back to the findings, no question anywhere
    const clear = page.locator("#qClearChip");
    await clear.click();
    await expect(clear).toContainText("really clear");
    const cleared = page.waitForResponse((r) => r.url().includes("/marks/clear") && r.ok());
    await clear.click();
    await cleared;
    await expect(page.locator("#qChip")).toHaveCount(0);
    await expect(page.locator("#probbody .qbadge")).toHaveCount(0);
    await expect(page.locator("#probbody button.qact")).toHaveCount(0);
    await expect(page.locator('#probbody tr[data-rule="tau-cut-sound"]').first(), "the finding row is still there, as before").toBeVisible();
  });

  test("#…&q=<set> opens the panel on that set's questions", async ({ page }) => {
    await openEditor(page, `#comp=${COMP}&q=${SET}`);
    await expect(page.locator("#qChip")).toHaveClass(/onchip/);
    await expect(page.locator("#probbody tr")).toHaveCount(2);
  });
});
