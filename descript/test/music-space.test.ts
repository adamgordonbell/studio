/** music-space.test.ts — a clip of the speech dragged in Music mode: it and all after it go later or sooner, by the
 *  space before it. The words are the ones there were, whole and in order; beds keep their place or their word; and
 *  one undo takes all of it back. */
import { beforeAll, describe, expect, it } from "vitest";
import { asRef } from "../lib/clock-types.js";
import { findComp } from "../lib/comp-edits.js";
import { computeInverseEdits } from "../lib/fst/action-log.js";
import { buildFstEdits } from "../lib/fst/edits.js";
import { landingOf, musicBeds, type MusicBed } from "../lib/fst/music-view.js";
import { clipShift, heardWords, voiceClips } from "../lib/fst/voice-lane.js";
import { splitSpot } from "../lib/fst/space-edits.js";
import { lintForSave } from "../lib/save-gate.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { ResolvedProject } from "../lib/types.js";
import { MUSIC_COMP, readUiEdit, withMusic } from "./ui-edit-music.js";

let project: ResolvedProject, beds: MusicBed[];
const rcOf = (p: ResolvedProject) => findComp(p, MUSIC_COMP), bedsOf = (p: ResolvedProject) => musicBeds(p.doc, rcOf(p));
const wordsOf = (p: ResolvedProject) => heardWords(p, rcOf(p)), clipsOf = (p: ResolvedProject) => voiceClips(rcOf(p));
beforeAll(() => { project = withMusic(readUiEdit()); beds = bedsOf(project); });

const near = (x: number) => expect.closeTo(x, 3);
/** The clip `by` later: its words and those after it by as much, those before it where they were; and back again. */
function shift(on: ResolvedProject, clip: string, by: number, bed: string[] = []) {
  const edits = buildFstEdits(on, { op: "music", comp: MUSIC_COMP, bed, change: { do: "space", clip, by } }), after = applyEdits(on, edits, { share: true });
  const was = wordsOf(on), now = wordsOf(after), from = clipsOf(on).find((c) => c.tauId === clip)!.start;
  expect(now.map((w) => [w.text, w.start, w.end])).toEqual(was.map((w) => { const d = w.start >= from - 1e-6 ? by : 0; return [w.text, near(w.start + d), near(w.end + d)]; }));
  const back = applyEdits(after, computeInverseEdits(on, edits), { share: true });
  expect([wordsOf(back), bedsOf(back)], "taken back").toEqual([wordsOf(on), bedsOf(on)]);
  return after;
}
/** The project with the clip at `t` split there, and the clip that starts there now. */
function split(on: ResolvedProject, t: number): { on: ResolvedProject; clip: string } {
  const c = clipsOf(on).find((x) => x.start < t && x.end > t)!, a = rcOf(on).taus.find((x) => x.id === c.tauId)!.audioSegment!;
  const at = splitSpot(on, MUSIC_COMP, c.tauId, asRef(a.offset + (t - c.start)));
  if (typeof at === "object") throw new Error(at.why);
  const after = applyEdits(on, buildFstEdits(on, { op: "split", comp: MUSIC_COMP, tauId: c.tauId, toSrcTime: at }), { share: true });
  expect(wordsOf(after).map((w) => [w.text, w.start]), "a split is not heard").toEqual(wordsOf(on).map((w) => [w.text, near(w.start)]));
  return { on: after, clip: clipsOf(after).find((x) => Math.abs(x.start - (c.start + at - a.offset)) < 1e-6)!.tauId };
}

it("how far a clip goes: by hundredths, to the clip before it, and to the longest space there may be", () => {
  expect([clipShift({ space: 0 }, 0.333), clipShift({ space: 0 }, 0.04), clipShift({ space: 0 }, -3), clipShift({ space: 1 }, -0.25), clipShift({ space: 1 }, -3), clipShift({ space: 1 }, 99)])
    .toEqual([near(0.33), 0, 0, near(-0.25), -1, 19]);
});

it("split, opened, adjusted, closed: one join, no word lost, and no quiet taken", () => {
  const made = split(project, beds[1].start + 6), was = clipsOf(made.on).length;
  let { on } = made;
  for (const [by, space] of [[1.5, 1.5], [0.5, 2], [-1.2, 0.8], [-0.8, 0]]) {
    on = shift(on, made.clip, by);
    expect(clipsOf(on).find((c) => c.tauId === made.clip)!.space, `after ${by}`).toBeCloseTo(space, 3);
  }
  expect(clipsOf(on)).toHaveLength(was);
  expect(() => shift(on, made.clip, -0.1)).toThrow("in the way");
  expect(wordsOf(on).map((w) => w.start)).toEqual(wordsOf(project).map((w) => near(w.start)));
  expect(lintForSave(on.doc, project.doc)).toEqual([]);
});

it("the first clip has nowhere to go", () => { expect(() => shift(project, clipsOf(project)[0].tauId, 1)).toThrow("nothing plays before"); });

describe("the beds", () => {
  it("one begun before the clip stays and plays through; one on a later word goes with it", () => {
    const { on, clip } = split(project, beds[1].start + 6);
    expect(bedsOf(shift(on, clip, 3)).map((b) => [b.start, b.end - b.start])).toEqual([[near(beds[0].start), near(14)], [near(beds[1].start), near(26)], [near(beds[2].start + 3), near(10)]]);
  });
  it("one that begins in the space stays too, though the word it hangs on goes", () => {
    const c = clipsOf(project).find((x) => x.space > 0)!;
    expect(bedsOf(shift(project, c.tauId, 2)).map((b) => b.start)).toEqual([near(beds[0].start), near(beds[1].start + 2), near(beds[2].start + 2)]);
  });
  it("one named by the edit gets as much longer in the same edit, and lands on its line again", () => {
    const { on, clip } = split(project, beds[1].start + 6), after = shift(on, clip, 4, beds[1].layers.map((l) => l.id)), now = bedsOf(after)[1];
    expect([now.start, landingOf(now)]).toEqual([near(beds[1].start), near(landingOf(beds[1])! + 4)]);
    expect(landingOf(bedsOf(shift(after, clip, -4, now.layers.map((l) => l.id)))[1])).toBeCloseTo(landingOf(beds[1])!, 3);
  });
});
