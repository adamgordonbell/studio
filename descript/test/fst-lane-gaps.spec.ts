/**
 * fst-lane-gaps.spec.ts — the gaps in a speaker's source lane, as the pointer finds them.
 *
 * A removed band can be revealed, dragged and brought back; a spacer a spread put in cannot be
 * touched (lib/fst/lane-gaps.ts, unit-tested in test/lane-gaps.test.ts). The fixture has the
 * first kind on adam's lane; each test spreads one crosstalk to get the second a few seconds
 * after it. What a commit does to the audio is fst-edit-ui.spec.ts.
 */

import type { Page } from "@playwright/test";
import { test, expect } from "./fst-offline-server.js";
import { SETTLE, editState } from "./fst-e2e-helpers.js";

type Gap = { gl: number; gr: number };
type Edge = { cut: number; pos: number; gapDir: number };
type FstWin = Window & typeof globalThis & {
  __fst(): { scrollX: number; segs: { type: string; x: number; w: number }[] };
  __src(): { w0: number; w1: number; rect: { left: number; top: number; width: number }; lanes: { NT: number; ref: string; cssH: number; rulerCss: number; taus: [number, number][][] } | null };
  __srcFocusAt(t: number, px?: number): unknown;
  __state(): { view: { gapKinds: Record<string, string[][]> }; interaction: { srcEdge: Edge | null; hoverSrcEdge: Edge | null } };
};

const PXPS = 60;
const src = "#src";

/** The spacer the spread put on lane 0 (adam), and the last removed band before it. */
const gaps = (page: Page) => page.evaluate(() => {
  const l = (window as FstWin).__src().lanes!, kinds = (window as FstWin).__state().view.gapKinds[l.ref][0];
  const all = kinds.map((kind, i) => ({ kind, gl: l.taus[0][i][1], gr: l.taus[0][i + 1][0] })).filter((g) => g.gr - g.gl > 1);
  const at = all.findIndex((g) => g.kind === "insert");
  return { removed: all.slice(0, at).filter((g) => g.kind === "redact").pop()!, spacer: all[at] };
});

/** Lane 0 on screen: a time's x, the lane's middle y, and where a band's ✕ is drawn. */
async function lane(page: Page) {
  const s = await page.evaluate(() => { const s = (window as FstWin).__src(), l = s.lanes!; return { w0: s.w0, w1: s.w1, ...s.rect, h: (l.cssH - l.rulerCss) / l.NT, ruler: l.rulerCss }; });
  const x = (t: number) => s.left + ((t - s.w0) / (s.w1 - s.w0)) * s.width;
  return { x, y: s.top + s.ruler + s.h / 2, del: (g: Gap) => ({ x: x(g.gl) + 8, y: s.top + s.ruler + 10 }) };
}

const cursor = (page: Page) => page.locator(src).evaluate((c) => (c as HTMLElement).style.cursor);
const interaction = (page: Page) => page.evaluate(() => (window as FstWin).__state().interaction);

/** The canvas pixels in a CSS-px box around a screen point. */
const pixels = (page: Page, x: number, y: number, w = 40, h = 24) => page.locator(src).evaluate((c, [x, y, w, h]) => {
  const cv = c as HTMLCanvasElement, r = cv.getBoundingClientRect(), k = cv.width / r.width;
  return Array.from(cv.getContext("2d")!.getImageData((x - r.left - w / 2) * k, (y - r.top - h / 2) * k, w * k, h * k).data);
}, [x, y, w, h]);

/** …once two looks in a row are the same (waveform tiles arrive after the first draw). */
async function settled(page: Page, x: number, y: number): Promise<number[]> {
  let last = await pixels(page, x, y);
  await expect.poll(async () => { const now = await pixels(page, x, y), same = now.join() === last.join(); last = now; return same; }, { intervals: [400] }).toBe(true);
  return last;
}

/** How many of the pixels lean blue / orange. */
const tint = (d: number[]) => {
  let blue = 0, orange = 0;
  for (let i = 0; i < d.length; i += 4) { if (d[i + 2] - d[i] > 60) blue++; else if (d[i] - d[i + 2] > 60) orange++; }
  return { blue, orange };
};

test.beforeEach(async ({ page, request }) => {
  // the fixture's crosstalk, adam first: 4.3 s of spacer on each lane
  expect((await request.post("/edit/spread", { data: { first: "adam", second: "don", s0: 5722.16, s1: 5722.34 } })).ok()).toBeTruthy();
  expect((await editState(request)).last).toMatchObject({ ok: true });
  await page.goto("/");
  await page.waitForFunction(() => typeof (window as FstWin).__fst === "function" && (window as FstWin).__fst().segs.length > 0);
  await page.evaluate(() => {
    const st = (window as FstWin).__fst(), c = document.querySelector("#fold")!, r = c.getBoundingClientRect(), s = st.segs.find((s) => s.type === "kept" && s.w > 80)!;
    c.dispatchEvent(new MouseEvent("click", { clientX: r.left + s.x + s.w / 2 - st.scrollX, clientY: r.top + 130, bubbles: true }));
  });
  await page.waitForFunction(() => !!(window as FstWin).__src().lanes);
  const { removed, spacer } = await gaps(page);
  expect(removed, "a removed band on adam's lane").toBeTruthy();
  expect(spacer, "the spread's spacer on adam's lane").toBeTruthy();
  await page.evaluate(([t, px]) => (window as FstWin).__srcFocusAt(t, px), [(removed.gl + spacer.gr) / 2, PXPS]);
});

