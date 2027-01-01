/**
 * fst-music.spec.ts — Music mode in a real browser on the offline fixture with three made-up beds
 * (test/ui-edit-music.ts): beds drawn, heard, moved, set and undone; speech split and pushed apart over them; and
 * cutting as it was, outside the mode.
 *
 * What is heard is measured where it leaves the page: an analyser beside the audio destination. The ending's note
 * is 1500 Hz and nothing in the speech is that steady.
 */
import type { Page } from "@playwright/test";
import { test, expect } from "./fst-offline-server.js";

// Chrome starts Google's updater 20 s in, and it holds Chrome's output open after Chrome is gone: Playwright waits
// for that, and a run whose tests all passed ends 5 minutes later with an error.
test.use({ music: true, channel: "chrome", launchOptions: { args: ["--autoplay-policy=no-user-gesture-required", "--disable-updater-scheduler"] } });

const SETTLE = 15_000, UNDO = 40_000, RING = 1_500;

interface Layer { id: string; start: number; end: number; gain: number; duration: number }
interface Bed { id: string; start: number; end: number; layers: Layer[] }
interface Box { bed: Bed; x: number; w: number; name: string; level: string; line: { x: number; y: number }[]; landing: { x: number; on: boolean; says: string } | null }
interface Clip { tauId: string; start: number; end: number; space: number }
interface Frame { cam: { pxps: number; left: number }; whole: number; voice: { y: number; h: number; clips: { clip: Clip; x: number; w: number }[]; spaces: { x: number; w: number; says: string }[] }; music: { y: number; h: number; beds: Box[] }; grid: { x: number; bar: boolean }[]; guide: { says: string } | null; said: { text: string } | null }
interface Seg { type: string; tauId?: string; sourceStart: number; sourceEnd: number; outStart: number; outEnd: number }
interface Snap { total: number; headC: number; playing: boolean; segs: Seg[]; edge: unknown; foldSel: unknown; music: { mode: boolean; heard: { slow: boolean; fast: boolean }; frame: Frame | null; strip: { heard: boolean; boxes: { bed: Bed; x: number; w: number }[] } | null; beds: Bed[] } }
interface Heard { head: number; ring: number; loud: number }
type Win = Window & { __fst(): Snap; __optimisticStats: Record<string, number>; tap: { rows: Heard[]; el: HTMLMediaElement | null } };

const snap = (page: Page): Promise<Snap> => page.evaluate(() => (window as unknown as Win).__fst());
const beds = async (page: Page): Promise<Bed[]> => (await snap(page)).music.beds;
const round = (x: number): number => +x.toFixed(3);
const spans = async (page: Page): Promise<number[][]> => (await beds(page)).map((b) => [round(b.start), round(b.end)]);
/** the speech: what of which recording, in order */
const speech = (s: Snap): unknown => s.segs.filter((c) => c.outStart !== undefined).map((c) => [c.type, round(c.sourceStart ?? 0), round(c.sourceEnd ?? 0), round(c.outStart), round(c.outEnd)]);
/** both, for "as it was" */
const all = async (page: Page): Promise<unknown> => { const s = await snap(page); return [speech(s), s.music.beds]; };

