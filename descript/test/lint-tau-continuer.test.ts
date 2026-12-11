/**
 * lint-tau-continuer.test.ts — the detector's word-level pieces: two-floor admission,
 * the bleed guard (a phantom word, quiet on its own track and loud only from the other's
 * bleed, never counts), the utterance-run extension, and the redact span. The row CLASS
 * is turn-based and tested in crosstalk-turn-shape.test.ts.
 */

import { describe, it, expect } from "vitest";
import { admitSpan, guardedWordCount, guardedWordMass, guardedRunCount, muteSpan } from "../lib/lint/rules/tau-crosstalk";
import { trackWords, type TrackEnergy } from "../lib/audio/resolve-energy";
import { asTrack as T } from "../lib/clock-types";
import { asTrackName } from "../lib/id-types";

describe("admitSpan — two-floor admission (the class is the turn's call, not this)", () => {
  it("at or above the 0.25s crosstalk floor every span is admitted, words or not", () => {
    expect(admitSpan(0, 0.25)).toBe(true);
    expect(admitSpan(0, 0.9)).toBe(true);
  });

  it("between the floors a span needs a guarded word inside the footprint", () => {
    expect(admitSpan(1, 0.15)).toBe(true);
    expect(admitSpan(0, 0.15)).toBe(false);
  });

  it("0.10s is the inclusive lower floor; below it nothing is admitted", () => {
    expect(admitSpan(1, 0.1)).toBe(true);
    expect(admitSpan(1, 0.08)).toBe(false);
    expect(admitSpan(3, 0.08)).toBe(false);
  });
});

const HZ = 100;

/** A track whose RMS is `val` inside each word span and 0 elsewhere, so a word's
 *  own-track energy is exactly controllable for the bleed guard. `threshold` is
 *  the track noise floor a word must clear to count. */
function trackWithWords(
  threshold: number,
  words: { t: number; e: number; w: string; val: number }[],
): TrackEnergy {
  const rms = new Float64Array(20 * HZ);
  for (const w of words) {
    for (let i = Math.round(w.t * HZ); i < Math.round(w.e * HZ) && i < rms.length; i++) rms[i] = w.val;
  }
  return {
    speakerId: "s",
    name: asTrackName("don"),
    rms,
    hz: HZ,
    threshold,
    words: trackWords(words),
  };
}

describe("guardedWordCount — bleed guard", () => {
  it("counts words whose own-track RMS clears the noise floor", () => {
    const tr = trackWithWords(0.01, [
      { t: 1.0, e: 1.2, w: "I", val: 0.2 },
      { t: 1.2, e: 1.4, w: "do", val: 0.2 },
      { t: 1.4, e: 1.6, w: "not", val: 0.2 },
    ]);
    expect(guardedWordCount(tr, T(1.0), T(1.6))).toBe(3);
  });

  it("a bleed-gated word (quiet on its own track) does NOT count", () => {
    // "do" is below the track's noise floor — it's the other speaker's bleed
    // carrying a phantom alignment word, not this speaker talking.
    const tr = trackWithWords(0.05, [
      { t: 1.0, e: 1.2, w: "I", val: 0.2 }, // real speech, above floor
      { t: 1.2, e: 1.4, w: "do", val: 0.01 }, // bleed only, below floor
      { t: 1.4, e: 1.6, w: "not", val: 0.2 }, // real speech, above floor
    ]);
    expect(guardedWordCount(tr, T(1.0), T(1.6))).toBe(2);
  });

  it("only words overlapping the window count", () => {
    const tr = trackWithWords(0.01, [
      { t: 0.0, e: 0.2, w: "before", val: 0.2 },
      { t: 1.0, e: 1.2, w: "inside", val: 0.2 },
      { t: 5.0, e: 5.2, w: "after", val: 0.2 },
    ]);
    expect(guardedWordCount(tr, T(0.9), T(1.3))).toBe(1);
  });
});

