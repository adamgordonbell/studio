import { describe, it, expect } from "vitest";
import { deckSceneDefaults, DECK_EXIT_MS, type SceneDeck } from "../src/deck/scene-defaults";
import type { Phrase } from "../src/types/timeline";

interface Act {
  verb: string;
  anchor: number | "^";
  [k: string]: unknown;
}

/**
 * A paragraph with an anchor every second from startMs; `active` is its standalone `> active …`. `marks` says what
 * made each anchor: `i` italic (a click), `b` bold (only a time); a number of anchors means all italic.
 */
const para = (startMs: number, marks: number | string, actions: Act[] = [], active?: string): Phrase => {
  const kinds = typeof marks === "number" ? "i".repeat(marks) : marks;
  return {
    startMs,
    endMs: startMs + kinds.length * 1000 + 1000,
    anchors: kinds.split("").map((k, i) => ({
      index: i + 1,
      startMs: startMs + i * 1000,
      endMs: startMs + i * 1000 + 300,
      marker: k === "b" ? "bold" : "italic",
    })),
    actions,
    directives: active ? { active } : {},
  } as unknown as Phrase;
};

const deck = (over: Partial<SceneDeck["index"]> = {}, padMs?: number): SceneDeck => ({
  name: "deck",
  padMs,
  index: { names: { agenda: 1, detail: 2 }, steps: [], exit: [], clicks: [], ...over },
});
const added = (p: Phrase, verb: string) =>
  (p.actions as unknown as Act[]).filter((a) => a.verb === verb && a.deck === "deck");
/** Every click in the paragraph, written or italic, by anchor */
const allClicks = (p: Phrase) =>
  (p.actions as unknown as Act[])
    .filter((a) => a.verb === "click")
    .map((a) => a.anchor)
    .sort();

describe("deck scene defaults", () => {
  it("a slide cue on a phrase makes the paragraph's later italic phrases its clicks", () => {
    const p = para(10_000, 4, [{ verb: "slide", anchor: 1, slideName: "agenda", click: 0 }]);
    deckSceneDefaults([p], [deck()]);
    expect(added(p, "click").map((a) => [a.anchor, a.padStart, a.noSettle])).toEqual([
      [2, -150, undefined],
      [3, -150, undefined],
      [4, -150, undefined],
    ]);
  });

  it("a bold phrase is only a time: it never clicks", () => {
    const p = para(0, "bbibi", [{ verb: "slide", anchor: 1, slideName: "agenda", click: 0 }]);
    deckSceneDefaults([p], [deck()]);
    expect(added(p, "click").map((a) => a.anchor)).toEqual([3, 5]);
    const standalone = para(0, "bbb", [{ verb: "slide", anchor: "^", slideName: "agenda", click: 0 }], "deck");
    deckSceneDefaults([standalone], [deck()]);
    expect(added(standalone, "click")).toEqual([]);
  });

  it("a second slide cue in the paragraph starts over; an italic phrase with another cue still clicks", () => {
    const p = para(0, 5, [
      { verb: "slide", anchor: 1, slideName: "agenda", click: 0 },
      { verb: "slide", anchor: 3, slideName: "detail", click: 0 },
      { verb: "img", anchor: 4 },
    ]);
    deckSceneDefaults([p], [deck()]);
    expect(added(p, "click").map((a) => a.anchor)).toEqual([2, 4, 5]);
  });

  it("an italic phrase with its own click or step cue clicks once, as written", () => {
    const p = para(0, 3, [
      { verb: "slide", anchor: 1, slideName: "agenda", click: 0 },
      { verb: "click", anchor: 2, count: 1 },
    ]);
    deckSceneDefaults([p], [deck()]);
    expect(added(p, "click").map((a) => a.anchor)).toEqual([3]);
  });

  it("a spelling fix ([spoken|shown]) is numbered like an anchor but is never a click", () => {
    const p = para(10_000, 3, [{ verb: "slide", anchor: 1, slideName: "agenda", click: 0 }]);
    const fix = p.anchors[1] as { rewrite?: boolean; marker?: string };
    fix.rewrite = true;
    delete fix.marker;
    deckSceneDefaults([p], [deck()]);
    expect(added(p, "click").map((a) => a.anchor)).toEqual([3]);
  });

  it("that scene ends with its paragraph, and stops at the slide's click count, with a warning", () => {
    const first = para(0, 4, [{ verb: "slide", anchor: 1, slideName: "agenda", click: 0 }]);
    const next = para(10_000, 2);
    const warnings = deckSceneDefaults([first, next], [deck({ clicks: [2] })]);
    expect(added(first, "click").map((a) => a.anchor)).toEqual([2, 3]);
    expect(added(next, "click")).toEqual([]);
    expect(warnings.map((w) => w.rule)).toEqual(["italic-no-click", "italic-no-click", "italic-no-click"]);
  });

  it("italic clicks and written clicks add up, in time order, against the slide's clicks", () => {
    // [2] italic, [3] bold with a written click, [4] italic, [5] italic: the slide has 3 clicks
    const p = para(0, "iibii", [
      { verb: "slide", anchor: 1, slideName: "agenda", click: 0 },
      { verb: "click", anchor: 3, count: 1 },
    ]);
    const warnings = deckSceneDefaults([p], [deck({ clicks: [3] })]);
    expect(allClicks(p)).toEqual([2, 3, 4]);
    expect(warnings.map((w) => w.rule)).toEqual(["italic-no-click"]);
  });

  it("a written click doesn't stop a standalone scene's italic clicks in later paragraphs", () => {
    const scene = para(
      0,
      "bi",
      [
        { verb: "slide", anchor: "^", slideName: "agenda", click: 0 },
        { verb: "click", anchor: 1, count: 1 },
      ],
      "deck",
    );
    const later = para(10_000, 2);
    deckSceneDefaults([scene, later], [deck({}, 0)]);
    expect(allClicks(scene)).toEqual([1, 2]);
    expect(added(later, "click").map((a) => a.anchor)).toEqual([1, 2]);
  });

  it("a standalone slide scene clicks on every italic phrase and plays the exit step before the deck leaves", () => {
    const index = { steps: [["start", "a", "b", "out"]], exit: ["out"] };
    const scene = para(0, 2, [{ verb: "slide", anchor: "^", slideName: "agenda", click: 0 }], "deck pip=head");
    const after = para(10_000, 1, [], "head");
    deckSceneDefaults([scene, after], [deck(index, 0)]);
    expect(added(scene, "click").map((a) => [a.anchor, a.noSettle])).toEqual([
      [1, true],
      [2, true],
    ]);
    expect(added(after, "step").map((a) => [a.stepName, a.padStart])).toEqual([["out", -DECK_EXIT_MS]]);
  });
});