async function frame(page: Page): Promise<Frame> {
  const f = (await snap(page)).music.frame;
  if (!f) throw new Error("Music mode has drawn nothing");
  return f;
}
const canvas = async (page: Page): Promise<{ x: number; y: number; width: number; height: number }> => (await page.locator("#music").boundingBox())!;
/** The view on `t`, by a press on the overview. */
async function lookAt(page: Page, t: number): Promise<void> {
  const box = await canvas(page), f = await frame(page);
  await page.mouse.click(box.x + (t / f.whole) * box.width, box.y + 20);
}
const xAt = async (page: Page, t: number): Promise<number> => { const { cam } = await frame(page); return (await canvas(page)).x + (t - cam.left) * cam.pxps; };
/** Held, and moved there; `look`: before it is let go. */
async function drag(page: Page, x: number, y: number, dx: number, dy = 0, look?: () => Promise<void>): Promise<void> {
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (const part of [0.3, 0.7, 1]) await page.mouse.move(x + dx * part, y + dy * part);
  if (look) await look();
  await page.mouse.up();
}
/** The middle of a bed, away from its volume line. */
async function middle(page: Page, nth: number): Promise<{ x: number; y: number; box: Box }> {
  const id = (await beds(page))[nth].id, f = await frame(page), c = await canvas(page), box = f.music.beds.find((b) => b.bed.id === id)!;
  return { x: c.x + Math.max(60, box.x + 60), y: c.y + f.music.y + f.music.h - 40, box };
}
const undo = async (page: Page, before: unknown): Promise<void> => {
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => all(page), { timeout: UNDO }).toEqual(before);
};
/** The playhead put at `t`. */
async function seek(page: Page, t: number): Promise<void> {
  await lookAt(page, t);
  const f = await frame(page);
  await page.mouse.click(await xAt(page, t), (await canvas(page)).y + f.music.y - 3);
  await expect.poll(async () => Math.abs((await snap(page)).headC - t), { timeout: SETTLE }).toBeLessThan(0.03);
}
/** What comes out of the page from `t` for `seconds`. */
async function listen(page: Page, t: number, seconds: number, during?: () => Promise<void>): Promise<Heard[]> {
  await seek(page, t);
  await page.evaluate(() => { (window as unknown as Win).tap.rows = []; });
  await page.keyboard.press("Space");
  await expect.poll(async () => (await snap(page)).headC, { timeout: 60_000 }).toBeGreaterThan(t + 0.2);
  if (during) await during();
  await page.waitForTimeout(seconds * 1000);
  if ((await snap(page)).playing) await page.keyboard.press("Space");
  return page.evaluate(() => (window as unknown as Win).tap.rows);
}
/** dB — the note, as it mostly is between two places. A plucked string is in it for a moment too. */
const note = (rows: Heard[], from: number, to: number): number => rows.filter((r) => r.head >= from && r.head < to).map((r) => Math.max(-200, r.ring)).sort((a, b) => a - b).at(Math.floor(rows.filter((r) => r.head >= from && r.head < to).length / 2)) ?? -200;

test.beforeEach(async ({ page }) => {
  await page.addInitScript((hz) => {
    const tap: Win["tap"] = { rows: [], el: null };
    (window as unknown as Win).tap = tap;
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () { tap.el = this; return play.call(this); };
    const connect = AudioNode.prototype.connect as (this: AudioNode, ...a: unknown[]) => unknown, taps = new WeakMap<BaseAudioContext, AnalyserNode>();
    AudioNode.prototype.connect = function (this: AudioNode, ...a: unknown[]) {
      const to = a[0];
      if (to instanceof AudioDestinationNode && this.context instanceof AudioContext) {
        let an = taps.get(this.context);
        if (!an) {
          an = this.context.createAnalyser(); an.fftSize = 2048; an.smoothingTimeConstant = 0; taps.set(this.context, an);
          const bins = new Float32Array(an.frequencyBinCount), wave = new Float32Array(an.fftSize), k = Math.round((hz * an.fftSize) / this.context.sampleRate), it = an;
          setInterval(() => {
            it.getFloatFrequencyData(bins); it.getFloatTimeDomainData(wave);
            const s = (window as unknown as Win).__fst();
            tap.rows.push({ head: s.headC, ring: Math.max(bins[k - 1], bins[k], bins[k + 1]), loud: Math.max(...wave.map(Math.abs)) });
          }, 20);
        }
        connect.call(this, an);
      }
      return connect.apply(this, a);
    } as AudioNode["connect"];
  }, RING);
  await page.goto("/");
  await page.waitForFunction(() => typeof (window as unknown as Win).__fst === "function" && (window as unknown as Win).__fst().segs.length > 0);
});
/** The page and the server made the same document of every edit. */
test.afterEach(async ({ page }) => {
  expect(await page.evaluate(() => (window as unknown as Win).__optimisticStats)).toMatchObject({ mismatch: 0, dropped: 0 });
});
const mode = async (page: Page): Promise<void> => { await page.keyboard.press("b"); await expect(page.locator("#music")).toBeVisible(); };