describe("guardedRunCount — utterance-run extension", () => {
  it("extends a single in-footprint word to its contiguous run (gaps ≤ 0.3s)", () => {
    // Only "A" (1.0–1.15) sits inside the both-voiced footprint, but it's the head of
    // "A different thing" — adjacent words within 0.3s. The run counts all three.
    const tr = trackWithWords(0.01, [
      { t: 1.0, e: 1.15, w: "A", val: 0.2 },
      { t: 1.25, e: 1.5, w: "different", val: 0.2 }, // gap 0.10s
      { t: 1.65, e: 1.9, w: "thing", val: 0.2 }, // gap 0.15s
    ]);
    expect(guardedWordCount(tr, T(1.0), T(1.16))).toBe(1); // footprint-only undercounts
    expect(guardedRunCount(tr, T(1.0), T(1.16))).toBe(3); // the real utterance
  });

  it("a gap > 0.3s breaks the run (a separate utterance is not folded in)", () => {
    const tr = trackWithWords(0.01, [
      { t: 1.0, e: 1.15, w: "yeah", val: 0.2 },
      { t: 1.7, e: 1.9, w: "later-sentence", val: 0.2 }, // gap 0.55s — different utterance
    ]);
    expect(guardedRunCount(tr, T(1.0), T(1.16))).toBe(1);
  });

  it("a bleed word neither seeds nor extends the run", () => {
    const tr = trackWithWords(0.05, [
      { t: 1.0, e: 1.15, w: "yeah", val: 0.2 }, // real
      { t: 1.25, e: 1.5, w: "bleed", val: 0.01 }, // below floor — the other speaker's spill
    ]);
    expect(guardedRunCount(tr, T(1.0), T(1.16))).toBe(1);
  });

  it("no guarded word in the footprint ⇒ run of 0 (nothing to extend from)", () => {
    const tr = trackWithWords(0.01, [{ t: 2.0, e: 2.2, w: "elsewhere", val: 0.2 }]);
    expect(guardedRunCount(tr, T(1.0), T(1.16))).toBe(0);
  });
});

describe("guardedWordMass — floor-holder signal", () => {
  it("sums guarded word overlap; the sustained speaker has more mass", () => {
    const holder = trackWithWords(0.01, [
      { t: 0.0, e: 0.9, w: "and-barto-continues", val: 0.2 },
    ]);
    const interloper = trackWithWords(0.01, [
      { t: 0.4, e: 0.5, w: "yeah", val: 0.2 },
    ]);
    const mass = (tr: TrackEnergy) => guardedWordMass(tr, T(0.0), T(0.9));
    expect(mass(holder)).toBeGreaterThan(mass(interloper));
  });
});

describe("muteSpan — redact width (phrase, not footprint)", () => {
  // "constraints or they might be wrong" with the footprint touching only the head:
  // a footprint-sized mute leaves the rest of the phrase audible (the owner's
  // manual-widening complaint). With fullRun the mute covers the whole run.
  const phrase = () =>
    trackWithWords(0.01, [
      { t: 1.0, e: 1.2, w: "constraints", val: 0.2 },
      { t: 1.3, e: 1.4, w: "or", val: 0.2 }, // gap 0.10s — same run
      { t: 1.5, e: 1.9, w: "they", val: 0.2 }, // gap 0.10s — same run
      { t: 3.0, e: 3.2, w: "next", val: 0.2 }, // gap 1.1s — separate utterance
    ]);

  it("fullRun widens the interloper's mute to the whole utterance run", () => {
    const m = muteSpan(phrase(), T(1.0), T(1.25), true);
    expect(m.s0).toBeLessThanOrEqual(1.0);
    expect(m.s1).toBeGreaterThanOrEqual(1.9); // covers "they", outside the footprint
    expect(m.s1).toBeLessThan(3.0); // never eats the next utterance
  });

  it("without fullRun (the holder) the mute stays at footprint-word width", () => {
    const m = muteSpan(phrase(), T(1.0), T(1.25), false);
    expect(m.s1).toBeLessThan(1.5); // "or" at most; "they" stays
  });

  it("chases trailing energy past the last word's STT end (the leftover-blip fix)", () => {
    const tr = phrase();
    // decay tail after "they": energetic but wordless, 1.9 → 2.1
    (tr.rms as Float64Array).fill(0.2, Math.round(1.9 * HZ), Math.round(2.1 * HZ));
    const m = muteSpan(tr, T(1.0), T(1.25), true);
    expect(m.s1).toBeGreaterThanOrEqual(2.1);
  });

  it("the energy chase is capped at TAIL_MAX even over sustained energy", () => {
    const tr = phrase();
    (tr.rms as Float64Array).fill(0.2, Math.round(1.9 * HZ), Math.round(6.0 * HZ));
    const m = muteSpan(tr, T(1.0), T(1.25), true);
    expect(m.s1).toBeLessThanOrEqual(1.9 + 0.5); // TAIL_MAX 0.4 + one step of slack
  });
});
