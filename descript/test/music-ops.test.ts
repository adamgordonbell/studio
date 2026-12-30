/** music-ops.test.ts — `descript music` in memory: what it lists, how a bed and a place are named, what each
 *  operation does, that no word is ever lost. Copying, and taking back: music-copy.test.ts. */
import { beforeAll, describe, expect, it } from "vitest";
import { findComp } from "../lib/comp-edits.js";
import { gainAt, musicBeds, type MusicBed } from "../lib/fst/music-view.js";
import { musicLines, musicListing, parseMusicOps, runMusicOps, type MusicOp, type OpDone } from "../lib/fst/music-ops.js";
import { heardWords, voiceClips } from "../lib/fst/voice-lane.js";
import { asComp } from "../lib/clock-types.js";
import { must } from "../lib/maps.js";
import type { ResolvedProject } from "../lib/types.js";
import { MUSIC_COMP, readUiEdit, withMusic } from "./ui-edit-music.js";

let project: ResolvedProject;
const rcOf = (p: ResolvedProject, comp = MUSIC_COMP) => findComp(p, comp);
const bedsOf = (p: ResolvedProject, comp = MUSIC_COMP) => musicBeds(p.doc, rcOf(p, comp));
const saidIn = (p: ResolvedProject, comp = MUSIC_COMP) => heardWords(p, rcOf(p, comp)).map((w) => w.text);
beforeAll(() => { project = withMusic(readUiEdit()); });

/** The operations run: no word may go. */
function run(on: ResolvedProject, ...ops: MusicOp[]): OpDone[] {
  const done = runMusicOps(on, MUSIC_COMP, parseMusicOps(JSON.parse(JSON.stringify(ops))));
  const end = must(done.at(-1), "an operation").after;
  for (const c of on.compositions) expect(saidIn(end, c.composition.name), "no word goes").toEqual(saidIn(on, c.composition.name));
  return done;
}
const after = (on: ResolvedProject, ...ops: MusicOp[]): ResolvedProject => must(runMusicOps(on, MUSIC_COMP, ops).at(-1), "an operation").after;
const near = (x: number, to = 3) => expect.closeTo(x, to) as number;
const levelIn = (b: MusicBed, t: number): number => Math.max(...b.layers.map((l) => gainAt(l, asComp(t))));

describe("list", () => {
  it("says each bed: its handle, bars, tempo, level, where it lands and on what, and its spaces", () => {
    const [one, twoBed, three] = musicListing(project, MUSIC_COMP), [bed] = bedsOf(project);
    expect(one).toMatchObject({ n: 1, bed: bed.id.slice(0, 8), start: near(bed.start), bars: 4, bpm: 120, layers: [{ file: "test riff 120bpm.wav" }, { file: "test ring out 120bpm.wav" }] });
    expect(one.lands?.at).toBeCloseTo(bed.start + 10, 3);
    expect(one.spaces).toEqual([{ at: near(bed.start), seconds: near(3), before: expect.any(String) as string }]);
    expect(twoBed).toMatchObject({ bars: 10, level: -10.5, spaces: [] });
    expect(three.n).toBe(3);
    expect(musicLines([one]).join("\n")).toMatch(/\d+ bars to its last note, at 120 bpm[^]*volume[^]*lands[^]*space {3}/);
  });
});

