/**
 * dump-transcript-roundtrip.test.ts — the sequence dump speaks `> speaker:`, and it round-trips.
 *
 * wordsToScript (the source-transcript dump) → scriptToMarkdown emits the shared pipeline format;
 * feeding that straight back into liftCleanToSTT with a voiceMap-derived name→id resolver must be
 * an IDENTITY (all `equal`, nothing skipped/deleted/unsupported). This locks the two ends of
 * open-thread #1 to the same format. Pure — no doc, no live Descript.
 */
import { describe, it, expect } from "vitest";
import { wordsToScript } from "../lib/script-convert.js";
import { scriptToMarkdown } from "../lib/script.js";
import { liftCleanToSTT } from "../lib/clean-into-descript.js";
import type { FormattedWord, ResolvedVoiceMap } from "../lib/types.js";

const w = (bare: string, start: number, spk: string): FormattedWord =>
  ({ bare, formatted: bare, trailing: " ", startTime: start, endTime: start + 0.9, speaker: { speakerId: spk } });

// Descript's speaker map: id → display name (ids are UUID-like in reality; slugs here for readability).
const voiceMap = { byId: new Map([["spk-a", "Adam"], ["spk-d", "Don"]]) } as unknown as ResolvedVoiceMap;
// The CLI builds this resolver by inverting voiceMap.byId (lowercased name → id).
const nameToId = new Map([...voiceMap.byId].map(([id, name]) => [name.toLowerCase(), id]));
const resolveSpeaker = (label: string) => nameToId.get(label.trim().toLowerCase());

describe("sequence dump → lift round-trip", () => {
  it("emits `> Name:` blocks and lifts back to identity", () => {
    const combined = [w("hello", 0, "spk-a"), w("there", 1, "spk-a"), w("hi", 2, "spk-d"), w("yes", 3, "spk-d")];
    const md = scriptToMarkdown(wordsToScript(combined, voiceMap));
    expect(md).toContain("> Adam:");
    expect(md).toContain("> Don:");

    const lift = liftCleanToSTT(combined, md, { resolveSpeaker });
    expect(lift.skipped).toEqual([]);
    expect(lift.unsupported).toEqual([]);
    expect(lift.deletions).toEqual([]);
    expect(lift.lifted.every((l) => l.kind === "equal")).toBe(true);
    expect(lift.words.map((x) => x.bare)).toEqual(["hello", "there", "hi", "yes"]);
  });

  it("a correction inside the dumped format lifts as one correction, no skips", () => {
    const combined = [w("the", 0, "spk-a"), w("cloud", 1, "spk-a"), w("wins", 2, "spk-d")];
    const md = scriptToMarkdown(wordsToScript(combined, voiceMap)).replace("cloud", "claude");
    const lift = liftCleanToSTT(combined, md, { resolveSpeaker });
    expect(lift.skipped).toEqual([]);
    expect(lift.lifted.filter((l) => l.kind === "correction").map((l) => l.word.bare)).toEqual(["claude"]);
  });
});
