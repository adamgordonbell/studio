/**
 * fst-play-ahead.spec.ts — the audio of the next minute is fetched while this one plays, so a slow line does
 * not stop playback at the join.
 */
import { test, expect } from "./fst-offline-server.js";

interface Snap { headC: number; total: number; playing: boolean; segs: unknown[] }
type Win = { __fst?(): Snap; __audLog: { ev: string; a?: { c0?: number; c1?: number } }[] };

test("starting to play fetches the window after it too", async ({ page }) => {
  await page.goto("/");
  await page.waitForFunction(() => (window as unknown as Win).__fst?.().segs.length);
  await page.keyboard.press("Space");
  await page.waitForFunction(() => (window as unknown as Win).__audLog.some((e) => e.ev === "rp.ahead"));
  const { played, ahead, headC } = await page.evaluate(() => {
    const w = window as unknown as Win, of = (ev: string) => w.__audLog.find((e) => e.ev === ev)?.a;
    return { played: of("rp.play"), ahead: of("rp.ahead"), headC: w.__fst!().headC };
  });
  expect(ahead!.c0).toBeCloseTo(played!.c1!, 1);
  expect(headC, "long before it is needed").toBeLessThan(played!.c1! - 30);
});

test("what a visit saved plays in the next with no audio from the server; what it did not, does not", async ({ page, browser, baseURL }) => {
  const ready = (p: typeof page) => p.waitForFunction(() => (window as unknown as Win).__fst?.().segs.length);
  const headAt = (p: typeof page) => p.evaluate(() => (window as unknown as Win).__fst!().headC);
  /** Open with no audio coming from the server, go near the end, and press play. */
  const playCutOff = async (p: typeof page): Promise<void> => {
    await p.route(/\/(audition|audio)\?/, (r) => r.abort());
    await p.goto("/");
    await ready(p);
    await p.locator("#goto").fill("1:10");
    await p.locator("#goto").press("Enter");
    await p.locator("#goto").blur();
    await p.keyboard.press("Space");
  };
  await page.goto("/");
  await ready(page);
  await expect(page.locator("#kept"), "nothing is fetched for a page only opened").toHaveCount(0);
  await page.keyboard.press("Space");
  await expect(page.locator("#kept")).toHaveText("⤓ 100%");

  await playCutOff(page);
  await expect.poll(() => headAt(page)).toBeGreaterThan(71);

  const other = await (await browser.newContext({ baseURL })).newPage();
  await playCutOff(other);
  await other.waitForFunction(() => (window as unknown as Win).__audLog.some((e) => e.ev === "rp.decodeFail"));
  expect(await headAt(other)).toBeCloseTo(70, 0);
  await other.context().close();
});

for (const [how, open] of [["throws", "() => { throw new Error('no storage'); }"], ["never answers", "() => ({})"]] as const) {
  test(`a browser whose storage ${how} still plays`, async ({ page }) => {
    await page.addInitScript(`IDBFactory.prototype.open = ${open}`);
    await page.goto("/");
    await page.waitForFunction(() => (window as unknown as Win).__fst?.().segs.length);
    await page.keyboard.press("Space");
    await expect.poll(() => page.evaluate(() => (window as unknown as Win).__fst!().headC)).toBeGreaterThan(1);
  });
}
