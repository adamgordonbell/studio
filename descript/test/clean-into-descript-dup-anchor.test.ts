/**
 * A correction next to the word it corrects to. ep124: Adam reads a Reddit handle aloud,
 * the STT hears "Kevin, kevffinn", and the clean writes the real handle twice —
 * "Kevffinn, Kevffinn". Myers anchors the clean's FIRST "kevffinn" on the tape's "kevffinn",
 * stranding "Kevin" as a deletion and the clean's second "Kevffinn" as an insert with no
 * audio — the gate then refuses the whole round-trip. The lift must pair it as one
 * correction (kevin → kevffinn) plus one equal.
 */
import { describe, it, expect } from "vitest";
import { liftCleanToSTT } from "../lib/clean-into-descript.js";
import type { FormattedWord } from "../lib/types.js";

const w = (bare: string, start: number, formatted = bare): FormattedWord =>
  ({ bare, formatted, trailing: " ", startTime: start, endTime: start + 0.9, speaker: { speakerId: "adam" } });

describe("correction beside its own target word", () => {
  it("'Kevin, kevffinn' → 'Kevffinn, Kevffinn' is a correction + equal, no insert", () => {
    const combined = [w("kevin", 0, "Kevin,"), w("kevffinn", 1, "kevffinn.")];
    const lift = liftCleanToSTT(combined, "> adam: Kevffinn, Kevffinn.\n");
    expect(lift.unsupported).toEqual([]);
    expect(lift.deletions).toEqual([]);
    expect(lift.lifted.map((l) => l.kind)).toEqual(["correction", "equal"]);
    expect(lift.lifted.map((l) => l.word.formatted)).toEqual(["Kevffinn,", "Kevffinn."]);
    expect(lift.lifted.map((l) => l.sources[0].startTime)).toEqual([0, 1]);
  });

  it("the mirror: 'kevffinn, Kevin' → 'Kevffinn, Kevffinn'", () => {
    const combined = [w("kevffinn", 0, "kevffinn,"), w("kevin", 1, "Kevin.")];
    const lift = liftCleanToSTT(combined, "> adam: Kevffinn, Kevffinn.\n");
    expect(lift.unsupported).toEqual([]);
    expect(lift.deletions).toEqual([]);
    expect(lift.lifted.map((l) => l.sources[0].startTime)).toEqual([0, 1]);
  });

  it("a real deletion + insert with no duplicate stays as it was", () => {
    // "the dog barked" → "dog barked loudly": the clean dropped a word and added one with no
    // audio. Nothing here is a mis-anchored duplicate, so the insert must still be refused.
    const combined = [w("the", 0), w("dog", 1), w("barked", 2)];
    const lift = liftCleanToSTT(combined, "> adam: dog barked loudly\n");
    expect(lift.unsupported.length).toBe(1);
    expect(lift.deletions.length).toBe(1);
  });
});
