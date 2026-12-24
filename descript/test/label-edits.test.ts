/**
 * label-edits.test.ts — a recording's labels and a track's edits do not touch (lib/labels.ts, lib/tiling.ts).
 *
 *   key       a mute, a trim or a move on a track leaves its label file's key as it is and the labels current,
 *             whether the file was made from all of the recording's words or from those the track played
 *   overlay   what a track plays whole reads as its recording's labels do; after a mute the labels are silence
 *             over exactly the muted span, saying what the recording has there, and what they were elsewhere
 *   words     a word corrected or put in is what makes labels older, and a word they lack that is played again
 *
 * On the ui-edit fixture and its stored labels, with edits drawn from a seed.
 */
import { afterAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { trackById } from "../lib/id-types.js";
import { trackClock } from "../lib/audio/track-clock.js";
import { trackMeta } from "../lib/audio/resolve-energy.js";
import { AT_EDGE, identitySeg, trackSegs } from "../lib/coordinate-clock.js";
import type { SeqT, TrackT } from "../lib/clock-types.js";
import { currentLabels, labelWordList, readTrackLabelsByName, recordedWords, trackLabelFile, trackLabelKey, tilingsOf } from "../lib/labels.js";
import { buildTrackInsertSilenceEdit, buildTrackRedactRangeEdits } from "../lib/fst/edits.js";
import { patchRecordingEdit, recordedWordKey } from "../lib/recording-words.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { Edit } from "../lib/store/types.js";
import { editedTiling, recordedTiling, type Tile } from "../lib/tiling.js";
import type { ResolvedProject } from "../lib/types.js";
import { EPISODES } from "./ui-edit-slice.js";
import { mulberry32 as rng } from "./seeded-rng.js";
import { tilesTo } from "./tiling-fixture.js";

const LABELS = path.join(import.meta.dirname, "fixtures/ui-edit/labels");
const dirs: string[] = [];
const tmp = () => {
  dirs.push(fs.mkdtempSync(path.join(os.tmpdir(), "label-edits-")));
  return dirs.at(-1)!;
};
afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const track = (p: ResolvedProject, name: string) => {
  const i = p.tracks.findIndex((t, k) => trackMeta(p, t, k)?.name === name);
  return { t: p.tracks[i], meta: trackMeta(p, p.tracks[i], i)! };
};
/** a labeling of adam's in `dir`, made from these words */
function writeLabels(p: ResolvedProject, dir: string, words: "recorded" | "played") {
  const { t, meta } = track(p, "adam");
  const from = labelWordList(words === "recorded" ? recordedWords(t) : meta.words);
  const stem = trackLabelKey({ mediaRef: t.mediaRef, alignment: from.map((w) => ({ word: w.w, startTime: w.t, endTime: w.e })) as typeof t.alignment }, meta).stem;
  fs.writeFileSync(path.join(dir, `${stem}.transcript.json`), JSON.stringify({ words: from }));
  fs.writeFileSync(path.join(dir, `${stem}.labels.json`), JSON.stringify({ labels: tilesTo(1e6) }));
}
const answer = (p: ResolvedProject, dir: string) => {
  const { t, meta } = track(p, "adam");
  return { key: trackLabelKey(t, meta).id, state: trackLabelFile(p, t, meta, dir).state, is: currentLabels(p, t, meta, dir).is };
};

const rolledUp = (p: ResolvedProject): Edit => ({ type: "rebuildSequenceAlignment", sequenceMediaRefId: p.sequences[0].mediaRef.id });
/** One edit of a track that is no edit of its recording. */
const EDITS: Record<string, (p: ResolvedProject, r: () => number) => Edit[]> = {
  mute: (p, r) => {
    const { t } = track(p, "adam");
    const plays = trackSegs(t.scene.timeline.superTau.taus).filter((s) => s.refId === t.mediaRef.id);
    const s = plays[Math.floor(r() * plays.length)];
    const s0 = (s.outStart + r() * (s.srcEnd - s.srcStart) * 0.8) as SeqT;
    return buildTrackRedactRangeEdits(p, { track: trackById(t.mediaRef.id), s0, s1: (s0 + 0.05 + r() * 20) as SeqT }).edits;
  },
  move: (p, r) => {
    const { t } = track(p, "adam");
    const plays = trackSegs(t.scene.timeline.superTau.taus).filter((s) => s.refId === t.mediaRef.id);
    const s = plays[Math.floor(r() * plays.length)];
    return [buildTrackInsertSilenceEdit(p, { track: trackById(t.mediaRef.id), atSeq: (s.outStart + r() * (s.srcEnd - s.srcStart)) as SeqT, duration: 0.1 + r() }), rolledUp(p)];
  },
  trim: (p, r) => {
    const { t } = track(p, "adam");
    const clips = t.scene.timeline.superTau.taus.filter((x) => x.audioSegment?.mediaRefId === t.mediaRef.id && x.audioSegment.duration > 1);
    const { id, audioSegment: a } = clips[Math.floor(r() * clips.length)];
    const off = r() * 0.4, by = r() * 0.4;
    return [{ type: "replaceTau", tauId: id, newTaus: [{ mediaRefId: a!.mediaRefId, offset: a!.offset + off, duration: a!.duration - off - by, gain: a!.gain, speed: a!.speed }] } as Edit, rolledUp(p)];
  },
};

describe.each(EPISODES)("on %s", (_, on) => {
  describe.each(["recorded", "played"] as const)("labels made from the %s words", (words) => {
    it.each(Object.keys(EDITS))("a %s changes no key and leaves them current", (kind) => {
      const dir = tmp(), r = rng(11);
      let p = on.edit();
      writeLabels(p, dir, words);
      const before = answer(p, dir);
      expect(before).toMatchObject({ state: "current", is: "current" });
      for (let k = 0; k < 2; k++) {
        const next = applyEdits(p, EDITS[kind](p, r));
        expect(track(next, "adam").t.scene.timeline).not.toEqual(track(p, "adam").t.scene.timeline);
        p = next;
        expect(answer(p, dir)).toEqual(before);
      }
    });
  });

  it("a word corrected or put in makes them older, and so does playing a word they lack", () => {
    const p = on.edit(), { t, meta } = track(p, "adam"), dir = tmp();
    writeLabels(p, dir, "recorded");
    const w = t.formattedWords[10];
    const half = ((w.startTime + w.endTime) / 2) as TrackT;
    const corrected = { respelt: [{ ...w, bare: "zebra", formatted: "zebra" }], "put in": [{ ...w, endTime: half }, { ...w, bare: "too", formatted: "too", startTime: half }] };
    for (const now of Object.values(corrected)) {
      const q = applyEdits(p, [patchRecordingEdit(t, new Map([[recordedWordKey(w), now]]))]);
      expect(answer(q, dir)).toMatchObject({ state: "stale", is: "older" });
      expect(answer(q, dir).key).not.toBe(answer(p, dir).key);
    }
    // made while a word was muted, then the word is played again
    const s = trackSegs(t.scene.timeline.superTau.taus).find((x) => x.refId === t.mediaRef.id && x.srcStart <= w.startTime && x.srcEnd >= w.endTime)!;
    const at = (src: number) => (s.outStart + (src - s.srcStart)) as SeqT;
    const muted = applyEdits(p, buildTrackRedactRangeEdits(p, { track: trackById(t.mediaRef.id), s0: at(w.startTime), s1: at(w.endTime) }).edits);
    expect(track(muted, "adam").meta.words.length).toBeLessThan(meta.words.length);
    const cut = tmp();
    writeLabels(muted, cut, "played");
    expect(answer(muted, cut).state).toBe("current");
    expect(answer(p, cut).state).toBe("stale");
  });

  it("a track that plays its whole recording has the recording's labels, tile for tile", () => {
    const p = on.edit();
    for (const name of ["adam", "don"]) {
      const { recorded } = readTrackLabelsByName(p, name, LABELS)!.tilings!;
      const whole = editedTiling(recorded, [identitySeg("r", Infinity)], "r");
      expect(whole).toBe(recorded);
      const inPieces = [identitySeg("r", Infinity)].flatMap((s) => [100, 2000.5, Infinity].map((end, k, ends) => ({ ...s, outStart: k ? ends[k - 1] : 0, srcStart: k ? ends[k - 1] : 0, srcEnd: end }) as typeof s));
      expect(editedTiling(recorded, inPieces, "r")).toBe(recorded);
    }
  });

  it("where a track plays, on the sequence, it has the recording's labels but for words cut to less than half", () => {
    const p = on.edit();
    for (const name of ["adam", "don"]) {
      const { t } = track(p, name), { recorded, edited } = readTrackLabelsByName(p, name, LABELS)!.tilings!;
      const segs = trackClock(t), was = recorded.lift(segs, t.mediaRef.id), now = edited.lift(segs, t.mediaRef.id);
      const other = now.tiles.filter((l) => l.end - l.start > 2 * AT_EDGE && was.at(((l.start + l.end) / 2) as SeqT)?.kind !== l.kind);
      expect(now.tiles.length).toBeGreaterThan(100);
      for (const l of other) {
        expect([l.kind, was.at(((l.start + l.end) / 2) as SeqT)!.kind]).toEqual(["noise", "word"]);
      }
      expect(other.length).toBeLessThan(2 * segs.length + 1); // one at each end of a piece, at most
    }
  });

  it("after a mute the labels are silence over exactly the muted span, and as they were elsewhere", () => {
    const p = on.edit(), { t } = track(p, "adam"), r = rng(5);
    const { recorded, edited } = readTrackLabelsByName(p, "adam", LABELS)!.tilings!;
    const plays = trackSegs(t.scene.timeline.superTau.taus).filter((s) => s.refId === t.mediaRef.id && s.srcEnd - s.srcStart > 8);
    for (let k = 0; k < 4; k++) {
      const s = plays[Math.floor(r() * plays.length)];
      const a = (s.srcStart + 1 + r() * (s.srcEnd - s.srcStart - 7)) as TrackT, b = (a + 0.3 + r() * 5) as TrackT;
      const at = (src: number) => (s.outStart + (src - s.srcStart)) as SeqT;
      const q = applyEdits(p, buildTrackRedactRangeEdits(p, { track: trackById(t.mediaRef.id), s0: at(a), s1: at(b) }).edits);
      const now = tilingsOf(recorded, track(q, "adam").t).edited;
      const over = now.over((a + 0.001) as TrackT, (b - 0.001) as TrackT);
      expect([over[0].start, over.at(-1)!.end].map((x, i) => Math.abs(x - [a, b][i]) < 0.001)).toEqual([true, true]);
      for (const l of over) expect(l).toMatchObject({ kind: "silence", muted: recorded.at(((l.start + l.end) / 2) as TrackT)!.kind });
      // elsewhere: the tiles the mute did not cut
      const apart = (l: Tile<TrackT>) => l.end <= recorded.at(a)!.start || l.start >= recorded.at(b)!.end;
      expect(now.tiles.filter(apart)).toEqual(edited.tiles.filter(apart));
    }
  });
});

describe("editedTiling", () => {
  const T = recordedTiling(tilesTo<TrackT>(10, { kind: "word", w: "a", start: 1, end: 3, startDb: 1, endDb: 2, startKind: "silence", endKind: "silence" }, ["noise", 5, 6]));
  const playing = (...spans: [number, number][]) => editedTiling(T, spans.map(([a, b]) => ({ ...identitySeg("r", b), outStart: a, srcStart: a }) as ReturnType<typeof identitySeg>), "r");
  const said = (...spans: [number, number][]) => playing(...spans).tiles.map((l) => [l.kind, l.start, l.end, l.kind === "word" ? l.w : (l.muted ?? "")]);

  it("half a word or more is the word, without the measure of the edge it lost; less is a sound", () => {
    expect(said([0, 2], [4, 10]).slice(0, 4)).toEqual([["silence", 0, 1, ""], ["word", 1, 2, "a"], ["silence", 2, 3, "word"], ["silence", 3, 4, "silence"]]);
    expect(playing([0, 2]).words).toEqual([{ kind: "word", w: "a", start: 1, end: 2, startDb: 1, startKind: "silence", part: true }]);
    expect(said([0, 1.5]).slice(0, 3)).toEqual([["silence", 0, 1, ""], ["noise", 1, 1.5, ""], ["silence", 1.5, 3, "word"]]);
  });
  it("a track that plays none of it is silent all through, and says what is there", () => {
    expect(said()).toEqual([["silence", 0, 1, "silence"], ["silence", 1, 3, "word"], ["silence", 3, 5, "silence"], ["silence", 5, 6, "noise"], ["silence", 6, 10, "silence"]]);
  });
  it("a clip's edge a hair from a tile's is that tile's", () => {
    expect(said([0, 3 + AT_EDGE / 2]).slice(0, 3)).toEqual([["silence", 0, 1, ""], ["word", 1, 3, "a"], ["silence", 3, 5, "silence"]]);
  });
});
