import type { Locator, Page } from "playwright";

/**
 * The match to aim at: the first one whose box is on screen (labels like "staging" appear in the
 * graph, the tables below the fold, tooltips…), else the first visible one.
 */
export async function pick(page: Page, target: Locator): Promise<Locator> {
  const vp = page.viewportSize()!;
  const all = target.filter({ visible: true });
  const n = Math.min(await all.count(), 40);
  for (let i = 0; i < n; i++) {
    const b = await all.nth(i).boundingBox();
    if (b && b.width > 0 && b.y >= 0 && b.y + b.height <= vp.height && b.x >= 0 && b.x + b.width <= vp.width)
      return all.nth(i);
  }
  return all.first();
}
