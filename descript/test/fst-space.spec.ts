/**
 * fst-space.spec.ts — space between two clips, and a split clip, in a real browser on the offline fixture:
 * the middle of a cut, a space's own ends, the . and , keys, the right-click menu, and what is heard.
 */
import type { Page } from "@playwright/test";
import { test, expect } from "./fst-offline-server.js";

/** an edit is on the page at once; this only has to outlast a busy machine */
const SETTLE = 15_000;
/** ⌘Z right after an edit waits for the server to list that edit */
const UNDO = 40_000;

interface Seg { type: string; tauId?: string; sourceStart: number; sourceEnd: number; outStart: number; outEnd: number; x: number; w: number }
interface Snap { scrollX: number; pxps: number; total: number; headC: number; segs: Seg[]; edge: { tauId: string; edge: string } | null; playing: boolean; aud: { range: [number, number] | null; stoppedAtEnd: boolean } }
type Win = Window & { __fst(): Snap; __optimisticStats: Record<string, number>; heard: { starts: [number, number][]; room: [number, number][]; blobs: Blob[] } };

const snap = (page: Page): Promise<Snap> => page.evaluate(() => (window as unknown as Win).__fst());
const gaps = (s: Snap): Seg[] => s.segs.filter((c) => c.type === "silence");
const gapLen = async (page: Page): Promise<number[]> => gaps(await snap(page)).map((g) => +(g.outEnd - g.outStart).toFixed(3));
const kept = (s: Snap): Seg[] => s.segs.filter((c) => c.type === "kept");
const shape = (s: Snap): unknown => s.segs.map((c) => [c.type, c.tauId, c.sourceStart, c.sourceEnd, c.outStart, c.outEnd]);

/** A cut with 90 px of clip on screen on either side: where it is, and its three heights (canvas: clips start 57 px down). */
async function cut(page: Page): Promise<{ x: number; y: [number, number, number]; left: Seg; right: Seg }> {
  const box = (await page.locator("#fold").boundingBox())!, s = await snap(page), ks = kept(s);
  for (const [i, left] of ks.entries()) {
    const right = ks[i + 1], x = left.x + left.w - s.scrollX;
    if (!right || Math.abs(right.x - s.scrollX - x) > 1 || left.w < 90 || right.w < 90 || x < 90 || x > box.width - 90) continue;
    const at = (n: number): number => box.y + 57 + ((box.height - 57) * (n + 0.5)) / 3;
    return { x: box.x + x, y: [at(0), at(1), at(2)], left, right };
  }
  throw new Error("no cut with room beside it on screen");
}
/** Where the only space is on screen. */
async function gapAt(page: Page): Promise<{ x0: number; x1: number; y: number }> {
  const box = (await page.locator("#fold").boundingBox())!, s = await snap(page), [g] = gaps(s);
  return { x0: box.x + g.x - s.scrollX, x1: box.x + g.x + g.w - s.scrollX, y: box.y + box.height * 0.6 };
}
async function drag(page: Page, x: number, y: number, by: number): Promise<void> {
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (const part of [0.3, 0.7, 1]) await page.mouse.move(x + by * part, y);
  await page.mouse.up();
}
const undo = async (page: Page, before: Snap): Promise<void> => {
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(async () => shape(await snap(page)), { timeout: UNDO }).toEqual(shape(before));
};
const item = (page: Page, name: string) => page.locator(".cutmenu button", { hasText: name });

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.waitForFunction(() => typeof (window as unknown as Win).__fst === "function" && (window as unknown as Win).__fst().segs.length > 0);
});
/** The page and the server made the same document of every edit. */
test.afterEach(async ({ page }) => {
  expect(await page.evaluate(() => (window as unknown as Win).__optimisticStats)).toMatchObject({ mismatch: 0, dropped: 0 });
});

