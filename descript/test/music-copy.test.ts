/** music-copy.test.ts — `descript music copy` in memory: the beds of one composition on the same words of another,
 *  and what has no such place left out; and that a list with each kind of operation is taken back to the byte. */
import { beforeAll, describe, expect, it } from "vitest";
import { findComp } from "../lib/comp-edits.js";
import { runMusicOps, type MusicOp, type OpDone } from "../lib/fst/music-ops.js";
import { musicBeds } from "../lib/fst/music-view.js";
import { heardWords, voiceClips } from "../lib/fst/voice-lane.js";
import { must } from "../lib/maps.js";
import { lintForSave } from "../lib/save-gate.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { partsBetween } from "../lib/store/swap-parts.js";
import type { ResolvedProject } from "../lib/types.js";
import { MUSIC_COMP, readUiEdit, withMusic } from "./ui-edit-music.js";

const OTHER = "other cut";
let two: ResolvedProject;
const rcOf = (p: ResolvedProject, comp = MUSIC_COMP) => findComp(p, comp);
const bedsOf = (p: ResolvedProject, comp = MUSIC_COMP) => musicBeds(p.doc, rcOf(p, comp));
const saidIn = (p: ResolvedProject, comp?: string) => heardWords(p, rcOf(p, comp)).map((w) => w.text);
const near = (x: number) => expect.closeTo(x, 3) as number;
beforeAll(() => {
  const project = withMusic(readUiEdit());
  // the same speech without the music: taken off, its space closed, and copied to another composition
  const bare = must(runMusicOps(project, MUSIC_COMP, [{ do: "remove", bed: "all", spaces: true }]).at(-1), "an operation").after;
  const copy = applyEdits(bare, [{ type: "copyComposition", sourceCompositionName: MUSIC_COMP, newName: OTHER }], { share: true });
  const id = rcOf(copy, OTHER).composition.id, bareComp = must(copy.doc.compositions.find((c) => c.id === id), "the copy");
  two = applyEdits(project, [{ type: "swapParts", parts: partsBetween(project.doc, { ...project.doc, compositions: [...project.doc.compositions, bareComp] }) }], { share: true });
});

/** The operations run: no word may go. */
function run(on: ResolvedProject, ...ops: MusicOp[]): OpDone[] {
  const done = runMusicOps(on, MUSIC_COMP, ops), end = must(done.at(-1), "an operation").after;
  for (const comp of [MUSIC_COMP, OTHER]) expect(saidIn(end, comp), "no word goes").toEqual(saidIn(on, comp));
  return done;
}

it("each kind of operation passes the save gate, and its row's parts take it back to the byte", () => {
  const done = run(two, { do: "copy", into: OTHER, bed: 1 }, { do: "level", bed: 2, by: -6 }, { do: "level", bed: 2, to: -12, from: 38, until: 41 }, { do: "length", bed: 2, bars: 1, edge: "start" }, { do: "move", bed: 3, by: -2 }, { do: "space", at: 30, seconds: 1.5 }, { do: "remove", bed: 1, spaces: true });
  expect(done.flatMap((d) => d.notDone)).toEqual([]);
  const end = must(done.at(-1), "an operation").after;
  expect(lintForSave(end.doc, two.doc)).toEqual([]);
  const back = applyEdits(end, [...done].reverse().map((d) => ({ type: "swapParts", parts: partsBetween(d.after.doc, d.pre.doc) })), { share: true }).doc;
  expect(partsBetween(back, two.doc)).toEqual([]);
});

describe("copy", () => {
  it("puts each bed on the same word there, with its space, and says it so", () => {
    const [done, again] = run(two, { do: "copy", into: OTHER }, { do: "copy", into: OTHER }), here = bedsOf(two), there = bedsOf(done.after, OTHER);
    expect(done.notDone).toEqual([]);
    expect(there.map((b) => [b.start, b.end])).toEqual(here.map((b) => [near(b.start), near(b.end)]));
    expect(there.map((b) => b.layers.map((l) => [l.file, l.gain, l.line, l.fadeIn, l.fadeOut]))).toEqual(here.map((b) => b.layers.map((l) => [l.file, l.gain, l.line, l.fadeIn, l.fadeOut])));
    expect(rcOf(done.after, OTHER).duration).toBeCloseTo(rcOf(two).duration, 3);
    expect(bedsOf(done.after)).toEqual(here);
    // a second time there is music there
    expect(again.notDone).toHaveLength(3);
    expect(again.after).toBe(again.pre);
  });
  it("a bed on words that are not there is listed, and not put anywhere", () => {
    const rc = rcOf(two, OTHER), [, bed] = bedsOf(two), gone = must(voiceClips(rc).find((c) => c.start <= bed.start - 3 && c.end > bed.start - 3), "the clip under the second bed");
    const cut = applyEdits(two, [{ type: "replaceTau", tauId: gone.tauId, newTaus: [] }], { share: true }), [done] = run(cut, { do: "copy", into: OTHER });
    expect(done.notDone.join()).toContain(`is not in "${OTHER}"`);
    expect(bedsOf(done.after, OTHER).length + done.notDone.length).toBe(3);
  });
});