test("b shows the beds over the speech, and b again is cutting as it was", async ({ page }) => {
  await page.locator("#fold").screenshot(); const was = await page.evaluate(() => { const c = document.querySelector<HTMLCanvasElement>("#fold")!; return [c.width, c.height]; });
  await mode(page);
  await expect(page.locator("#fold")).toBeHidden();
  await expect(page.locator("#src")).toBeHidden();
  const f = await frame(page);
  expect(f.music.beds[0]).toMatchObject({ name: "riff · 4 bars", level: "−4.4 dB" });
  // ink: the sound of the bed is in its box, and none beside it
  await expect.poll(() => page.evaluate(({ x, y, w }) => {
    const c = document.querySelector<HTMLCanvasElement>("#music")!, g = c.getContext("2d")!, orange = (px: number, wide: number): number => {
      const d = g.getImageData(px * 2, y * 2, wide * 2, 200).data; let n = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i] > 150 && d[i + 1] > 70 && d[i + 2] < 90) n++;
      return n; };
    return [orange(x + 20, w) > 2_000, orange(10, 100) > 0];
  }, { x: f.music.beds[0].x, y: f.music.y + f.music.h / 2, w: 200 }), { timeout: SETTLE }).toEqual([true, false]);
  await page.locator("#musicMode").click();
  await expect(page.locator("#music")).toBeHidden();
  await expect(page.locator("#fold")).toBeVisible();
  expect(await page.evaluate(() => { const c = document.querySelector<HTMLCanvasElement>("#fold")!; return [c.width, c.height]; })).toEqual(was);
});

test("no key of cutting does anything in Music mode; outside it they do", async ({ page }) => {
  await mode(page);
  await seek(page, 3);
  const was = await all(page);
  for (const k of ["[", "]", "Delete", "Backspace", ".", ",", "ArrowDown", "ArrowLeft", "x", "i", "m", "f", "1"]) await page.keyboard.press(k);
  await page.waitForTimeout(300);
  expect(await all(page)).toEqual(was);
  expect((await snap(page)).edge).toBeNull();
  await page.keyboard.press("b");
  const clips = (await snap(page)).segs.length;
  await page.keyboard.press("ArrowDown");
  await expect.poll(async () => (await snap(page)).edge, { timeout: SETTLE }).not.toBeNull();
  await page.keyboard.press("s");
  expect((await snap(page)).segs).toHaveLength(clips);
});

test("the ending is heard where it is drawn, in both modes, and u turns the music off and on while it plays", async ({ page }) => {
  const lands = 6.035 + 10;
  await mode(page);
  const at = (await frame(page)).cam, x = (await frame(page)).music.beds[0].landing!.x, drawn = at.left + x / at.pxps;
  expect(Math.abs(drawn - lands)).toBeLessThan(0.01);
  const rows = await listen(page, drawn - 1, 2.5), first = rows.find((r, i) => r.head > drawn - 0.7 && rows.slice(i, i + 8).every((x) => x.ring > -40))!;
  expect(note(rows, drawn - 0.8, drawn - 0.1), "before it").toBeLessThan(-45);
  expect(note(rows, drawn + 0.1, drawn + 1), "after it").toBeGreaterThan(-32);
  expect(Math.abs(first.head - drawn), "when it is first heard").toBeLessThan(0.12);
  // off while it plays, and on again
  await listen(page, drawn + 0.2, 0, async () => {
    await page.keyboard.press("u"); await page.waitForTimeout(400);
    const h = (await snap(page)).headC; await page.waitForTimeout(400);
    const quiet = await page.evaluate(() => (window as unknown as Win).tap.rows);
    const off = note(quiet, h, 99);
    expect(off, "off").toBeLessThan(-45);
    await page.keyboard.press("u"); await page.waitForTimeout(300);
    const again = (await snap(page)).headC; await page.waitForTimeout(300);
    expect(note(await page.evaluate(() => (window as unknown as Win).tap.rows), again, 99) - off, "on again: the note dies away meanwhile, so it is held to the quiet").toBeGreaterThan(10);
  });
  // the same in cutting
  await seek(page, drawn - 0.5);
  await page.keyboard.press("b");
  await page.evaluate(() => { (window as unknown as Win).tap.rows = []; });
  await page.keyboard.press("Space");
  await expect.poll(async () => (await snap(page)).headC, { timeout: SETTLE }).toBeGreaterThan(drawn + 0.6);
  await page.keyboard.press("Space");
  expect(note(await page.evaluate(() => (window as unknown as Win).tap.rows), drawn + 0.1, 99), "in cutting").toBeGreaterThan(-35);
});

