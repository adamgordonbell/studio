/** tidy-page.test.ts — the page a judge reads and the marks that come back (lib/tidy-page.ts), and the pace beside it (lib/pace.ts). */
import { describe, expect, it } from "vitest";
import type { ToMute } from "../lib/filler-mutes.js";
import { paceLines, paceOf, turnsOf } from "../lib/pace.js";
import type { Heard, HeardWord } from "../lib/plays.js";
import type { IdRow } from "../lib/problem-loop.js";
import { besideGap, closeCalls, idsOnPage, judgePage, pauseHints, pausesToJudge, readMarks, spacesToJudge } from "../lib/tidy-page.js";

/** Words a half second long, one a second, but for where a time is given; `clip` says which clip and speaker. */
const said = (...list: [text: string, speaker: string, clip: string, at?: number][]): HeardWord[] => {
  let t = -1;
  return list.map(([text, speaker, clip, at]) => { t = at ?? t + 1; return { text, key: text, speaker, clip, start: t, end: t + 0.5 }; });
};
const words = said(["The", "Ann", "a"], ["end.", "Ann", "a"], ["So", "Ann", "b", 4], ["we", "Ann", "b"], ["left.", "Ann", "b"], ["Right.", "Bob", "c", 7]);
const clip = (id: string, start: number, end: number, from: number, ref = "tape") => ({ tau: { id, audioSegment: { mediaRefId: ref } }, start, end, source: [from, from + end - start] }) as unknown as Heard["clips"][number];
const clips = [clip("a", 0, 2, 100), clip("b", 2, 6.6, 160), clip("c", 6.6, 8, 164.6)], heard: Heard = { words, clips };
const row = (id: string, rule: string, compTime: number, compTimeEnd: number, more: object = {}) => ({ id, rule, compTime, compTimeEnd, message: "", ...more }) as unknown as IdRow;

describe("what is shown of a pause", () => {
  it("has the words on each side, and who says them where that changes", () => {
    expect(besideGap(words, 2, "pause")).toBe("Ann: The end. **[pause]** So we left. Bob: Right.");
    expect(besideGap(words, 5, "pause")).toBe("Ann: The end. So we left. **[pause]** Bob: Right.");
    expect(besideGap(words, 6, "pause")).toMatch(/Right\. \*\*\[pause\]\*\*$/);
  });
  it("and what stands there", () => {
    expect(pauseHints(words, 3, { cut: false })).toEqual(["mid-thought"]);
    expect(pauseHints(words, 5, { cut: true })).toEqual(["sentence ends", "speaker changes", "tape was cut out here"]);
    expect(pauseHints(said(["never.”", "Ann", "a"], ["So", "Ann", "a"]), 1, { heading: "Two", cut: false })).toEqual(["the heading “Two” comes next", "a quote ends", "sentence ends"]);
  });
  it("read off the composition: how long it is, how long it would be, the heading after it, the cut in it", () => {
    const [p] = pausesToJudge([row("9f6fa", "tau-silence", 1.6, 3.9, { savedS: 1.8 }), row("x", "tau-filler", 1, 2)], heard, [{ text: "Two", at: 4 }]);
    expect([p.id, p.leaves.toFixed(2), p.hints]).toEqual(["9f6fa", "0.50", ["the heading “Two” comes next", "sentence ends", "tape was cut out here"]]);
  });
});

describe("the cuts where two thoughts run together", () => {
  it("say how much tape went, and only a cut of this composition is one", () => {
    const list = spacesToJudge([row("1", "tau-run-on", 2, 2, { tauId: "b" }), row("2", "tau-tight-seam", 2, 2.1), row("3", "tau-tight-seam", 6.6, 6.6), row("4", "tau-tight-seam", 5, 5)], heard);
    // the second is at the cut of the first, the third where the recording goes on, the last in the middle of a clip
    expect(list.map((s) => [s.id, s.clip, s.said])).toEqual([["1", "b", "58.0 s of tape cut out here"]]);
  });
});

const mute = (id: string, more: Partial<ToMute> = {}): ToMute => ({ id, at: 61, time: "1:01.0", speaker: "ann", text: "like", sentence: `so [like] ${id}`, context: "ann: so [like] we", under: false, ...more });
const pause = (id: string, at: number, hints: string[]) => ({ id, row: row(id, "tau-silence", at, at + 1), at, to: at + 1, leaves: 0.5, context: `a **[pause]** ${id}`, hints });
const space = (id: string, at: number) => ({ id, row: row(id, "tau-run-on", at, at), at, clip: "b", context: `a **[cut]** ${id}`, said: "3.0 s of tape cut out here" });

