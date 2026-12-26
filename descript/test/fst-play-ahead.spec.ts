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