test("the button: a double click is one, and the address says the mode", async ({ page }) => {
  const on = async (): Promise<boolean> => (await snap(page)).music.mode;
  await page.locator("#musicMode").dblclick();
  expect(await on()).toBe(true);
  expect(new URL(page.url()).hash).toMatch(/^#project=.+&comp=.+&music=1$/);
  await page.reload();
  await expect.poll(on, { timeout: SETTLE }).toBe(true);
  await expect(page.locator("#music")).toBeVisible();
  await page.locator("#musicMode").click();
  expect(await on()).toBe(false);
  expect(page.url()).not.toContain("music=");
  // from outside, with a time
  const link = `${page.url()}&t=36&music=1`;
  await page.goto("about:blank");
  await page.goto(link);
  await page.waitForFunction(() => typeof (window as unknown as Win).__fst === "function");
  await expect.poll(on, { timeout: SETTLE }).toBe(true);
  expect((await snap(page)).headC).toBeCloseTo(36, 1);
  const { cam } = await frame(page);
  expect(cam.left).toBeLessThan(36);
});

test("while cutting, a strip says where there is music and whether it is heard; a click on it goes there", async ({ page }) => {
  const strip = page.locator("#musicstrip"), button = page.locator("#musicOn");
  await expect(strip).toBeVisible();
  await expect(button).toBeHidden();
  // all of it in view
  await page.locator(".zoom[data-z=\"10\"]").click();
  await expect.poll(async () => (await snap(page)).music.strip?.boxes.length, { timeout: SETTLE }).toBe(3);
  const { x, y } = (await strip.boundingBox())!, { strip: was, beds: all } = (await snap(page)).music, [, box] = was!.boxes;
  expect([was!.heard, was!.boxes.map((b) => b.bed.id)]).toEqual([true, all.map((b) => b.id)]);
  await page.keyboard.press("u");
  await expect.poll(async () => (await snap(page)).music.strip?.heard).toBe(false);
  await strip.hover({ position: { x: box.x + 3, y: 8 } });
  await expect(strip).toHaveAttribute("title", /click to work on it in Music mode\nThe music is muted: u turns it on/);
  await page.mouse.click(x + box.x + box.w / 2, y + 8);
  const now = await snap(page);
  expect(now.music.mode).toBe(true);
  expect(now.headC).toBeGreaterThan(box.bed.start);
  expect(now.headC).toBeLessThan(box.bed.end);
  await expect(strip).toBeHidden();
  await expect(button).toHaveText("muted");
  await button.click();
  await expect(button).toHaveText("sound on");
  await page.keyboard.press("b");
  expect((await snap(page)).music.strip?.heard).toBe(true);
});

test("playback goes on past the last word to the end of the music", async ({ page }) => {
  await mode(page);
  const { total } = await snap(page), end = (await beds(page))[2].end;
  expect(end).toBeGreaterThan(total + 3);
  const rows = await listen(page, total - 1.5, 3);
  expect(note(rows, total + 0.7, total + 1.4)).toBeGreaterThan(-30);
  expect(Math.max(...rows.map((r) => r.head))).toBeGreaterThan(total + 1);
});

test("above 1x the music is off until it is asked for", async ({ page }) => {
  await mode(page);
  await page.locator("#speed").selectOption("1.5");
  await expect(page.locator("#musicOn")).not.toHaveClass(/on/);
  const lands = 16.04;
  // at a speed an element plays a file, so it is the file that is measured, where the element is in it
  const inFile = async (): Promise<number> => {
    await seek(page, lands - 0.5);
    await page.keyboard.press("Space");
    await expect.poll(async () => (await snap(page)).headC, { timeout: 60_000 }).toBeGreaterThan(lands - 0.3);
    const got = await page.evaluate(async ({ at, hz }) => {
      const { tap, __fst } = window as unknown as Win, el = tap.el!, from = el.currentTime + (at - __fst().headC);
      const wav = await new OfflineAudioContext(1, 1, 16_000).decodeAudioData(await (await fetch(el.currentSrc)).arrayBuffer()), d = wav.getChannelData(0);
      let re = 0, im = 0; const n = 1_600, i0 = Math.round(from * 16_000);
      for (let i = 0; i < n; i++) { const a = (2 * Math.PI * hz * i) / 16_000; re += d[i0 + i] * Math.cos(a); im += d[i0 + i] * Math.sin(a); }
      return (2 * Math.hypot(re, im)) / n;
    }, { at: lands + 0.4, hz: RING });
    await page.keyboard.press("Space");
    return got;
  };
  expect(await inFile()).toBeLessThan(0.01);
  await page.keyboard.press("u");
  await expect(page.locator("#musicOn")).toHaveClass(/on/);
  expect(await inFile()).toBeGreaterThan(0.15);
  await page.locator("#speed").selectOption("1");
  await expect(page.locator("#musicOn")).toHaveClass(/on/);
});

test("a bed goes with a drag of its middle, to a word, and ⌥ is anywhere; a click moves nothing", async ({ page }) => {
  await mode(page);
  await lookAt(page, 40);
  const before = await all(page), was = await spans(page), at = await middle(page, 1);
  await page.mouse.click(at.x, at.y);
  expect(await all(page)).toEqual(before);
  let guide = "";
  await drag(page, at.x, at.y, 100, 0, async () => { guide = (await frame(page)).guide?.says ?? ""; });
  await expect.poll(async () => (await spans(page))[1][0], { timeout: SETTLE }).not.toBe(was[1][0]);
  const now = await spans(page);
  expect(guide).toMatch(/^(starts|lands) /);
  expect(Math.abs(now[1][0] - was[1][0] - 100 / 60)).toBeLessThanOrEqual(10.5 / 60);
  expect([now[0], now[2], round(now[1][1] - now[1][0])]).toEqual([was[0], was[2], round(was[1][1] - was[1][0])]);
  await undo(page, before);
  await page.keyboard.down("Alt");
  const again = await middle(page, 1);
  await drag(page, again.x, again.y, 77);
  await page.keyboard.up("Alt");
  await expect.poll(async () => round((await spans(page))[1][0] - was[1][0]), { timeout: SETTLE }).toBe(round(77 / 60));
  await undo(page, before);
});

/** Where the picture has a bed, at the moment the bed is no longer at `from`. */
const drawnOnce = (page: Page, nth: number, from: number): Promise<{ is: number; drawn: number }> => page.evaluate(([nth, from]) => new Promise((done) => {
  const t = setInterval(() => {
    const m = (window as unknown as Win).__fst().music, bed = m.beds[nth];
    if (Math.abs(bed.start - from) < 0.01) return;
    clearInterval(t);
    done({ is: bed.start, drawn: m.frame!.music.beds.find((b) => b.bed.id === bed.id)!.bed.start });
  }, 1);
}), [nth, from]);

test("a move and its undo are in the picture as soon as they are made: the next drag goes from there", async ({ page }) => {
  await mode(page);
  await lookAt(page, 40);
  const start = (await beds(page))[1].start, at = await middle(page, 1);
  const moved = drawnOnce(page, 1, start);
  await drag(page, at.x, at.y, 100);
  const there = await moved;
  expect(there.drawn).toBeCloseTo(there.is, 3);
  const undone = drawnOnce(page, 1, there.is);
  await page.keyboard.press("ControlOrMeta+z");
  const back = await undone;
  expect([back.is, back.drawn]).toEqual([start, start]);
});

test("the volume line sets the level of all of a bed", async ({ page }) => {
  await mode(page);
  const before = await all(page), { box } = await middle(page, 0), c = await canvas(page), line = box.line[0];
  await drag(page, c.x + box.x + 60, c.y + line.y, 0, 60);
  await expect.poll(async () => (await beds(page))[0].layers.map((l) => l.gain < 0.5), { timeout: SETTLE }).toEqual([true, true]);
  const [a, b] = (await beds(page))[0].layers;
  expect(a.gain).toBeCloseTo(b.gain, 5);
  await undo(page, before);
});

test("an end makes a bed longer and shorter by whole bars, and the ending is whole", async ({ page }) => {
  await mode(page);
  await lookAt(page, 58);
  const before = await all(page), was = await beds(page), c = await canvas(page), f = await frame(page);
  let says = "";
  // 12 px inside the end is still the end; 2.4 bars is two
  await drag(page, (await xAt(page, was[1].end)) - 12, c.y + f.music.y + 200, 2.4 * 2 * 60 * (f.cam.pxps / 60), 0, async () => { says = (await frame(page)).said?.text ?? ""; });
  await expect.poll(async () => round((await beds(page))[1].end - was[1].end), { timeout: SETTLE }).toBe(4);
  const now = (await beds(page))[1], last = (b: Bed): number => b.layers[b.layers.length - 1].duration;
  expect(says).toContain("+2 bars");
  expect([round(now.start), round(last(now))]).toEqual([round(was[1].start), round(last(was[1]))]);
  await undo(page, before);
});

test("S splits, and the clip after it is pushed on to the beat, closer again, and back; no word is lost", async ({ page }) => {
  await mode(page);
  const [, second] = await beds(page), before = await all(page), s0 = await snap(page);
  await seek(page, second.start + 6);
  await page.keyboard.press("s");
  await expect.poll(async () => (await snap(page)).segs.length, { timeout: SETTLE }).toBe(s0.segs.length + 1);
  const split = await all(page), s1 = await snap(page);
  expect(s1.total).toBeCloseTo(s0.total, 5);
  expect(s1.music.beds.map((b) => round(b.start))).toEqual(s0.music.beds.map((b) => round(b.start)));
  await lookAt(page, second.start + 8);
  const clipOf = async (): Promise<{ clip: Clip; x: number }> => (await frame(page)).voice.clips.find((k) => Math.abs(k.clip.start - k.clip.space - second.start - 6) < 0.6)!;
  const box = await canvas(page), c = await clipOf(), y = box.y + (await frame(page)).voice.y + 30;
  let seen: Frame | null = null;
  await drag(page, box.x + c.x + 40, y, 118, 0, async () => { seen = await frame(page); });
  const held = seen as Frame | null;
  expect(held?.grid.some((g) => g.bar)).toBe(true);
  expect(held?.said?.text).toMatch(/s of space/);
  await expect.poll(async () => (await clipOf()).clip.space, { timeout: SETTLE }).toBeGreaterThan(1);
  const opened = await all(page), s2 = await snap(page), long = (await clipOf()).clip.space;
  expect(s2.total).toBeCloseTo(s0.total + long, 3);
  // the bed under it stays; the one after goes along
  expect(s2.music.beds.map((b) => round(b.start))).toEqual([round(s0.music.beds[0].start), round(second.start), round(s0.music.beds[2].start + long)]);
  // a bar's drag to the left takes some of it, a long one all of it and no more
  await drag(page, box.x + (await clipOf()).x + 40, y, -30);
  await expect.poll(async () => (await clipOf()).clip.space, { timeout: SETTLE }).toBeLessThan(long);
  const less = await all(page);
  await drag(page, box.x + (await clipOf()).x + 40, y, -400);
  await expect.poll(async () => (await snap(page)).total, { timeout: SETTLE }).toBeCloseTo(s0.total, 3);
  expect(speech(await snap(page))).toEqual(speech(s1));
  await undo(page, less);
  await undo(page, opened);
  await undo(page, split);
  await undo(page, before);
});
