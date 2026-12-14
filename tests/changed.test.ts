import { describe, it, expect } from "vitest";
import { changedWindows, deckDiff, mergeWindows, type Built } from "../src/changed";
import type { Composition } from "../src/types/composition";
import { NATIVE_PICTURE } from "../src/render/native";

const DECK = "out/deck-main/main.mp4";
const comp = (entries: Composition["layers"][number]["entries"], durationMs = 60000): Composition =>
  ({
    name: "t",
    durationMs,
    width: 1920,
    height: 1080,
    theme: {},
    layers: [{ name: "video", zIndex: 0, entries }],
  }) as unknown as Composition;
const deckEntry = (startMs: number, endMs: number) =>
  ({ startMs, endMs, component: "video", props: { src: DECK, sourceStartMs: startMs } }) as never;
const title = (startMs: number, text: string) =>
  ({ startMs, endMs: startMs + 2000, component: "title", props: { text } }) as never;
const clicks = (...at: [number, number, number][]) => at.map(([atMs, slide, click]) => ({ atMs, slide, click }));
const built = (entries: never[], cs = clicks([0, 1, 0]), global = "g1", slides = ["s1", "s2", "s3"]): Built => ({
  composition: comp(entries),
  decks: { main: { src: DECK, global, slides, clicks: cs } },
});

describe("render --changed", () => {
  it("merges windows that overlap or sit close together", () => {
    expect(
      mergeWindows([
        [5000, 6000],
        [0, 1000],
        [2000, 3000],
        [20000, 21000],
      ]),
    ).toEqual([
      [0, 6000],
      [20000, 21000],
    ]);
  });

  it("a moved click changes the deck from the earlier of its two times to the next click", () => {
    const a = clicks([0, 1, 0], [10000, 1, 1], [20000, 2, 0]);
    const b = clicks([0, 1, 0], [12000, 1, 1], [20000, 2, 0]);
    expect(deckDiff(a, b, 60000)).toEqual([[10000, 20000]]);
  });

  it("a state entered from somewhere else is a change, even at the same time", () => {
    const a = clicks([0, 1, 0], [10000, 1, 1], [20000, 2, 0]);
    const b = clicks([0, 1, 0], [10000, 1, 2], [20000, 2, 0]);
    // 1:2 instead of 1:1 from 10 s, and slide 2 is entered from 1:2 instead of 1:1
    expect(deckDiff(a, b, 60000)).toEqual([[10000, 60000]]);
  });

  it("only counts deck changes where an entry shows the deck", () => {
    const e = [deckEntry(0, 15000), deckEntry(30000, 60000)];
    const prev = built(e, clicks([0, 1, 0], [10000, 1, 1], [20000, 2, 0]));
    const cur = built(e, clicks([0, 1, 0], [12000, 1, 1], [20000, 2, 0]));
    expect(changedWindows(prev, cur)).toEqual({ windows: [[10000, 15000]] });
  });

  it("an edited entry changes its old and new spans", () => {
    const prev = built([deckEntry(0, 60000), title(10000, "a")]);
    const cur = built([deckEntry(0, 60000), title(30000, "a")]);
    expect(changedWindows(prev, cur)).toEqual({
      windows: [
        [10000, 12000],
        [30000, 32000],
      ],
    });
  });

  it("nothing changed → no windows", () => {
    const b = built([deckEntry(0, 60000), title(10000, "a")]);
    expect(changedWindows(b, structuredClone(b))).toEqual({ windows: [] });
  });

  it("an edited slide changes only where it shows, and the entry into the slide after it", () => {
    const e = [deckEntry(0, 60000)];
    const cs = clicks([0, 1, 0], [10000, 2, 0], [20000, 2, 1], [30000, 3, 0], [40000, 1, 0]);
    expect(changedWindows(built(e, cs), built(e, cs, "g1", ["s1", "s2*", "s3"]))).toEqual({
      windows: [[10000, 40000]],
    });
  });

  it("an edited component or style changes every span that shows the deck", () => {
    const e = [deckEntry(5000, 15000), title(40000, "a")];
    expect(changedWindows(built(e), built(e, undefined, "g2"))).toEqual({ windows: [[5000, 15000]] });
  });

  it("another engine is a full render, and no engine recorded is Remotion", () => {
    const prev = built([deckEntry(0, 60000)]);
    const native: Built = { ...prev, engine: "native" };
    expect(changedWindows(prev, native).full).toBe("engine changed (remotion → native)");
    expect(changedWindows(native, { ...prev, engine: "remotion" }).full).toBe("engine changed (native → remotion)");
    expect(changedWindows(native, native)).toEqual({ windows: [] });
    expect(changedWindows(prev, { ...prev, engine: "remotion" })).toEqual({ windows: [] });
  });

  it("a native output from before limited-range encoding is rendered in full once", () => {
    const prev: Built = { ...built([deckEntry(0, 60000)]), engine: "native" }; // no picture: full-range yuvj420p
    const cur: Built = { ...prev, picture: NATIVE_PICTURE };
    expect(changedWindows(prev, cur).full).toBe(`picture encoding changed (yuvj420p bt601 pc → ${NATIVE_PICTURE})`);
    expect(changedWindows(cur, cur)).toEqual({ windows: [] });
    // Remotion records none, before or after
    const remotion = built([deckEntry(0, 60000)]);
    expect(changedWindows(remotion, { ...remotion, engine: "remotion" })).toEqual({ windows: [] });
  });

  it("a new duration is a full render", () => {
    const prev = built([]);
    const cur: Built = { ...prev, composition: comp([], 61000) };
    expect(changedWindows(prev, cur).full).toMatch(/duration/);
  });
});

describe("render --changed, fonts", () => {
  const font = (sha256: string) => [
    { family: "Montserrat", weight: 700, style: "normal" as const, path: "studio:Montserrat-Bold.ttf", sha256 },
  ];
  const withFonts = (entries: never[], sha: string): Built => ({
    composition: { ...comp(entries), fonts: font(sha), fontFallback: ["Noto Color Emoji"] },
    decks: {},
  });
  const caption = { startMs: 4000, endMs: 9000, component: "caption", props: { pages: [] } } as never;

  it("a font file whose hash changed re-renders the entries that draw text, and not the pictures", () => {
    const e = [deckEntry(0, 60000), caption, title(20000, "Hi")];
    expect(changedWindows(withFonts(e, "a"), withFonts(e, "b"))).toEqual({
      windows: [
        [4000, 9000],
        [20000, 22000],
      ],
    });
  });

  it("the same fonts change nothing", () => {
    const e = [deckEntry(0, 60000), caption];
    expect(changedWindows(withFonts(e, "a"), withFonts(e, "a"))).toEqual({ windows: [] });
  });
});
