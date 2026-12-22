/** client-click-guard.test.ts — a drag's trailing click is swallowed, and never the one after it. */
import { expect, it } from "vitest";
import { clickGuard } from "../client/click-guard.js";

function page() {
  let after: (() => void)[] = [], up: (() => void)[] = [];
  const run = (q: (() => void)[]): void => q.forEach((f) => f());
  const guard = clickGuard({ afterClick: (f) => after.push(f), onRelease: (f) => up.push(f) });
  return { guard, mouseup: () => { const q = up; up = []; run(q); }, settle: () => { const q = after; after = []; run(q); } };
}

it("a drag that ends on the canvas swallows its own click, once", () => {
  const p = page();
  p.guard.released();
  expect([p.guard.claimed(), p.guard.claimed()]).toEqual([true, false]);
});

it("a drag released off the canvas leaves the next click alone", () => {
  const p = page();
  p.guard.released(); p.settle();
  expect(p.guard.claimed()).toBe(false);
});

it("a press held a while still swallows its click; dragged off, it swallows nothing", () => {
  const p = page();
  p.guard.pressed(); p.settle(); p.mouseup();
  expect(p.guard.claimed()).toBe(true);
  p.settle();
  p.guard.pressed(); p.mouseup(); p.settle();
  expect(p.guard.claimed()).toBe(false);
});