test("the middle of a cut pulls its clips apart; the space's ends make it longer, shorter, none; ⌘Z and ⇧⌘Z", async ({ page }) => {
  const c = await cut(page), before = await snap(page), px = before.pxps;
  await page.mouse.move(c.x, c.y[1]);
  await expect(page.locator("#fold")).toHaveCSS("cursor", "col-resize");
  await drag(page, c.x, c.y[1], 0.6 * px);
  await expect.poll(() => gapLen(page), { timeout: SETTLE }).toEqual([expect.closeTo(0.6, 1)]);
  const made = await snap(page), len = made.total - before.total;
  expect(len).toBeCloseTo(0.6, 1);
  expect(kept(made).map((k) => [k.sourceStart, k.sourceEnd]), "no word is lost").toEqual(kept(before).map((k) => [k.sourceStart, k.sourceEnd]));

  let g = await gapAt(page);
  await drag(page, g.x1 - 4, g.y, 0.3 * px);
  await expect.poll(async () => (await gapLen(page))[0], { timeout: SETTLE }).toBeCloseTo(len + 0.3, 1);
  g = await gapAt(page);
  await drag(page, g.x0 + 4, g.y, 0.3 * px);
  await expect.poll(async () => (await gapLen(page))[0], { timeout: SETTLE }).toBeCloseTo(len, 1);
  const last = await snap(page);
  g = await gapAt(page);
  await drag(page, g.x1 - 4, g.y, -1.5 * px);
  await expect.poll(() => gapLen(page), { timeout: SETTLE }).toEqual([]);
  expect((await snap(page)).total).toBeCloseTo(before.total, 3);

  await undo(page, last);
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect.poll(() => gapLen(page), { timeout: UNDO }).toEqual([]);
});

test("the top and bottom of a cut are still its clips' edges, and a click in the middle only picks", async ({ page }) => {
  const c = await cut(page);
  let writes = 0;
  page.on("request", (r) => { if (r.url().includes("/edit/")) writes++; });
  await page.mouse.click(c.x, c.y[0]);
  expect((await snap(page)).edge).toEqual({ tauId: c.left.tauId, edge: "end" });
  await page.mouse.click(c.x, c.y[2]);
  expect((await snap(page)).edge).toEqual({ tauId: c.right.tauId, edge: "start" });
  await page.mouse.click(c.x, c.y[1]);
  expect((await snap(page)).edge).toEqual({ tauId: c.left.tauId, edge: "end" });
  await drag(page, c.x, c.y[1], -40);
  expect(await gapLen(page)).toEqual([]);
  expect(writes).toBe(0);
});

test("a click on a space and ⌫ takes it out; ⌘Z puts it back", async ({ page }) => {
  const c = await cut(page);
  await drag(page, c.x, c.y[1], 80);
  await expect.poll(async () => gaps(await snap(page)).length, { timeout: SETTLE }).toBe(1);
  await page.keyboard.press("Escape");
  const made = await snap(page), g = await gapAt(page);
  await page.mouse.click((g.x0 + g.x1) / 2, g.y);
  await page.keyboard.press("Backspace");
  await expect.poll(() => gapLen(page), { timeout: SETTLE }).toEqual([]);
  await undo(page, made);
});

test(". . . , at a picked cut is half a second, one edit and one undo; , takes it to none", async ({ page }) => {
  const c = await cut(page), before = await snap(page);
  let writes = 0;
  page.on("request", (r) => { if (r.url().includes("/edit/space")) writes++; });
  await page.mouse.click(c.x, c.y[0]);
  for (const key of [".", ".", ".", ","]) await page.keyboard.press(key);
  await expect.poll(() => gapLen(page), { timeout: SETTLE }).toEqual([0.5]);
  await expect.poll(() => writes).toBe(1);
  expect((await snap(page)).edge, "still picked, for the next key").toEqual({ tauId: c.left.tauId, edge: "end" });
  await undo(page, before);

  await page.mouse.click(c.x, c.y[0]);
  await page.keyboard.press(".");
  await expect.poll(() => gapLen(page), { timeout: SETTLE }).toEqual([0.25]);
  await page.keyboard.press(",");
  await expect.poll(() => gapLen(page), { timeout: SETTLE }).toEqual([]);
});