describe("the page", () => {
  const page = judgePage({ title: "T", whole: "p.cut.md", mute: [mute("1a2b3", { joined: true, keep: "may be quoting" })], pauses: [pause("9f6fa", 70, ["sentence ends"])], spaces: [space("47dda", 80)], fillerRubric: "FILLERS\n", pauseRubric: "PAUSES\n", standing: ["ann: 6"], file: "/p.md", back: "BACK" });
  it("asks for the whole cut to be read first, then has each rubric with its candidates", () => {
    expect(page).toMatch(/^# T\n\n\*\*Read the whole cut before[^]*p\.cut\.md[^]*- ann: 6[^]*BACK[^]*FILLERS\n\n- `1a2b3`[^]*joined to the word before; keep\? may be quoting[^]*PAUSES\n\n- `9f6fa` 1:10\.0 · 1\.0 s → 0\.5 s · a \*\*\[pause\][^]*- `47dda`/);
    expect([...idsOnPage(page)]).toEqual(["1a2b3", "9f6fa", "47dda"]);
  });
});

describe("the marks", () => {
  it("a part that is not there was not judged; an empty one was", () => {
    expect(readMarks({ keep: [], close: ["a", { id: "b", why: "a turn" }] }, "m")).toEqual({ keep: [], close: new Map([["a", ""], ["b", "a turn"]]) });
  });
  it("what cannot be read is refused, a part spelled wrong too: its pauses would be shortened", () => {
    expect(() => readMarks({ kept: ["a"] }, "m")).toThrow(/no part is called "kept"/);
    expect(() => readMarks({ keep: "a" }, "m")).toThrow(/"keep" is not a list/);
    expect(() => readMarks({ close: ["a"] }, "m")).toThrow(/judges nothing/);
    expect(() => readMarks(["a"], "m")).toThrow(/is not \{/);
  });
});

describe("the close calls", () => {
  const all = { mute: [mute("m1", { keep: "Bob answers it" }), mute("m2")], pauses: [pause("p1", 70, ["a quote ends"]), pause("p2", 75, ["mid-thought"]), pause("p3", 90, ["sentence ends"])], spaces: [space("s1", 80)] };
  const made = { muted: new Set(["m1"]), shortened: new Set(["p1", "p3"]), spaced: new Set(["s1"]) };
  it("are those the judge named, and those that went against the page, in the order they are heard", () => {
    const close = closeCalls(all, made, { mute: ["m1"], keep: ["p2"], space: ["s1"], close: new Map([["s1", ""]]) });
    expect(close.map((c) => [c.id, c.done, c.why])).toEqual([
      ["m1", "muted", "Bob answers it"], ["p1", "shortened from 1.0 s to 0.5 s", "a quote ends"], ["p2", "kept, 1.0 s", "kept in the middle of a thought"], ["s1", "given room", "the judge called it close"],
    ]);
  });
  it("and none of a part nobody judged", () => expect(closeCalls(all, made, { close: new Map() })).toEqual([]));
});

describe("the pace", () => {
  it("counts the talk and not the narration, a turn's pauses from 0.7 s and any from 1 s", () => {
    const talk = [clip("a", 0, 60, 0), clip("b", 60, 120, 90), clip("n", 120, 150, 0, "narration")];
    const at = said(["x", "Ann", "a", 1], ["y", "Ann", "a", 10], ["z", "Bob", "b", 70], ["n", "Nan", "n", 125], ["o", "Nan", "n", 140]), quiet = (start: number, duration: number) => ({ start, duration, end: start + duration });
    expect(paceOf([quiet(5, 0.8), quiet(30, 1.2), quiet(130, 2)], { words: at, clips: talk })).toEqual({ turn: [0.5, 0.5, 0], anywhere: [0.5, 0.5, 0.5] });
  });
  it("is said beside its range, and a rate under it is a warning to keep more", () => {
    const said = (...turn: [number, number, number]) => paceLines({ turn, anywhere: [0, 0, 0] })[0];
    expect(said(0.8, 0.7, 0.6)).toMatch(/0\.70 a minute \(usual 0\.6–0\.9: within it/);
    expect(said(0.5, 0.4, 0.3)).toMatch(/UNDER it.*keep more/);
    expect(said(1.8, 1.5, 1.3)).toMatch(/⚠ over it/);
  });
  it("is no warning where a few hundredths of a second decide it, nor where there is no long pause at all", () => {
    expect(paceLines({ turn: [2.2, 1.1, 0.8], anywhere: [0, 0, 0] })).toEqual([expect.stringMatching(/1\.10 .*too near its edge to call/), expect.stringMatching(/0\.00 a minute \(usual up to 0\.23: within it/)]);
  });
  it("a word or two from the other speaker does not end a turn, and a pause at a turn's edge is not in it", () => {
    const talk = [clip("a", 0, 60, 0)], q = (start: number) => ({ start, end: start + 1, duration: 1 });
    const at = said(["x", "Ann", "a", 1], ["y", "Ann", "a", 5], ["yeah", "Bob", "a", 7], ["z", "Ann", "a", 9], ["so", "Bob", "a", 20], ["I", "Bob", "a"], ["think", "Bob", "a"], ["not", "Bob", "a"]);
    expect(turnsOf(at).map((t) => [t.speaker, t.start, t.end])).toEqual([["Ann", 1, 9.5], ["Bob", 20, 23.5]]);
    expect(paceOf([q(5.8), q(7.7), q(15)], { words: at, clips: talk }).turn[1]).toBe(2);
  });
});