import { deckSfx } from "../src/deck/sfx";

describe("deck sounds", () => {
  const sounds = (p: Phrase) =>
    (p.actions as unknown as Act[]).filter((a) => a.verb === "sfx").map((a) => [a.anchor, a.src, a.padStart]);
  const found = (name: string) => (name === "gone" ? undefined : `brand/sfx/${name}.mp3`);

  it("a slide's sound plays where a cue arrives on it, with the cue's pad; steps play their own", () => {
    const d = deck({ steps: [["start", "open", "i1"], undefined], sfx: [{ in: "whoosh", i1: "pop" }, undefined] });
    const p = para(0, 3, [
      { verb: "slide", anchor: "^", slideName: "agenda", click: 0, padStart: 200 },
      { verb: "step", anchor: 1, stepName: "open" },
      { verb: "step", anchor: 2, stepName: "i1" },
      { verb: "slide", anchor: 3, slideName: "detail", click: 0 },
    ]);
    deckSfx([p], [d], found);
    expect(sounds(p)).toEqual([
      ["^", "brand/sfx/whoosh.mp3", 200],
      [2, "brand/sfx/pop.mp3", -150],
    ]);
  });

  it("`*` covers the steps not named, across paragraphs; italic clicks count", () => {
    const d = deck({ sfx: [{ "*": "click" }, undefined] });
    const a = para(0, 3, [{ verb: "slide", anchor: 1, slideName: "agenda", click: 0 }]);
    deckSceneDefaults([a], [d]);
    deckSfx([a], [d], found);
    expect(sounds(a).map((s) => s[0])).toEqual([2, 3]);
  });

  it("a sound that isn't on disk is an error naming it", () => {
    const d = deck({ sfx: [{ in: "gone" }, undefined] });
    const p = para(0, 1, [{ verb: "slide", anchor: "^", slideName: "agenda", click: 0 }]);
    expect(() => {
      deckSfx([p], [d], found);
    }).toThrow(/gone/);
  });
});
