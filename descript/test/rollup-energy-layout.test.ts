/**
 * The roll-up's energy layout (lib/resolve-formatted-words.ts rollupInputs, docs/app-rollup.md
 * "Energy"): ours puts each clip's energy at its true sequence time; the app's truncates each
 * clip to whole 0.1 s samples and copies them end to end.
 *
 *   - On the grid (every clip's offset and duration whole tenths) the two are byte-identical:
 *     the invariant that lets every on-grid project keep exactly the picks it had.
 *   - A track cut into many off-grid clips with nothing removed rolls up to the same words as
 *     the uncut track under ours, and not under the app's.
 *   - The roll-up's word clock and remapToSequenceTime disagree for a blocked clip and for
 *     speed ≠ 1: documented, skipped (see each case).
 */
import { asTrack, type TrackT } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { makeTau } from "../lib/doc-helpers.js";
import type { MakeTauOpts } from "../lib/store/make.js";
import { asRawWords } from "../lib/text-layer.js";
import { sequenceRollup, rollupInputs, formattedWordsForTrack, remapToSequenceTime } from "../lib/resolve-formatted-words.js";
import type { AudioEnergies, TrackTau } from "../lib/types.js";

const HZ = 10;

/** mulberry32: a seeded generator, so a failure names its case. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function encode(values: ArrayLike<number>): AudioEnergies {
  const u16 = Uint16Array.from(values);
  return { hz: HZ, rmsValuesEncoded: [{ offset: 0, length: u16.length, rmsValuesEncoded: Buffer.from(u16.buffer).toString("base64") }] };
}

const clip = (offset: number, duration: number, extra: Partial<MakeTauOpts<TrackT>> = {}, text = ""): TrackTau =>
  makeTau({ text, mediaRefId: "rec", offset: asTrack(offset), duration, ...extra });
const spacer = (duration: number): TrackTau => makeTau({ text: "", offset: asTrack(0), duration, gain: 0 });

describe("energy layout: on the grid, ours is the app's, byte for byte", () => {
  it("random on-grid layouts (clips, spacers, gains, blocked clips, the source's end)", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const r = rng(seed);
      const sourceSamples = 200 + Math.floor(r() * 2000); // up to ~220 s, well inside trunc's exact range
      const energies = encode(Array.from({ length: sourceSamples }, () => Math.floor(r() * 30000)));
      const taus: TrackTau[] = [];
      const n = 1 + Math.floor(r() * 25);
      for (let i = 0; i < n; i++) {
        const kind = r();
        const dur = (1 + Math.floor(r() * 80)) / 10;
        if (kind < 0.25) taus.push(spacer(dur));
        else {
          // sometimes past the recording's end, as a clip whose source ran out
          const off = Math.floor(r() * (sourceSamples + 20)) / 10;
          const t = clip(off, dur, { gain: r() < 0.2 ? 0.5 : 1 });
          if (r() < 0.1) t.isBlocked = true;
          taus.push(t);
        }
      }
      const track = [{ taus, alignment: asRawWords([]), energies }];
      const ours = rollupInputs(track)[0].energies!;
      const app = rollupInputs(track, "app-truncating")[0].energies!;
      expect({ seed, len: ours.length }).toEqual({ seed, len: app.length });
      expect({ seed, bytes: Buffer.from(ours.buffer).equals(Buffer.from(app.buffer)) }).toEqual({ seed, bytes: true });
    }
  });

  it("off the grid they part: one 0.15 s clip pulls the app's later energy half a sample early", () => {
    const energies = encode(Array.from({ length: 100 }, (_, i) => i));
    const track = [{ taus: [clip(0, 0.15), clip(5, 1)], alignment: asRawWords([]), energies }];
    const ours = Array.from(rollupInputs(track)[0].energies!);
    const app = Array.from(rollupInputs(track, "app-truncating")[0].energies!);
    // the second clip starts at sequence 0.15: ours from slot 2 (its first sample start in it), the app's from slot 1
    expect(app.slice(0, 4)).toEqual([0, 50, 51, 52]);
    expect(ours.slice(0, 4)).toEqual([0, 1, 50, 51]);
  });
});

describe("a track cut into many off-grid clips, nothing removed, rolls up as the uncut track", () => {
  // Two speakers who overlap now and then; each one's level is loud on their own words. A's
  // track is then cut at (off-grid) word ends into many clips, each carrying its own words, so
  // nothing is removed and nothing moves: only the clip count changes.
  function scene(seed: number) {
    const r = rng(seed);
    const len = 300; // seconds
    const words = (speakerId: string, start: number) => {
      const out: { word: string; startTime: number; endTime: number; speaker: { speakerId: string } }[] = [];
      for (let t = start; t < len - 2; ) {
        const d = 0.15 + Math.round(r() * 450) / 1000;
        out.push({ word: `${speakerId}${out.length}`, startTime: t, endTime: +(t + d).toFixed(3), speaker: { speakerId } });
        t = +(t + d + 0.05 + Math.round(r() * 1500) / 1000).toFixed(3);
      }
      return out;
    };
    const a = words("a", 0.3), b = words("b", 0.9);
    const level = (ws: { startTime: number; endTime: number }[]) => {
      const e = new Array(len * HZ).fill(60);
      for (const w of ws) for (let i = Math.floor(w.startTime * HZ); i < Math.ceil(w.endTime * HZ); i++) e[i] = 3000 + Math.floor(r() * 4000);
      return encode(e);
    };
    return { a, b, ea: level(a), eb: level(b), len, r };
  }
  const text = (ws: { word: string }[]) => ws.map((w) => w.word).join(" ");

  for (const seed of [7, 11, 23]) {
    it(`seed ${seed}`, () => {
      const { a, b, ea, eb, len, r } = scene(seed);
      const tb = [{ taus: [clip(0, len, {}, text(b))], alignment: asRawWords(b), energies: eb }];
      const uncut = [{ taus: [clip(0, len, {}, text(a))], alignment: asRawWords(a), energies: ea }, ...tb];
      // cut A at the end of about every fourth word
      const cuts = a.filter(() => r() < 0.25).map((w) => w.endTime);
      const bounds = [0, ...cuts, len];
      const pieces = bounds.slice(1).map((hi, i) => {
        const lo = bounds[i];
        return clip(lo, hi - lo, {}, text(a.filter((w) => w.startTime >= lo && w.startTime < hi)));
      });
      expect(pieces.filter((p) => Math.abs(p.audioSegment!.duration * 10 - Math.round(p.audioSegment!.duration * 10)) > 1e-6).length).toBeGreaterThan(30);
      const cut = [{ taus: pieces, alignment: asRawWords(a), energies: ea }, ...tb];
      const key = (ws: { bare: string; startTime: number }[]) => ws.map((w) => `${w.bare}@${w.startTime.toFixed(3)}`);
      const before = key(sequenceRollup(uncut));
      expect(key(sequenceRollup(cut))).toEqual(before);
      // the app's layout does not hold it (what this replaces): the cuts move its energy
      expect(key(sequenceRollup(cut, undefined, "app-truncating"))).not.toEqual(key(sequenceRollup(uncut, undefined, "app-truncating")));
    });
  }
});

// Known to fail, and not skipped: a change that makes either pass is reported, and its line comes off.
describe("the roll-up's word clock against remapToSequenceTime (one clock, not yet)", () => {
  const alignment = asRawWords([{ word: "after", startTime: 10.2, endTime: 10.6, speaker: { speakerId: "a" } }]);
  const rolled = (taus: TrackTau[]) => rollupInputs([{ taus, alignment }])[0].alignment.find((w) => !w.placeholder)!.startTime;
  const remapped = (taus: TrackTau[]) => remapToSequenceTime(formattedWordsForTrack(taus, alignment), taus)[0].startTime;

  // A blocked track clip: the roll-up gives it no time (the app's input builder skips it,
  // `if (s.isBlocked) continue`), while coordinate-clock's resolveAll — and so
  // remapToSequenceTime, trackWordsInSeqTime, the lints and the partial rebuild's spans — let it
  // take its length. In a composition the app plays a blocked clip for no time (export got
  // shorter by its length, lib/patch-word-edits.ts; `rendered` in lib/app-clips.ts), which is
  // the roll-up's answer. A blocked track clip has not been observed.
  // No fixture has a blocked track clip.
  it.fails("a blocked clip before the word: both clocks put the word at the same time", () => {
    const blocked = clip(0, 4);
    blocked.isBlocked = true;
    const taus = [blocked, clip(10, 5, {}, "after")];
    expect(rolled(taus)).toBeCloseTo(remapped(taus), 6); // today 0.2 against 4.2
  });

  // Speed ≠ 1 on a track clip: the roll-up places words by source offset (as the app's builder
  // does, `n.startTime - offset + g`) and advances by the source duration; resolveAll divides by
  // the speed. No fixture has a track clip with speed ≠ 1; Descript's app may never write one.
  it.fails("a 2× clip before the word: both clocks put the word at the same time", () => {
    const taus = [clip(0, 4, { speed: 2 }), clip(10, 5, {}, "after")];
    expect(rolled(taus)).toBeCloseTo(remapped(taus), 6); // today 4.2 against 2.2
  });
});
