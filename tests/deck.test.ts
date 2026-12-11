import { describe, it, expect } from "vitest";
import { deckClicks, deckCues, isDeckSrc } from "../src/deck/materialize";
import type { FlatAction } from "../src/types/timeline";

const click = (startMs: number, extra: Partial<FlatAction> = {}): FlatAction => ({
  verb: "click",
  startMs,
  count: 1,
  padStart: -150,
  ...extra,
});
const slide = (startMs: number, n: number, k = 0, extra: Partial<FlatAction> = {}): FlatAction => ({
  verb: "slide",
  startMs,
  slide: n,
  click: k,
  padStart: -150,
  ...extra,
});

describe("deck tracks", () => {
  it("a VIDEO whose source is a markdown file is a deck", () => {
    expect(isDeckSrc("../slides/slides.md")).toBe(true);
    expect(isDeckSrc("head.mp4")).toBe(false);
  });

  it("folds slide and click cues into absolute states, applying pad", () => {
    const clicks = deckClicks([slide(1000, 6), click(2000), click(3000, { count: 2 }), slide(5000, 7, 1)], "main", [
      "main",
    ]);
    expect(clicks).toEqual([
      { atMs: 0, slide: 1, click: 0 },
      { atMs: 850, slide: 6, click: 0 },
      { atMs: 1850, slide: 6, click: 1 },
      { atMs: 2850, slide: 6, click: 3 },
      { atMs: 4850, slide: 7, click: 1 },
    ]);
  });

  it("applies cues in time order, not script order", () => {
    // a pad pulls the second click in front of the first; clicks are relative, so the states agree
    const clicks = deckClicks([slide(1000, 6), click(3000), click(4000, { padStart: -2000 })], "main", ["main"]);
    expect(clicks.map((c) => [c.atMs, c.click])).toEqual([
      [0, 0],
      [850, 0],
      [2000, 1],
      [2850, 2],
    ]);
  });

  it("collapses cues on one instant into the later state", () => {
    const clicks = deckClicks([slide(1000, 6), click(1000)], "main", ["main"]);
    expect(clicks).toEqual([
      { atMs: 0, slide: 1, click: 0 },
      { atMs: 850, slide: 6, click: 1 },
    ]);
  });

  it("a change the deck opens on fires before the cut to it, so the cut lands on the settled slide", () => {
    const active = (startMs: number, name: string, extra: Partial<FlatAction> = {}): FlatAction => ({
      verb: "active",
      startMs,
      name,
      ...extra,
    });
    const clicks = deckClicks(
      [
        slide(1000, 4),
        active(0, "main"),
        active(4000, "head"),
        active(10000, "main"),
        slide(10000, 5), // on the cut's word: fires 800 ms before it
        click(10100), // same word, a beat later: rides along
        click(13000), // later: stays put
        active(20000, "main", { pip: "head" }), // still on screen: not a cut to the deck
        slide(20000, 6),
      ],
      "main",
      ["main"],
    );
    expect(clicks).toEqual([
      { atMs: 0, slide: 1, click: 0 },
      { atMs: 850, slide: 4, click: 0 },
      { atMs: 9200, slide: 5, click: 1 },
      { atMs: 12850, slide: 5, click: 2 },
      { atMs: 19850, slide: 6, click: 0 },
    ]);
  });

  it("needs deck= when there is more than one deck", () => {
    expect(() => deckClicks([click(1000)], "a", ["a", "b"])).toThrow(/deck=/);
    const a = deckClicks([click(1000, { deck: "a" }), click(2000, { deck: "b" })], "a", ["a", "b"]);
    expect(a).toHaveLength(2);
  });
});

describe("deck cues (the review sheet's list)", () => {
  const active = (startMs: number, name: string): FlatAction => ({ verb: "active", startMs, name });

  it("lists each cue where it fires — pad and the settle before a cut to the deck included — with the state it moves to", () => {
    const actions = [
      slide(1000, 4),
      active(0, "main"),
      active(4000, "head"),
      active(10000, "main"),
      slide(10000, 5), // on the cut's word: fires 800 ms before it
      click(10100), // same word, a beat later: rides along
      click(13000),
    ];
    const cues = deckCues(actions, "main", ["main"]);
    expect(cues.map((c) => [c.atMs, c.slide, c.click, c.action.verb])).toEqual([
      [850, 4, 0, "slide"],
      [9200, 5, 0, "slide"],
      [9200, 5, 1, "click"],
      [12850, 5, 2, "click"],
    ]);
    expect(cues[1].action).toBe(actions[4]);
  });

  it("is the list deckClicks folds: same instants, same final states", () => {
    const actions = [slide(1000, 6), click(1000), click(3000), click(4000, { padStart: -2000 }), slide(5000, 7, 1)];
    const cues = deckCues(actions, "main", ["main"]);
    const folded = deckClicks(actions, "main", ["main"]);
    // every state deckClicks renders is the last cue on its instant
    const lastPerInstant = [
      ...new Map(cues.map((c) => [c.atMs, { atMs: c.atMs, slide: c.slide, click: c.click }])).values(),
    ];
    expect(folded).toEqual([{ atMs: 0, slide: 1, click: 0 }, ...lastPerInstant]);
  });

  it("applies the one missing-deck policy: a cue without deck= needs a single deck", () => {
    expect(() => deckCues([click(1000)], "a", ["a", "b"])).toThrow(/deck=/);
    expect(() => deckCues([click(1000, { deck: "c" })], "a", ["a", "b"])).toThrow(/no deck named "c"/);
    expect(deckCues([click(1000, { deck: "a" }), click(2000, { deck: "b" })], "a", ["a", "b"])).toHaveLength(1);
  });
});

describe("named slides and steps", () => {
  const index = { names: { intro: 1, release: 2 }, steps: [undefined, ["merge", "dev", "approve"]] };
  const named = (startMs: number, verb: "slide" | "step", extra: Partial<FlatAction>): FlatAction =>
    ({ verb, startMs, endMs: startMs, anchor: 0, ...extra }) as unknown as FlatAction;

  it("resolves slide names and step names to numbers", () => {
    const clicks = deckClicks(
      [
        named(1000, "slide", { slideName: "release", stepName: "dev" }),
        named(2000, "step", { stepName: "approve" }),
        named(3000, "step", { stepName: "merge" }), // back is fine
        named(4000, "slide", { slideName: "intro", click: 0 }),
      ],
      "d",
      ["d"],
      index,
    );
    expect(clicks.map(({ slide, click }) => [slide, click])).toEqual([
      [1, 0],
      [2, 1],
      [2, 2],
      [2, 0],
      [1, 0],
    ]);
  });

  it("names what's missing", () => {
    expect(() => deckCues([named(1000, "slide", { slideName: "nope", click: 0 })], "d", ["d"], index)).toThrow(
      /no slide named "nope" \(named: intro, release\)/,
    );
    expect(() =>
      deckCues(
        [named(1000, "slide", { slideName: "release", click: 0 }), named(2000, "step", { stepName: "ship" })],
        "d",
        ["d"],
        index,
      ),
    ).toThrow(/slide 2 has no step "ship" \(steps: merge, dev, approve\)/);
    expect(() => deckCues([named(1000, "step", { stepName: "x" })], "d", ["d"], index)).toThrow(
      /no steps: frontmatter/,
    );
  });
});
