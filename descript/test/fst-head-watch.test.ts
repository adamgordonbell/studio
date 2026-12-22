/** When the pages are told that someone else moved the project, and when that is over (cli/fst/head-watch.ts). */
import { describe, expect, it } from "vitest";
import { headWatch, type KnownHead } from "../cli/fst/head-watch.js";

function setup() {
  const known: KnownHead = { opening: {}, projectId: "p", headRef: "ours", inflight: 0, pending: 0 };
  const at = { live: "ours", resting: false, told: 0, asked: 0, answer: null as Promise<void> | null };
  const w = headWatch({
    known: () => ({ ...known }),
    live: async () => {
      at.asked++;
      const { live } = at;
      await at.answer;
      return live;
    },
    resting: () => at.resting,
    tell: () => void at.told++,
  });
  return { w, known, at };
}
const soon = () => new Promise((r) => setTimeout(r, 1));

describe("headWatch", () => {
  it("tells once, and stays diverged until the project is loaded again", async () => {
    const { w, at } = setup();
    await w.poll();
    expect([w.diverged(), at.told]).toEqual([false, 0]);
    at.live = "theirs";
    await w.poll();
    await w.poll();
    expect([w.diverged(), at.told]).toEqual([true, 1]);
    w.opened();
    expect(w.diverged()).toBe(false);
  });

  it("a new page is told of a divergence there is, which holds all the while", async () => {
    const { w, at } = setup();
    at.live = "theirs";
    await w.poll();
    at.resting = true;
    w.newPage();
    expect(w.diverged()).toBe(true);
    await soon();
    expect([w.diverged(), at.told]).toEqual([true, 2]);
  });

  it("a stale base on a save is proof, without a look", async () => {
    const { w, at } = setup();
    w.proven();
    await w.poll();
    expect([w.diverged(), at.told, at.asked]).toEqual([true, 1, 0]);
  });

  it("an answer that comes after a load is about the project before", async () => {
    const { w, at, known } = setup();
    let arrive!: () => void;
    at.live = "theirs";
    at.answer = new Promise((r) => (arrive = r));
    const poll = w.poll();
    known.opening = {};
    w.opened();
    arrive();
    await poll;
    expect([w.diverged(), at.told]).toEqual([false, 0]);
  });

  it("an edit of ours on its way is no foreign one", async () => {
    const { w, at, known } = setup();
    at.live = "ours, a moment later";
    known.pending = 1;
    await w.poll();
    expect(w.diverged()).toBe(false);
  });
});
