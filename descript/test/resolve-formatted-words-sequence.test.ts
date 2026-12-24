import { asTrack } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { asRawWords } from "../lib/text-layer.js";
import { formattedWordsForTrack, remapToSequenceTime, rollupInputs } from "../lib/resolve-formatted-words";
import { makeTau } from "../lib/doc-helpers";
import type { AlignmentWord, TrackTau } from "../lib/types";

// ─── Helpers ────────────────────────────────────────────────────────────────

function word(w: string, start: number, end: number, speaker?: string): AlignmentWord {
  return {
    word: w, startTime: start, endTime: end,
    ...(speaker ? { speaker: { speakerId: speaker } } : {}),
  };
}

function audioTau(text: string, mediaRefId: string, offset: number, duration: number): TrackTau {
  return makeTau({ text, mediaRefId, offset: asTrack(offset), duration });
}

function spacerTau(duration: number): TrackTau {
  return makeTau({ text: "\n", duration, gain: 0, suppressAutoMerge: true });
}

/** Compute per-track formattedWords from taus + alignment (convenience). */
function trackFW(taus: TrackTau[], alignment: AlignmentWord[]): import("../lib/text-layer.js").TrackWord[] {
  return formattedWordsForTrack(taus, asRawWords(alignment));
}

// ─── formattedWordsForSequence ──────────────────────────────────────────────

