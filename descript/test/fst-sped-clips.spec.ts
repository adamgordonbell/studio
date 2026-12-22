/**
 * fst-sped-clips.spec.ts — a clip played at another speed is shown but not editable.
 *
 * The fixture has no sped clip, so /doc is rewritten on its way to the page: the composition's
 * second clip plays at 1.5x. Nothing is written in these tests, so the server's own document
 * never has to agree. Which gestures stop where is `lib/fst/sped-clips.ts`
 * (test/sped-clips.test.ts); this checks that each surface asks it.
 */

import type { Page } from "@playwright/test";
import { test, expect } from "./fst-offline-server.js";
import { SETTLE } from "./fst-e2e-helpers.js";

type PageSeg = { type: string; tauId?: string; x: number; w: number; outStart: number; outEnd: number; sourceStart: number; sourceEnd: number };
type FstWin = Window & typeof globalThis & {
  __fst(): { scrollX: number; segs: PageSeg[]; foldSel: { t0: number; t1: number } | null; laneSel: { s0: number; s1: number } | null };
  __state(): { interaction: { hoverEdge: { segIdx: number; edge: string } | null } };
  __src(): { w0: number; w1: number; rect: { left: number; top: number; width: number }; lanes: { NT: number; cssH: number; rulerCss: number } | null };
};

/** the composition's second clip */
const SPED = "3ac1870b";

const filler = (compTime: number, src: number) => ({
  rule: "tau-filler", category: "free", severity: "warning", tier: "check", message: "filler", text: "um", speaker: "adam",
  compTime, compTimeEnd: compTime + 0.3, srcStart: src, srcEnd: src + 0.3, spanClock: "track", seqStart: src, seqEnd: src + 0.3,
});

/** The kept clips as laid out on the page, with the fold's own screen position. */
const clips = (page: Page) => page.evaluate(() => {
  const st = (window as FstWin).__fst(), r = document.querySelector("#fold")!.getBoundingClientRect();
  return st.segs.filter((s) => s.type === "kept").map((s) => ({ ...s, left: r.left + s.x - st.scrollX, right: r.left + s.x + s.w - st.scrollX, y: r.top + 180 }));
});

async function drag(page: Page, x0: number, x1: number, y: number): Promise<void> {
  await page.mouse.move(x0, y);
  await page.mouse.down();
  await page.mouse.move(x1, y, { steps: 8 });
  await page.mouse.up();
}

test.beforeEach(async ({ page }) => {
  await page.route("**/doc?*", async (r) => {
    const res = await r.fetch();
    const body = (await res.json()) as { doc: unknown };
    const speed = (x: unknown): void => {
      if (!x || typeof x !== "object") return;
      const o = x as { id?: string; audioSegment?: { speed?: number } };
      if (o.id?.startsWith(SPED) && o.audioSegment) o.audioSegment.speed = 1.5;
      for (const v of Object.values(x)) speed(v);
    };
    speed(body.doc);
    await r.fulfill({ response: res, json: body });
  });
  await page.route("**/lint?*", (r) => r.fulfill({ json: { issues: [filler(3, 5663), filler(12, 5676)], ignored: 0, questions: [] } }));
  await page.goto("/");
  await page.waitForFunction(() => typeof (window as FstWin).__fst === "function" && (window as FstWin).__fst().segs.length > 0);
});

test("the timeline names a sped clip and offers no trim, pick or marquee on it", async ({ page }) => {
  const [plain, sped, next] = await clips(page);
  expect((sped.sourceEnd - sped.sourceStart) / (sped.outEnd - sped.outStart), "the clip is sped").toBeCloseTo(1.5, 3);
  const fold = page.locator("#fold");
  const sel = () => page.evaluate(() => (window as FstWin).__fst().foldSel);

  await page.mouse.move((sped.left + sped.right) / 2, sped.y);
  await expect(fold).toHaveAttribute("title", /sped clip — not editable here/);
  await page.mouse.move((plain.left + plain.right) / 2, plain.y);
  await expect(fold).toHaveAttribute("title", "");

  // the clips touch on screen, so a seam's two halves would grab one edge each; here both
  // halves are the neighbour's
  const seg = (e: { segIdx: number; edge: string } | null) => page.evaluate((k) => (window as FstWin).__fst().segs[k].tauId, e!.segIdx);
  for (const [x, other, edge] of [[plain.right, plain, "end"], [sped.right, next, "start"]] as const)
    for (const y of [plain.y - 60, plain.y + 60]) {
      await page.mouse.move(x, y);
      const hot = await page.evaluate(() => (window as FstWin).__state().interaction.hoverEdge);
      expect(hot?.edge).toBe(edge);
      expect(await seg(hot)).toBe(other.tauId);
    }

  await drag(page, sped.left + 40, sped.left + 140, sped.y);
  expect(await sel(), "no marquee starts on it").toBeNull();
  await drag(page, plain.right - 60, sped.left + 140, plain.y);
  expect((await sel())!.t1, "a marquee beside it stops at its edge").toBeCloseTo(sped.outStart, 3);
  await page.keyboard.press("Escape");

  let wrote = false;
  page.on("request", (r) => { if (r.url().includes("/edit/")) wrote = true; });
  await page.mouse.click((sped.left + sped.right) / 2, sped.y);
  await page.keyboard.press("Delete");
  await page.waitForTimeout(300);
  expect(wrote, "clicking it picks nothing for Delete to remove").toBe(false);
});

test("the source lanes take no silence over a sped clip", async ({ page }) => {
  const [, sped] = await clips(page);
  await page.mouse.click((sped.left + sped.right) / 2, sped.y);
  await page.waitForFunction(() => !!(window as FstWin).__src().lanes);
  const at = await page.evaluate(([a, b]) => {
    const s = (window as FstWin).__src(), x = (t: number) => s.rect.left + ((t - s.w0) / (s.w1 - s.w0)) * s.rect.width;
    const lane = (s.lanes!.cssH - s.lanes!.rulerCss) / s.lanes!.NT;
    return { edge: x(a), inside: x(a + (b - a) / 3), y: s.rect.top + s.lanes!.rulerCss + lane / 2 };
  }, [sped.sourceStart, sped.sourceEnd]);
  const sel = () => page.evaluate(() => (window as FstWin).__fst().laneSel);
  await drag(page, at.inside, at.inside + 80, at.y);
  expect(await sel()).toBeNull();
  await drag(page, at.edge - 40, at.edge + 80, at.y);
  expect((await sel())!.s1, "one beside it stops at its edge").toBeCloseTo(sped.sourceStart, 2);
});

test("a row on a sped clip says so and offers only Ignore; other rows keep their actions", async ({ page }) => {
  await page.locator("#typefilter .tierseg .segbtn", { hasText: "All" }).click({ timeout: SETTLE });
  const plain = page.locator("#probbody tr").nth(0), sped = page.locator("#probbody tr").nth(1);
  await expect(plain.getByRole("button", { name: /^Remove / })).toHaveCount(1);
  await expect(plain.locator(".spedtag")).toHaveCount(0);
  await expect(sped.locator(".spedtag")).toHaveAttribute("title", /not editable here/);
  await expect(sped.locator("button.redactact")).toHaveCount(0);
  await expect(sped.getByRole("button", { name: "Ignore", exact: true })).toHaveCount(1);
});