test("hovering a removed band reveals what is under it and offers ✕; a spacer offers neither", async ({ page }) => {
  const { removed, spacer } = await gaps(page), l = await lane(page);
  const mid = (g: Gap) => l.x((g.gl + g.gr) / 2);
  const low = l.y + 30;   // clear of the hover text along the top of a band

  for (const [g, offers] of [[removed, true], [spacer, false]] as const) {
    await page.mouse.move(mid(g), l.y - 200);
    const before = await settled(page, mid(g), low);
    await page.mouse.move(mid(g), l.y);
    const after = await settled(page, mid(g), low);
    expect(after.join() !== before.join(), `${offers ? "removed" : "spacer"}: the mask lifts`).toBe(offers);
    await page.mouse.move(l.del(g).x, l.del(g).y, { steps: 3 });
    expect(await cursor(page)).toBe(offers ? "pointer" : "");
  }
});

test("✕ on a removed band brings the whole of it back", async ({ page }) => {
  const { removed } = await gaps(page), l = await lane(page);
  await page.mouse.move(l.x((removed.gl + removed.gr) / 2), l.y);
  const sent = page.waitForRequest((r) => r.url().includes("/edit/restore"));
  await page.mouse.move(l.del(removed).x, l.del(removed).y, { steps: 3 });
  await page.mouse.down();
  await page.mouse.up();
  const body = (await sent).postDataJSON() as { speaker: string; s0: number; s1: number };
  expect(body.speaker).toBe("adam");
  expect(body.s0).toBeCloseTo(removed.gl, 3);
  expect(body.s1).toBeCloseTo(removed.gr, 3);
  await expect.poll(async () => { const g = (await gaps(page)).removed; return !g || g.gr < removed.gl; }, { timeout: SETTLE }).toBe(true);
});

/** Drag lane 0's cut line at `cut` by `by` seconds, looking at it before letting go. */
async function dragCut(page: Page, cut: number, by: number) {
  const l = await lane(page);
  await page.mouse.move(l.x(cut), l.y);
  await page.mouse.down();
  await page.mouse.move(l.x(cut + by), l.y, { steps: 8 });
  const edge = (await interaction(page)).srcEdge, seen = tint(await pixels(page, l.x(cut + by / 2), l.y + 20, 16, 24));
  return { edge: edge!, seen, release: () => page.mouse.up() };
}

test("a cut line dragged into the audio previews a silence and commits a redact", async ({ page }) => {
  const { removed } = await gaps(page);
  const d = await dragCut(page, removed.gl, -0.6);
  expect(d.edge.pos).toBeCloseTo(removed.gl - 0.6, 1);
  expect(d.seen.orange, "orange hatch").toBeGreaterThan(d.seen.blue);
  const sent = page.waitForRequest((r) => r.url().includes("/edit/"));
  await d.release();
  const r = await sent;
  expect(r.url()).toContain("/edit/redact");
  const body = r.postDataJSON() as { s0: number; s1: number; track: { by: string }; clock: string };
  expect(body).toMatchObject({ track: { by: "mediaRef" }, clock: "seq" });
  expect(body.s0).toBeCloseTo(removed.gl - 0.6, 1);
  expect(body.s1).toBeCloseTo(removed.gl, 3);
  await expect.poll(async () => (await gaps(page)).removed.gl, { timeout: SETTLE }).toBeLessThan(removed.gl - 0.5);
});

test("a cut line dragged into a removed band previews the audio coming back and commits a restore", async ({ page }) => {
  const { removed } = await gaps(page);
  const d = await dragCut(page, removed.gr, -0.8);
  expect(d.edge.gapDir).toBe(-1);
  expect(d.seen.blue, "blue hatch").toBeGreaterThan(d.seen.orange);
  const sent = page.waitForRequest((r) => r.url().includes("/edit/"));
  await d.release();
  const r = await sent;
  expect(r.url()).toContain("/edit/restore");
  const body = r.postDataJSON() as { s0: number; s1: number };
  expect(body.s0).toBeCloseTo(removed.gr - 0.8, 1);
  expect(body.s1).toBeCloseTo(removed.gr, 3);
  await expect.poll(async () => (await gaps(page)).removed.gr, { timeout: SETTLE }).toBeLessThan(removed.gr - 0.7);
});

test("a cut line beside a spacer does not move into it", async ({ page }) => {
  const { spacer } = await gaps(page);
  let wrote = false;
  page.on("request", (r) => { if (r.url().includes("/edit/")) wrote = true; });
  for (const [cut, by] of [[spacer.gl, 1], [spacer.gr, -1]]) {
    const d = await dragCut(page, cut, by);
    expect(d.edge.gapDir, "the lane sees no gap there").toBe(0);
    expect(d.edge.pos, "the line stays put").toBeCloseTo(cut, 6);
    await d.release();
  }
  await page.waitForTimeout(400);
  expect(wrote).toBe(false);
});