describe("remapToSequenceTime", () => {
  it("identity for single tau at offset=0", () => {
    const taus = [audioTau("Hello.", "refA", 0, 2)];
    const fw = trackFW(taus, [word("hello", 0, 1), word("world", 1, 2)]);

    const result = remapToSequenceTime(fw, taus);

    // Should return same array (fast path, no allocation)
    expect(result).toBe(fw);
  });

  it("empty words returns empty", () => {
    const result = remapToSequenceTime([], [audioTau(".", "refA", 0, 1)]);
    expect(result).toEqual([]);
  });

  it("speed=2 compresses time within tau", () => {
    const tau = makeTau({ text: "Hello world.", mediaRefId: "refA", offset: asTrack(0), duration: 4 });
    tau.audioSegment!.speed = 2;
    const taus = [tau];
    const fw = trackFW(taus, [word("hello", 0, 2, "A"), word("world", 2, 4, "A")]);

    const result = remapToSequenceTime(fw, taus);

    // speed=2: source 0-4 maps to rendered 0-2
    expect(result[0].startTime).toBe(0);
    expect(result[0].endTime).toBe(1);   // source 2 / speed 2 = 1
    expect(result[1].startTime).toBe(1);
    expect(result[1].endTime).toBe(2);   // source 4 / speed 2 = 2
  });

  it("spacer before audio shifts words forward", () => {
    const taus = [spacerTau(5), audioTau("Hello.", "refA", 0, 1)];
    const fw = trackFW(taus, [word("hello", 0, 1, "A")]);

    const result = remapToSequenceTime(fw, taus);

    expect(result[0].startTime).toBe(5);
    expect(result[0].endTime).toBe(6);
  });

  it("negative shift: audio placed earlier than source time", () => {
    // Source 176-300, placed at position 135.6 (like 120-seqence Copy-2 Adam track)
    const taus = [spacerTau(135.636), audioTau("Hello world.", "refA", 176, 124)];
    const fw = trackFW(taus, [word("hello", 176, 200, "A"), word("world", 200, 300, "A")]);

    const result = remapToSequenceTime(fw, taus);

    // source 176 → pos 135.636 + (176-176) = 135.636
    expect(result[0].startTime).toBeCloseTo(135.636, 2);
    // source 200 → pos 135.636 + (200-176) = 159.636
    expect(result[1].startTime).toBeCloseTo(159.636, 2);
  });

  it("PURE CUTS (no spacer between clips) remap — the old no-spacers heuristic missed this", () => {
    // Two adjacent audio taus, NO spacer: source [5,10) is removed by a plain cut.
    // The old test ("has spacers? else identity") left the post-cut words at source
    // time, displacing them by the 5s cut. The mapping-based check catches it.
    const taus = [
      audioTau("hello world", "refA", 0, 5),
      audioTau("goodbye now", "refA", 10, 5),
    ];
    const fw = trackFW(taus, [
      word("hello", 0, 2, "A"), word("world", 2, 4, "A"),
      word("goodbye", 10, 12, "A"), word("now", 12, 14, "A"),
    ]);

    const result = remapToSequenceTime(fw, taus);

    expect(result).not.toBe(fw); // NOT the identity fast-path
    // first clip: outStart 0 == srcStart 0 → unchanged
    expect(result.find(w => w.bare === "hello")!.startTime).toBeCloseTo(0, 3);
    // second clip: position 5, source 10 → seq 5; source 12 → seq 7
    expect(result.find(w => w.bare === "goodbye")!.startTime).toBeCloseTo(5, 3);
    expect(result.find(w => w.bare === "now")!.startTime).toBeCloseTo(7, 3);
  });

  it("a word whose clip starts a few ms into it plays at the clip's start, not at source time", () => {
    // ep124 "frustrating": a spread put a spacer before the clip and its head trims 30 ms into
    // the word. Matched by start, no clip held it and it stayed at source time, 10 s early.
    const taus = [
      audioTau("remember", "refA", 0, 5),
      spacerTau(10),
      audioTau("frustrating okay", "refA", 5.03, 5),
    ];
    const fw = trackFW(taus, [word("remember", 1, 2, "A"), word("frustrating", 5, 5.6, "A"), word("okay", 6, 6.5, "A")]);
    const result = remapToSequenceTime(fw, taus);
    const f = result.find(w => w.bare === "frustrating")!;
    expect(f.startTime).toBeCloseTo(15, 3);
    expect(f.endTime).toBeCloseTo(15.57, 3);
    expect(result.find(w => w.bare === "okay")!.startTime).toBeCloseTo(15.97, 3);
  });

  it.each([
    ["is in the silence that took it", 1, [["one", 11], ["um", 15.2], ["two", 17]]],
    ["is left out when what is around it has moved", 0, [["one", 11], ["two", 16]]],
  ] as const)("a word no clip plays %s, never at its recording's time", (_, gap, heard) => {
    // "um" is 5.2-5.6 of the recording, and the track runs 10 s late
    const taus = [spacerTau(10), audioTau("one", "refA", 0, 5), ...(gap ? [spacerTau(gap)] : []), audioTau("two", "refA", 6, 4)];
    const said = asRawWords([word("one", 1, 2, "A"), word("um", 5.2, 5.6, "A"), word("two", 7, 8, "A")]);
    expect(remapToSequenceTime(said, taus).map((w) => [w.word, w.startTime])).toEqual(heard);
  });

  it("a word cut by a clip's edge is where the roll-up plays it: in the clip that holds most of it", () => {
    const said = Array.from({ length: 12 }, (_, i) => word(`w${i}`, i * 0.5 + 0.05, i * 0.5 + 0.45, "A"));
    // the recording cut in two through a word, at every tenth of it, and the later piece moved away
    for (let i = 1; i < 11; i++) for (let tenth = 0; tenth <= 10; tenth++) {
      const cut = said[i].startTime + 0.04 * tenth;
      const held = Math.min(i + (tenth > 5 ? 1 : 0), 12);
      const text = (from: number, to: number) => said.slice(from, to).map((w) => w.word).join(" ");
      const taus = [spacerTau(3), audioTau(text(0, held), "refA", 0, cut), spacerTau(2), audioTau(text(held, 12), "refA", cut, 6 - cut)];
      const placed = remapToSequenceTime(trackFW(taus, said), taus);
      const rolled = rollupInputs([{ taus, alignment: asRawWords(said) }])[0].alignment.filter((w) => !w.placeholder);
      expect(placed.map((w) => w.bare)).toEqual(rolled.map((w) => w.word));
      // the roll-up cuts a word off at the clip's edge; here it may run on past it
      for (const [k, w] of rolled.entries()) {
        expect(placed[k].startTime).toBeLessThanOrEqual(w.startTime + 1e-5);
        expect(placed[k].endTime).toBeGreaterThanOrEqual(w.endTime - 1e-5);
        expect(placed[k].endTime - placed[k].startTime).toBeLessThanOrEqual(0.4 + 1e-5);
      }
    }
  });

  it("a track's first clip plays at 0 even when it starts partway into the recording", () => {
    // Clips play back to back from 0 (the app's roll-up places words this way). This used to be
    // treated as co-timed identity, leaving the words 2 s late.
    const taus = [audioTau("hello world", "refA", 2, 2)];
    const fw = trackFW(taus, [word("hello", 2, 2.5, "A"), word("world", 3, 3.5, "A")]);
    const result = remapToSequenceTime(fw, taus);
    expect(result.map(w => w.startTime)).toEqual([0, 1]);
  });

  it("a gap in front keeps a mid-recording clip at its recording time (identity, same array)", () => {
    const taus = [spacerTau(2), audioTau("hello world", "refA", 2, 2)];
    const fw = trackFW(taus, [word("hello", 2, 2.5, "A"), word("world", 3, 3.5, "A")]);
    expect(remapToSequenceTime(fw, taus)).toBe(fw);
  });

  it("co-timed single tau at source offset 0 stays identity (same array, no allocation)", () => {
    const taus = [audioTau("Hello world.", "refA", 0, 4)];
    const fw = trackFW(taus, [word("hello", 0, 2, "A"), word("world", 2, 4, "A")]);
    expect(remapToSequenceTime(fw, taus)).toBe(fw);
  });
});

// ─── Real-world patterns from 120-seqence project ───────────────────────────