describe("a bed", () => {
  it("is named by its number, or by the start of any of its layers' ids", () => {
    const [, bed] = bedsOf(project);
    for (const name of [2, bed.layers[1].id]) expect(bedsOf(run(project, { do: "move", bed: name, by: 1 })[0].after)[1].start).toBeCloseTo(bed.start + 1, 3);
    for (const name of [0, 4, "zzzzzz", "a"]) expect(() => run(project, { do: "move", bed: name, by: 1 })).toThrow("there is no bed");
  });
  it("goes to a time, to a word, or to where its last note is on the end of one", () => {
    const words = heardWords(project, rcOf(project)), w = words[150], nth = words.slice(0, 151).filter((x) => x.text.toLowerCase().replace(/\W/g, "") === w.text.toLowerCase().replace(/\W/g, "")).length, name = `${w.text.replace(/[^\p{L}\p{N}']/gu, "")}#${nth}`;
    expect(bedsOf(run(project, { do: "move", bed: 2, to: "0:40.5" })[0].after)[1].start).toBeCloseTo(40.5, 3);
    expect(bedsOf(run(project, { do: "move", bed: 1, to: `word:${name}` })[0].after).some((b) => Math.abs(b.start - w.start) < 2e-3)).toBe(true);
    const landed = run(project, { do: "move", bed: 2, land: `end:${name}` })[0];
    expect(musicListing(landed.after, MUSIC_COMP).map((b) => b.lands?.at)).toContainEqual(near(w.end, 2));
  });
  it("gets whole bars longer or shorter, at either end", () => {
    const [bed] = bedsOf(project), long = bedsOf(run(project, { do: "length", bed: 1, bars: 2 })[0].after)[0], early = bedsOf(run(project, { do: "length", bed: 1, bars: 1, edge: "start" })[0].after)[0];
    expect([long.start, long.end]).toEqual([near(bed.start), near(bed.end + 4)]);
    expect([early.start, early.end]).toEqual([near(bed.start - 2), near(bed.end)]);
    expect(() => run(project, { do: "length", bed: 1, bars: -4 })).toThrow("shorter");
    expect(() => run(project, { do: "length", bed: 1, by: 0.7 })).toThrow("whole number of bars");
  });
  it("is turned up by or to a level, and what the app has no room for is said", () => {
    expect(musicListing(run(project, { do: "level", bed: 2, by: -6 })[0].after, MUSIC_COMP)[1].level).toBeCloseTo(-16.5, 1);
    expect(musicListing(run(project, { do: "level", bed: 2, to: -20 })[0].after, MUSIC_COMP)[1].level).toBeCloseTo(-20, 1);
    expect(run(project, { do: "level", bed: 2, to: 30 })[0].notDone).toHaveLength(1);
  });
  it("is turned up for a stretch, with ramps outside it, and the rest as it was", () => {
    const [, bed] = bedsOf(project), t = bed.start + 5, is = bedsOf(run(project, { do: "level", bed: 2, by: 6, from: t, until: t + 3, ramp: 0.5 })[0].after)[1], up = 10 ** 0.3;
    for (const [x, by] of [[-1, 1], [-0.5, 1], [-0.25, (1 + up) / 2], [0, up], [1.5, up], [3, up], [3.5, 1], [6, 1]]) expect(levelIn(is, t + x) / levelIn(bed, t + x), `at ${x}`).toBeCloseTo(by, 2);
    const flat = bedsOf(run(project, { do: "level", bed: 1, to: -12, from: 10, until: 13 })[0].after)[0];
    for (const x of [10, 11, 12, 13]) expect(levelIn(flat, x)).toBeCloseTo(10 ** (-12 / 20), 3);
    expect(() => run(project, { do: "level", bed: 1, by: 6, from: 60, until: 62 })).toThrow("does not play between");
    expect(() => run(project, { do: "level", bed: 1, by: 40, from: 10, until: 12 })).toThrow("louder than");
  });
  it("goes over the join of two layers in one line", () => {
    const [, bed] = bedsOf(project), join = bed.layers[1].start, is = bedsOf(run(project, { do: "level", bed: 2, by: -10, from: join - 1, until: join + 1 })[0].after)[1];
    for (const x of [-0.8, -0.1, 0.1, 0.8]) expect(levelIn(is, join + x) / levelIn(bed, join + x)).toBeCloseTo(10 ** -0.5, 2);
  });
});

