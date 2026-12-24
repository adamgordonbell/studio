/**
 * clean-into-descript-speaker.test.ts — speaker-constrained lift (open-thread #1, option B).
 *
 * The cleaned markdown carries `> speaker:` blockquotes (the pipeline format — see
 * docs/clean-into-descript.md "The pipeline this fits into"). The lift partitions both sides
 * by speaker and diffs each stream independently, so:
 *   (a) a repeated word near a speaker boundary pairs within the RIGHT speaker (disambiguation),
 *   (b) a cross-speaker reassignment can't masquerade as an equal cell — it surfaces as a
 *       skip (kept original) instead of a silent mis-route.
 *
 * These are PURE liftCleanToSTT calls over hand-built FormattedWord[] — no doc, no live Descript.
 * They encode the TARGET contract and fail against the current flat (speaker-blind) lift.
 *
 * Contract this file pins:
 *   - liftCleanToSTT accepts a cleaned md with `> speaker:` blocks; speaker ids match the
 *     combined words' `speaker.speakerId`.
 *   - LiftResult gains `skipped: { sources: FormattedWord[]; after: string[]; reason: string }[]`
 *     — per-cell degradations that keep the ORIGINAL word (output == input → zero new drift).
 *   - A change that maps cleanly stays in `lifted`; one that can't is in `skipped`, never
 *     silently applied to the wrong track.
 */
import { describe, it, expect } from "vitest";
import { liftCleanToSTT } from "../lib/clean-into-descript.js";
import type { FormattedWord } from "../lib/types.js";

/** Build a combined FormattedWord with a speaker, 1s per word starting at `start`. */
const w = (bare: string, start: number, spk: string, formatted = bare): FormattedWord =>
  ({ bare, formatted, trailing: " ", startTime: start, endTime: start + 0.9, speaker: { speakerId: spk } });

const bares = (words: FormattedWord[]) => words.map((x) => x.bare);

describe("speaker-constrained lift", () => {
  it("applies a same-speaker correction, nothing skipped", () => {
    const combined = [w("the", 0, "adam"), w("cloud", 1, "adam"), w("is", 2, "adam")];
    const lift = liftCleanToSTT(combined, "> adam: the claude is\n");
    expect(lift.skipped).toEqual([]);
    expect(lift.lifted.find((l) => l.kind === "correction")?.word.bare).toBe("claude");
  });

  it("disambiguates a repeated word at a speaker boundary", () => {
    // adam: "yeah"  |  don: "yeah okay" — the clean keeps don's turn, drops adam's "yeah".
    const combined = [w("yeah", 0, "adam"), w("yeah", 1, "don"), w("okay", 2, "don")];
    const lift = liftCleanToSTT(combined, "> don: yeah okay\n");
    // The surviving "yeah" must pair to DON's word (startTime 1), not adam's (0).
    const survivor = lift.lifted.find((l) => l.word.bare === "yeah");
    expect(survivor?.sources[0].speaker?.speakerId).toBe("don");
    expect(survivor?.sources[0].startTime).toBe(1);
    // adam's "yeah" is a legal deletion, not a mis-routed correction.
    expect(lift.deletions.flatMap((d) => bares(d.sources))).toContain("yeah");
  });

  it("never gives a turn's new words to another turn of its speaker", () => {
    // adam: "hmm" | don: "usenet" | adam: "yeah right" — one fix to a turn, whatever the other turns became.
    const combined = [w("hmm", 0, "adam"), w("usenet", 1, "don"), w("yeah", 2, "adam"), w("right", 3, "adam")];
    const both = liftCleanToSTT(combined, "> adam: aha\n\n> don: usenet\n\n> adam: yep\n");
    expect(both.lifted.map((l) => [l.kind, bares(l.sources), l.word.bare])).toEqual([["correction", ["hmm"], "aha"], ["equal", ["usenet"], "usenet"], ["merge", ["yeah", "right"], "yep"]]);
    // the first turn left out, and the second reworded: refused by both
    const gone = liftCleanToSTT(combined, "> don: usenet\n\n> adam: one two\n");
    expect(gone.deletions.flatMap((d) => bares(d.sources))).toEqual(["hmm", "yeah", "right"]);
    expect(gone.unsupported.flatMap((u) => u.after)).toEqual(["one", "two"]);
  });

  it("skips a cross-speaker move (reassignment OR a mis-tagged source word), keeping the original", () => {
    // combined: adam says "schema wins"; the clean puts those words under don. This is BOTH the
    // intentional-reassignment case AND the dump-mis-attributed-near-crosstalk recovery case —
    // either way the words belong to a different stream than their audio, so we don't mis-route:
    // keep the original (adam) and flag it.
    const combined = [w("schema", 0, "adam"), w("wins", 1, "adam"), w("sure", 2, "don")];
    const lift = liftCleanToSTT(combined, "> don: schema wins sure\n");
    const skippedWords = lift.skipped.flatMap((s) => bares(s.sources));
    expect(skippedWords).toEqual(expect.arrayContaining(["schema", "wins"]));
    expect(lift.skipped.some((s) => /speaker/i.test(s.reason))).toBe(true);
    // The original adam words are preserved in the output (output == input → drift-safe).
    expect(bares(lift.words)).toEqual(expect.arrayContaining(["schema", "wins"]));
  });

  it("leaves a preserved-label correction fully applied", () => {
    const combined = [w("core", 0, "adam"), w("cursive", 1, "adam"), w("rocks", 2, "don")];
    // adam's two words merge to one; don's line untouched.
    const lift = liftCleanToSTT(combined, "> adam: Corecursive\n> don: rocks\n");
    expect(lift.skipped).toEqual([]);
    expect(lift.lifted.find((l) => l.kind === "merge")?.word.bare.toLowerCase()).toBe("corecursive");
  });
});
