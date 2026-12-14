// Deck cues that collapse (src/deck/cue-lint.ts): two cues closer than COLLAPSE_MS show the first build for a frame or two.
import { describe, expect, it } from "vitest";
import { collapsedDeckCues, COLLAPSE_MS } from "../src/deck/cue-lint";
import type { FlatAction, Token } from "../src/types/timeline";

const click = (startMs: number, extra: Partial<FlatAction> = {}): FlatAction => ({
  verb: "click",
  startMs,
  count: 1,
  padStart: -150,
  ...extra,
});
const slide = (startMs: number, n: number): FlatAction => ({
  verb: "slide",
  startMs,
  slide: n,
  click: 0,
  padStart: -150,
});
const word = (text: string, startMs: number): Token => ({ text, startMs, endMs: startMs + 200 }) as Token;
const none = () => undefined;

describe("deck cues that collapse", () => {
  it("two clicks on adjacent words 0.05 s apart: a warning naming both words and how long the first shows", () => {
    const tokens = [word("run", 12_350), word("more", 12_400), word("idempotency", 13_900)];
    const w = collapsedDeckCues([slide(10_000, 3), click(12_350), click(12_400)], ["main"], none, { tokens });
    expect(w).toHaveLength(1);
    expect(w[0].rule).toBe("deck-cue-collapsed");
    expect(w[0].message).toMatch(/3:1 on "run" and 3:2 on "more" fire 0\.05 s apart/);
    expect(w[0].message).toMatch(/shows for 2 frames/);
    expect([w[0].startMs, w[0].endMs]).toEqual([12_200, 12_250]);
  });

  it("clicks far enough apart to be seen, and cues on one instant (folded on purpose), are left alone", () => {
    expect(collapsedDeckCues([slide(10_000, 3), click(10_220), click(10_440)], ["main"], none)).toEqual([]);
    expect(collapsedDeckCues([slide(10_000, 3), click(10_000)], ["main"], none)).toEqual([]);
    expect(collapsedDeckCues([slide(10_000, 3), click(10_000 + COLLAPSE_MS)], ["main"], none)).toEqual([]);
  });

  it("goes by when the cues fire, after pad: a pad that pulls a click onto the one before is caught", () => {
    const w = collapsedDeckCues([slide(9000, 3), click(10_000), click(10_500, { padStart: -560 })], ["main"], none);
    expect(w).toHaveLength(1);
    expect(w[0].message).toMatch(/3:1 on 0:10\.00 and 3:2 on 0:10\.50 fire 0\.09 s apart/);
  });

  it("a click just after its own slide arrives is not warned about (it builds as the slide comes in); a slide right after is", () => {
    expect(collapsedDeckCues([slide(10_000, 3), click(10_120)], ["main"], none)).toEqual([]);
    expect(collapsedDeckCues([slide(10_000, 3), slide(10_100, 4)], ["main"], none)).toHaveLength(1);
    expect(collapsedDeckCues([click(10_000), slide(10_050, 4)], ["main"], none)).toHaveLength(1);
  });

  it("each deck on its own", () => {
    const actions = [click(1000, { deck: "a" }), click(1050, { deck: "b" })];
    expect(collapsedDeckCues(actions, ["a", "b"], none)).toEqual([]);
  });
});