describe("remove", () => {
  it("takes one off and leaves its space, or closes it, and what is said is the same", () => {
    const [kept] = run(project, { do: "remove", bed: 1 }), [closed] = run(project, { do: "remove", bed: 1, spaces: true });
    expect([bedsOf(kept.after).length, rcOf(kept.after).duration]).toEqual([2, near(rcOf(project).duration)]);
    expect(rcOf(closed.after).duration).toBeCloseTo(rcOf(project).duration - 3, 3);
    expect(bedsOf(closed.after).map((b) => b.start)).toEqual(bedsOf(project).slice(1).map((b) => near(b.start - 3)));
    expect(closed.after.doc.pinScenes).toHaveLength((project.doc.pinScenes ?? []).length - 2);
  });
  it("leaves a space another bed plays over", () => {
    const over = after(project, { do: "move", bed: 2, to: 2 }), [done] = run(over, { do: "remove", bed: bedsOf(project)[0].id, spaces: true });
    expect(done.did.join()).toContain("another bed plays over it");
    expect(rcOf(done.after).duration).toBeCloseTo(rcOf(over).duration, 3);
  });
  it("takes them all off", () => { expect(bedsOf(run(project, { do: "remove", bed: "all", spaces: true })[0].after)).toEqual([]); });
});

describe("space", () => {
  const inside = () => { const ws = heardWords(project, rcOf(project)); return must(ws.find((w, i) => w.start > 20 && ws[i - 1].tauId === w.tauId && w.start - ws[i - 1].end > 0.1), "a word with quiet before it"); };
  it("splits before a word and opens there, then sets it, then closes it", () => {
    const w = inside(), [open, longer, none] = run(project, { do: "space", at: w.start, seconds: 1.5 }, { do: "space", at: w.start + 0.5, seconds: 2.5 }, { do: "space", at: w.start + 0.5, seconds: 0 });
    const total = rcOf(project).duration;
    expect([open, longer, none].map((d) => rcOf(d.after).duration)).toEqual([near(total + 1.5), near(total + 2.5), near(total)]);
    const clip = must(voiceClips(rcOf(open.after)).find((c) => Math.abs(c.space - 1.5) < 1e-3), "the space");
    expect(heardWords(open.after, rcOf(open.after)).find((x) => x.tauId === clip.tauId)?.text).toBe(w.text);
    const [again] = run(open.after, { do: "space", at: w.start + 0.5, seconds: 1.5 });
    expect(again.after, "asked for twice").toBe(open.after);
  });
  it("a bed begun by then plays on, and one that starts later goes along", () => {
    const [, bed, last] = bedsOf(project), word = must(heardWords(project, rcOf(project)).find((w) => w.start > bed.start + 3), "a word"), done = bedsOf(run(project, { do: "space", at: word.start, seconds: 1.3 })[0].after);
    expect([done[1].start, done[2].start]).toEqual([near(bed.start), near(last.start + 1.3)]);
  });
  it("no longer than there is music for", () => { expect(() => run(project, { do: "space", at: 30, seconds: 21 })).toThrow("0.1 to 20 s"); });
});

describe("a list of operations", () => {
  it("is refused whole, naming the one that cannot be done", () => {
    expect(() => run(project, { do: "level", bed: 1, by: -2 }, { do: "move", bed: 9, by: 1 })).toThrow("operation 2 (move)");
  });
  it.each([
    [{}, "want a list"], [[], "want a list"], [[{ do: "fly" }], "operation 1"], [[{ do: "move", bed: 1 }], "needs one of to, by, land"], [[{ do: "move", bed: 1, by: 1, to: 2 }], "only one"],
    [[{ do: "move", bed: 1, by: "1" }], "by wants a number"], [[{ do: "space", at: "soon", seconds: 1 }], "at wants a time"], [[{ do: "level", bed: 1, by: 1, from: 3 }], "go together"], [[{ do: "copy", to: "x" }], 'there is no "to"'],
    [[{ do: "space", at: 1 }], "needs seconds"],
  ])("%j is not one", (raw, why) => { expect(() => parseMusicOps(raw)).toThrow(why); });
});