test("esc puts a run of . back unsaved", async ({ page }) => {
  const c = await cut(page);
  let writes = 0;
  page.on("request", (r) => { if (r.url().includes("/edit/")) writes++; });
  await page.mouse.click(c.x, c.y[0]);
  await page.keyboard.press(".");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(700);   // longer than a run waits
  expect(await gapLen(page)).toEqual([]);
  expect((await snap(page)).edge).not.toBeNull();
  expect(writes).toBe(0);
});

test("right-click in a clip: Split here makes two of it with nothing lost, and a reload keeps them", async ({ page }) => {
  const c = await cut(page), before = await snap(page), at = c.x - Math.min(150, c.left.w / 2);
  await page.mouse.click(at, c.y[1], { button: "right" });
  await item(page, "Split here").click();
  await expect.poll(async () => kept(await snap(page)).length, { timeout: SETTLE }).toBe(kept(before).length + 1);
  const after = await snap(page), i = kept(after).findIndex((k) => k.tauId === c.left.tauId), [a, b] = kept(after).slice(i, i + 2);
  expect([a.sourceStart, b.sourceStart, b.sourceEnd]).toEqual([c.left.sourceStart, a.sourceEnd, c.left.sourceEnd]);
  expect(after.total).toBeCloseTo(before.total, 6);
  expect(after.edge, "the new cut is picked").toEqual({ tauId: a.tauId, edge: "end" });
  // another edit, then a fresh page: the split is still there
  await page.keyboard.press(".");
  await expect.poll(() => gapLen(page), { timeout: SETTLE }).toEqual([0.25]);
  await page.keyboard.press(",");
  await expect.poll(() => gapLen(page), { timeout: SETTLE }).toEqual([]);
  await expect.poll(async () => (await (await page.request.get("/edit-state?settled=1")).json()).head.seq, { timeout: UNDO }).toBeGreaterThanOrEqual(3);
  await page.reload();
  await page.waitForFunction(() => typeof (window as unknown as Win).__fst === "function" && (window as unknown as Win).__fst().segs.length > 0);
  expect(kept(await snap(page))).toHaveLength(kept(before).length + 1);
});

test("right-click, Add space here: half a second in the clip, and Remove space takes it out", async ({ page }) => {
  const c = await cut(page), before = await snap(page), at = c.x - Math.min(150, c.left.w / 2);
  await page.mouse.click(at, c.y[1], { button: "right" });
  await item(page, "Add space here").click();
  await expect.poll(() => gapLen(page), { timeout: SETTLE }).toEqual([0.5]);
  const g = await gapAt(page);
  await page.mouse.click((g.x0 + g.x1) / 2, g.y, { button: "right" });
  await item(page, "Remove space").click();
  await expect.poll(() => gapLen(page), { timeout: SETTLE }).toEqual([]);
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => gapLen(page), { timeout: UNDO }).toEqual([0.5]);
  await undo(page, before);
});

test("the menu on a cut adds space; esc and a click elsewhere only close it", async ({ page }) => {
  const c = await cut(page), menu = page.locator(".cutmenu");
  await page.mouse.click(c.x, c.y[1], { button: "right" });
  await expect(menu.locator("button")).toHaveText(["Add space here"]);
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  const head = (await snap(page)).headC;
  await page.mouse.click(c.x, c.y[1], { button: "right" });
  await page.mouse.click(c.x - 60, c.y[2]);
  await expect(menu).toHaveCount(0);
  expect((await snap(page)).headC, "the click that closes it does not seek").toBe(head);
  await page.mouse.click(c.x, c.y[1], { button: "right" });
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect.poll(() => gapLen(page), { timeout: SETTLE }).toEqual([0.5]);
});

