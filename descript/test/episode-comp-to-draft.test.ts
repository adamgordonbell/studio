/** comp-to-draft — an edit made on the composition, carried back into its draft. */
import { describe, it, expect } from "vitest";
import { compToDraft, onlyPins, type SeqWord, type ClipSpan } from "../lib/episode/comp-to-draft.js";
import { countWords, kindOf } from "../lib/episode/step-words.js";

const md = (...lines: string[]) => lines.join("\n\n") + "\n";

const TRANSCRIPT = md(
  "## Opening",
  "> adam: So the first thing we did was, um, write every rule down by hand, all of them.",
  "> don: That sounds different from what people do today, honestly.",
  "> adam: It was. And then the second thing we did was throw every one of those rules away, and it got better.",
  "> don: Yeah.",
  "> adam: We did, and nobody on the team argued about it for long. Yeah.",
  "> don: Yeah.",
);
// one second per word, in transcript order
const WORDS: SeqWord[] = TRANSCRIPT.split("\n").filter((l) => l.startsWith(">")).flatMap((l) => l.replace(/^> \w+: /, "").split(/\s+/)).map((text, i) => ({ text, t0: i, t1: i + 1 }));
const at = (phrase: string, nth = 0): ClipSpan => {
  const ws = phrase.split(/\s+/);
  let seen = 0;
  for (let i = 0; i + ws.length <= WORDS.length; i++) {
    if (ws.every((w, j) => WORDS[i + j].text === w) && seen++ === nth) return { s0: i, s1: i + ws.length };
  }
  throw new Error(`not in transcript: ${phrase}`);
};
const FILLERS = new Set(["um", "uh"]);
const pull = (draft: string, clips: ClipSpan[]) => compToDraft(TRANSCRIPT, draft, WORDS, clips, FILLERS);

const DRAFT = md(
  "## Cold open",
  "> adam: So the first thing we did was, um, write every rule down by hand, all of them.",
  "Narration between.",
  "> don: That sounds different from what people do today, honestly.",
  "> adam: the second thing we did was throw every one of those rules away, and it got better.",
);
const CLIPS = [at("So the first thing we did was, um, write every rule down by hand, all of them."), at("That sounds different from what people do today, honestly."), at("the second thing we did was throw every one of those rules away, and it got better.")];

