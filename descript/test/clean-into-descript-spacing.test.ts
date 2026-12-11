/**
 * clean-into-descript-spacing.test.ts — spacing & punctuation round-trip through the lift.
 *
 * Paragraph breaks and punctuation/caps are NOT word edits: they ride on a word's `trailing`
 * (the `\n`) and `formatted` (the respelling), so a clean that only re-paragraphs or re-punctuates
 * must lift as ALL `equal` — zero corrections/merges/deletions/inserts, bares untouched, and the
 * new whitespace/punctuation carried onto the kept words. This locks the behavior verified live on
 * ep122 (paragraphize a monologue / add sentence punctuation → equal=all, drift 0, PutGet exact).
 * Pure — no doc, no live Descript.
 */
import { describe, it, expect } from "vitest";
import { liftCleanToSTT } from "../lib/clean-into-descript.js";
import type { FormattedWord, ResolvedVoiceMap } from "../lib/types.js";

const w = (bare: string, start: number, spk: string): FormattedWord =>
  ({ bare, formatted: bare, trailing: " ", startTime: start, endTime: start + 0.9, speaker: { speakerId: spk } });

const voiceMap = { byId: new Map([["spk-a", "Adam"], ["spk-d", "Don"]]) } as unknown as ResolvedVoiceMap;
const nameToId = new Map([...voiceMap.byId].map(([id, name]) => [name.toLowerCase(), id]));
const resolveSpeaker = (label: string) => nameToId.get(label.trim().toLowerCase());

/** Every lift here must be a clean identity at the WORD level — the whole point is that spacing
 *  and punctuation never register as edits. */
function expectAllEqual(lift: ReturnType<typeof liftCleanToSTT>, bares: string[]) {
  expect(lift.unsupported).toEqual([]);
  expect(lift.deletions).toEqual([]);
  expect(lift.skipped).toEqual([]);
  expect(lift.lifted.every((l) => l.kind === "equal")).toBe(true);
  expect(lift.words.map((x) => x.bare)).toEqual(bares);
}

describe("spacing round-trip", () => {
  it("a within-speaker paragraph break lifts as all-equal, carried on the previous word's trailing", () => {
    // One adam turn split into two `> Adam:` blocks — a paragraphize with no word change.
    const combined = [w("hello", 0, "spk-a"), w("there", 1, "spk-a"), w("world", 2, "spk-a")];
    const md = "> Adam: hello\n\n> Adam: there world\n";
    const lift = liftCleanToSTT(combined, md, { resolveSpeaker });

    expectAllEqual(lift, ["hello", "there", "world"]);
    // The break rides on the last word BEFORE it: "hello" now ends its paragraph.
    expect(lift.words[0].trailing).toContain("\n");
    expect(lift.words[1].trailing).not.toContain("\n");
  });

  it("removing a paragraph break is equally an identity (breaks are author-controlled, not sticky)", () => {
    // Same words, but the clean is one flat block — the `\n` simply isn't emitted.
    const combined = [w("hello", 0, "spk-a"), w("there", 1, "spk-a"), w("world", 2, "spk-a")];
    const md = "> Adam: hello there world\n";
    const lift = liftCleanToSTT(combined, md, { resolveSpeaker });

    expectAllEqual(lift, ["hello", "there", "world"]);
    expect(lift.words[0].trailing).not.toContain("\n");
  });
});

describe("punctuation round-trip", () => {
  it("added punctuation + capitalization ride on `formatted`; bare is preserved; all equal", () => {
    const combined = [w("hello", 0, "spk-a"), w("there", 1, "spk-a")];
    const md = "> Adam: Hello, there.\n"; // cap + comma + terminal period, no word change
    const lift = liftCleanToSTT(combined, md, { resolveSpeaker });

    expectAllEqual(lift, ["hello", "there"]); // bares untouched (normalization ignores punct/case)
    expect(lift.words.map((x) => x.formatted)).toEqual(["Hello,", "there."]); // respelling carried
  });

  it("a standalone punctuation token (spaced em-dash) folds into the previous word's trailing", () => {
    const combined = [w("way", 0, "spk-a"), w("dodo", 1, "spk-a")];
    const md = "> Adam: way — dodo\n"; // the em-dash is its own token, not a word
    const lift = liftCleanToSTT(combined, md, { resolveSpeaker });

    expectAllEqual(lift, ["way", "dodo"]); // still two words — the dash is not one
    expect(lift.words[0].trailing).toContain("—");
  });
});

describe("edge case: a paragraph that STARTS with bare punctuation", () => {
  it("drops the leading punctuation (each block tokenizes on its own — no prev word to fold into)", () => {
    // Observed live on ep122 (a block led by `...` from mid-ellipsis splitting). Speaker mode tokenizes
    // each `> speaker:` block INDEPENDENTLY, so a leading normalize-to-empty token has no previous word
    // in its own block and is dropped — NOT misrouted onto the next word, NOT a lost break. Harmless: a
    // real clean never opens a paragraph with bare punctuation, and the words still round-trip as equal.
    const combined = [w("um", 0, "spk-a"), w("yeah", 1, "spk-a")];
    const md = "> Adam: um\n\n> Adam: ... yeah\n";
    const lift = liftCleanToSTT(combined, md, { resolveSpeaker });

    expectAllEqual(lift, ["um", "yeah"]); // both words survive; the stray `...` is the only casualty
    expect(lift.words[1].formatted).toBe("yeah"); // NOT "... yeah" — the punct didn't lead the word
    expect(lift.words[1].formatted).not.toContain("..."); // dropped, not carried
  });
});