for (const rate of [1, 2]) {
  test(`a space just added is heard as room of its length at ${rate}×`, { tag: "@timing" }, async ({ page }) => {
    // What is played: the clip pieces handed to Web Audio at 1×, the rendered file at other speeds.
    await page.evaluate(() => {
      const w = window as unknown as Win, start = AudioBufferSourceNode.prototype.start, url = URL.createObjectURL;
      w.heard = { starts: [], room: [], blobs: [] };
      AudioBufferSourceNode.prototype.start = function (when = 0, offset = 0, dur?: number) {
        // the room under a pause is a buffer at the render's rate; the clips are decoded at the context's
        if (this.context instanceof AudioContext) (this.buffer!.sampleRate === 16000 ? w.heard.room : w.heard.starts).push([when, when + (dur ?? 0)]);
        return dur === undefined ? start.call(this, when, offset) : start.call(this, when, offset, dur);
      };
      URL.createObjectURL = (b: Blob | MediaSource) => { if (b instanceof Blob && b.type.startsWith("audio")) w.heard.blobs.push(b); return url.call(URL, b); };
    });
    await page.locator("#speed").selectOption(String(rate));
    await page.locator("#speed").blur();
    const c = await cut(page);
    await page.mouse.click(c.x, c.y[0]);
    for (let i = 0; i < 4; i++) await page.keyboard.press(".");
    await page.keyboard.press("Space");   // before the run would save itself
    await expect.poll(async () => (await snap(page)).playing, { timeout: SETTLE }).toBe(true);
    // timed from a moment it is heard, not from the key: a busy machine takes seconds to start
    const s = await snap(page), t0 = Date.now(), [g] = gaps(s), [a, b] = s.aud.range!;
    expect(g.outEnd - g.outStart).toBeCloseTo(1, 3);
    expect(a).toBeLessThan(g.outStart);
    expect(b).toBeGreaterThan(g.outEnd);
    await page.waitForFunction(() => { const n = (window as unknown as Win).__fst(); return !n.playing && n.aud.stoppedAtEnd; }, undefined, { timeout: 60_000 });
    expect(Math.abs((Date.now() - t0) / 1000 - (b - s.headC) / rate), "the space takes its time").toBeLessThan(1.5);
    const quiet = await page.evaluate(async (at) => {
      const { starts, room, blobs } = (window as unknown as Win).heard;
      if (at.rate === 1) {   // the longest stretch between pieces with none sounding
        const sorted = starts.slice().sort((x, y) => x[0] - y[0]);
        let end = sorted[0]?.[1] ?? 0, most = 0, at = 0;
        for (const [from, to] of sorted) { if (from - end > most) { most = from - end; at = end; } end = Math.max(end, to); }
        return { most, dead: room.some(([from, to]) => from <= at && to >= at + most) ? 0 : most };
      }
      const wav = await new OfflineAudioContext(1, 1, 16000).decodeAudioData(await blobs[blobs.length - 1].arrayBuffer()), pcm = wav.getChannelData(0);
      let run = 0, most = 0, zeros = 0, dead = 0;
      for (const v of pcm) { zeros = v === 0 ? zeros + 1 : 0; dead = Math.max(dead, zeros); }
      for (let i = 0; i + 80 <= pcm.length; i += 80) {   // 5 ms frames under -50 dB
        run = pcm.subarray(i, i + 80).reduce((q, v) => q + v * v, 0) / 80 < 1e-5 ? run + 80 : 0; most = Math.max(most, run); }
      return { most: most / wav.sampleRate, dead: dead / wav.sampleRate };
    }, { rate });
    expect(quiet.most, "no clip sounds in it").toBeGreaterThan(0.97);
    expect(quiet.most, "at 2× it is a level, so the talk's own quiet beside the space counts too").toBeLessThan(rate === 1 ? 1.5 : 2);
    expect(quiet.dead, "and the room does, all through").toBeLessThan(0.02);
  });
}