describe("compToDraft", () => {
  it("a composition that plays the draft changes nothing", () => {
    const r = pull(DRAFT, CLIPS);
    expect(r.differences).toBe(0);
    expect(r.draft).toBe(DRAFT);
  });

  it("an empty draft: every clip is written, a line a speaker, and a pull of that changes nothing", () => {
    const r = pull("", CLIPS);
    expect(r.draft).toBe(md(...DRAFT.trim().split("\n\n").filter((l) => l.startsWith(">"))));
    expect(r.changes).toHaveLength(1);
    expect(pull(r.draft, CLIPS).changes).toEqual([]);
  });

  it("an empty draft, one speaker's clips out of recording order: lines of their own, not one joined by ' ... '", () => {
    const clips = [at("the second thing we did was throw"), at("So the first thing we did was,")];
    const r = pull("", clips);
    expect(r.draft).toBe(md("> adam: the second thing we did was throw", "> adam: So the first thing we did was,"));
    expect(pull(r.draft, clips).changes).toEqual([]);
    // in order they are one line
    expect(pull("", [...clips].reverse()).draft).toBe(md("> adam: So the first thing we did was, ... the second thing we did was throw"));
  });

  it("a clip trimmed at its end: the words leave the end of the line", () => {
    const r = pull(DRAFT, [CLIPS[0], at("That sounds different from what people do today,"), CLIPS[2]]);
    expect(r.draft).toBe(DRAFT.replace("do today, honestly.", "do today,"));
    expect(r.changes.map((c) => c.line)).toEqual([7]);
  });

  it("words cut from the middle of a clip: the line becomes two pieces joined by ' ... '", () => {
    const r = pull(DRAFT, [CLIPS[0], CLIPS[1], at("the second thing we did was throw"), at("rules away, and it got better.")]);
    expect(r.draft).toBe(DRAFT.replace("was throw every one of those rules away,", "was throw ... rules away,"));
  });

  it("a deleted clip: its line leaves the draft; headings and narration stay", () => {
    const r = pull(DRAFT, [CLIPS[0], CLIPS[2]]);
    expect(r.draft).toBe(md("## Cold open", "> adam: So the first thing we did was, um, write every rule down by hand, all of them.", "Narration between.", "> adam: the second thing we did was throw every one of those rules away, and it got better."));
  });

  it("a clip extended into the words before it: they join the piece", () => {
    const r = pull(DRAFT, [CLIPS[0], CLIPS[1], at("It was. And then the second thing we did was throw every one of those rules away, and it got better.")]);
    expect(r.draft).toBe(DRAFT.replace("> adam: the second thing", "> adam: It was. And then the second thing"));
  });

  it("a new clip from elsewhere, another speaker: a line of its own, in playing order", () => {
    const r = pull(DRAFT, [CLIPS[0], CLIPS[1], CLIPS[2], at("We did, and nobody on the team argued")]);
    expect(r.draft).toBe(DRAFT.trimEnd() + " ... We did, and nobody on the team argued\n");
    const r2 = pull(DRAFT, [CLIPS[0], at("Yeah.", 0), CLIPS[1], CLIPS[2]]);
    expect(r2.draft).toBe(DRAFT.replace("all of them.\n", "all of them.\n\n> don: Yeah.\n"));
  });

  it("names each place the words differ, and counts them by what they are", () => {
    const places = (draft: string, clips: ClipSpan[]) => pull(draft, clips).places;
    expect(places(DRAFT, CLIPS)).toEqual([]);
    expect(places(DRAFT, [CLIPS[0], CLIPS[2]])).toMatchObject([{ line: 7, kind: "not played", plays: "", words: 9 }]);
    const back = places(DRAFT, [CLIPS[0], CLIPS[1], at("And then the second thing we did was throw every one of those rules away, and it got better.")]);
    expect(back).toEqual([{ line: 9, kind: "run through", draft: "", plays: "and then", words: 2 }]);
    expect(kindOf(0, ["don"], ["adam", "adam"])).toBe("other speaker");
    expect(kindOf(0, ["don"], ["adam", "don"])).toBe("run through");
    expect(kindOf(1, ["adam"], ["adam", "adam"])).toBe("other words");
    expect(countWords([...back, { line: 2, kind: "other speaker", draft: "", plays: "yeah", words: 1 }])).toBe("3 word(s): 1 said by the other speaker inside a line, 2 played and not in the draft");
    expect(countWords([])).toBe("");
  });

  it("clips reordered: the lines follow the playing order", () => {
    const r = pull(DRAFT, [CLIPS[1], CLIPS[0], CLIPS[2]]);
    const lines = r.draft.split("\n").filter((l) => l.startsWith(">"));
    expect(lines.map((l) => l.slice(0, 14))).toEqual(["> don: That so", "> adam: So the", "> adam: the se"]);
  });

  it("fillers cut from the composition are left in the draft (what remove-fillers does)", () => {
    const r = pull(DRAFT, [at("So the first thing we did was,"), at("write every rule down by hand, all of them."), CLIPS[1], CLIPS[2]]);
    expect(r.draft).toBe(DRAFT);
    expect(r.fillersLeft).toBe(1);
  });

  it("refuses a transcript that is not the sequence's text", () => {
    expect(() => compToDraft(TRANSCRIPT.replace("honestly", "frankly"), DRAFT, WORDS, CLIPS)).toThrow(/descript sync/);
  });
});

describe("compToDraft reads the draft as the build does", () => {
  const STRUCK = md(
    "> adam: So the first thing we did was, ~~um,~~ write every rule down by hand, all of them. <!-- keep --> {@1:00}",
    "> don: That sounds different from what people do today, honestly.",
  );
  const PLAYS = [at("So the first thing we did was,"), at("write every rule down by hand, all of them."), at("That sounds different from what people do today, honestly.")];

  it("a struck word is cut: a composition that does not play it is in step", () => {
    const r = pull(STRUCK, PLAYS);
    expect(r.differences).toBe(0);
    expect(r.draft).toBe(STRUCK);
  });

  it("a line rewritten in place keeps its trim, comment and anchor", () => {
    const r = pull(STRUCK, [PLAYS[0], at("write every rule down by hand,"), PLAYS[2]]);
    expect(r.draft).toBe(STRUCK.replace("by hand, all of them. <!--", "by hand, <!--"));
  });

  it("a struck word the composition plays again comes back, and the trim goes", () => {
    const r = pull(STRUCK, [at("So the first thing we did was, um, write every rule down by hand, all of them."), PLAYS[2]]);
    expect(r.draft).toBe(STRUCK.replace("was, ~~um,~~ write", "was, um, write"));
  });
});

describe("onlyPins", () => {
  it.each<[string, string, string[], boolean]>([
    ["a pin added", "> sam: Yeah.", ["> sam: Yeah. {@12.50}"], true],
    ["a pin changed", "> sam: Yeah. {@12.50}", ["> sam: Yeah. {@80.00}"], true],
    ["a word gone as well", "> sam: Yeah, right.", ["> sam: Yeah. {@12.50}"], false],
    ["a line added after", "> sam: Yeah.", ["> sam: Yeah.", "> lee: No."], false],
  ])("%s", (_, before, after, only) => {
    expect(onlyPins([{ line: 3, before, after }])).toBe(only);
  });
});
