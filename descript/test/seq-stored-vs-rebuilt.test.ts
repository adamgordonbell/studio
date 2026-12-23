import { repairEdits } from "../lib/lint/repairs.js";
import { asSeq, plus } from "../lib/clock-types.js";
import type { SeqT } from "../lib/clock-types.js";
import { describe, it, expect, vi } from "vitest";
import { mergeFaults, seqStoredVsRebuiltRule } from "../lib/lint/rules/seq-stored-vs-rebuilt.js";
import type { Issue } from "../lib/lint/types.js";
import type { AlignmentWord, FormattedWord, ResolvedProject } from "../lib/types.js";

describe("seq-stored-vs-rebuilt fix", () => {
  const issue = (fixable: boolean): Issue<"seq-stored-vs-rebuilt"> =>
    ({ rule: "seq-stored-vs-rebuilt", fixable, data: { sequenceMediaRefId: fixable ? "bad" : "warn", spans: [[30.5, 31.6]] } } as unknown as Issue<"seq-stored-vs-rebuilt">);

  it("re-merges only the error-level gaps — a warn is the app's own crosstalk choices", () => {
    const edits = repairEdits(seqStoredVsRebuiltRule, {} as ResolvedProject, [issue(false), issue(true)]);
    expect(edits.map((e) => (e as { sequenceMediaRefId: string }).sequenceMediaRefId)).toEqual(["bad"]);
  });

  it("repairs at the named spots only: a partial rebuild that refreshes comp text, never full + preserveCompText", () => {
    // full + preserveCompText drifted ~470 comp clips on ep123 (2026-12-03); full alone flipped
    // every older crosstalk choice in the shipped comps
    const [edit] = repairEdits(seqStoredVsRebuiltRule, {} as ResolvedProject, [issue(true)]);
    expect(edit).toEqual({ type: "rebuildSequenceAlignment", sequenceMediaRefId: "bad", spans: [[30.5, 31.6]] });
  });
});

describe("mergeFaults", () => {
  /** One word a second, `n` of them, all of one speaker's. */
  const track = (speakerId: string, n: number, from = 0): FormattedWord<SeqT>[] =>
    Array.from({ length: n }, (_, i) => ({ bare: `${speakerId}${i}`, formatted: `${speakerId}${i}`, trailing: " ", startTime: asSeq(from + i), endTime: asSeq(from + i + 0.4), speaker: { speakerId } }) as FormattedWord<SeqT>);
  const stored = (words: FormattedWord<SeqT>[]): AlignmentWord<SeqT>[] => words.map((w) => ({ word: w.bare, startTime: w.startTime, endTime: w.endTime, speaker: w.speaker }));
  const without = (words: FormattedWord<SeqT>[], ...gone: number[]) => words.filter((_, i) => !gone.includes(i));
  const a = track("a", 400);
  const lost = (f: ReturnType<typeof mergeFaults>) => f?.lost.map((w) => w.bare);

  it("a sequence with nothing to report never asks for the roll-up", () => {
    const rollUp = vi.fn(() => a);
    expect(mergeFaults([a], stored(a), rollUp)).toBeNull();
    expect(mergeFaults([a], stored(without(a, 5, 9)), rollUp)).toBeNull(); // 2 of 400: an older merge's choices
    const b = track("b", 400, 0.2);
    expect(mergeFaults([a, b], stored(a), rollUp)).toBeNull(); // every b is under an a
    expect(rollUp).not.toHaveBeenCalled();
  });

  it("too many words missing with nobody over them, and in our merge, is an error", () => {
    const f = mergeFaults([a], stored(without(a, 5, 9, 20)), () => a);
    expect([lost(f), f?.bad, f?.rebuiltCount]).toEqual([["a5", "a9", "a20"], true, 400]);
  });

  it("a missing word our own merge drops too is not lost", () => {
    expect(mergeFaults([a], stored(without(a, 5, 9, 20)), () => without(a, 9))).toBeNull();
  });

  it("one invented word is a warning, with the word it stands in for missing", () => {
    const f = mergeFaults([a], stored(a).map((w, i) => (i === 7 ? { ...w, word: "zulu" } : w)), () => a);
    expect([f?.invented.map((w) => w.word), lost(f), f?.bad]).toEqual([["zulu"], ["a7"], false]);
  });

  it("the same word a little off in time, or spelt with other case and marks, is the same word", () => {
    const moved = stored(a).map((w) => ({ ...w, word: `${w.word.toUpperCase()},`, startTime: plus(w.startTime, 0.29) }));
    expect(mergeFaults([a], moved, () => a)).toBeNull();
    expect(mergeFaults([a], moved.map((w) => ({ ...w, startTime: plus(w.startTime, 0.02) })), () => a)?.invented).toHaveLength(400);
  });
});
