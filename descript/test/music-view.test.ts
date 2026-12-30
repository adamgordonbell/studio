/** music-view.test.ts — which layers are one bed, where its bars and its last note are, how loud it is; and what
 *  of it a stretch of playback sounds. */
import { beforeAll, describe, expect, it } from "vitest";
import { asComp, asRef } from "../lib/clock-types.js";
import { findComp } from "../lib/comp-edits.js";
import { barOf, bedLine, decibels, gainAt, landingIn, landingOf, mainLevel, musicBeds, type MusicBed } from "../lib/fst/music-view.js";
import type { ResolvedProject } from "../lib/types.js";
import { musicHeard, musicNodes, playEnd, soundsAfter } from "../client/music-schedule.js";
import { MUSIC_COMP, readUiEdit, withMusic } from "./ui-edit-music.js";

let project: ResolvedProject, beds: MusicBed[];
const near = (x: number) => expect.closeTo(x, 3);
beforeAll(() => { project = withMusic(readUiEdit()); beds = musicBeds(project.doc, findComp(project, MUSIC_COMP)); });

describe("beds", () => {
  it("are the layers that follow on each other, in order", () => {
    expect(beds.map((b) => b.layers.map((l) => l.file))).toEqual([
      ["test riff 120bpm.wav", "test ring out 120bpm.wav"], ["test riff 120bpm.wav", "test riff 120bpm.wav", "test ring out 120bpm.wav"], ["test riff 120bpm.wav", "test ring out 120bpm.wav"]]);
    for (const b of beds) expect(b.layers[1].start).toBeCloseTo(b.layers[0].end, 3);
    expect(beds.map((b) => b.end - b.start)).toEqual([near(14), near(26), near(10)]);
  });
  it("starts in the space opened for it", () => {
    const rc = findComp(project, MUSIC_COMP), at = rc.taus.findIndex((t) => !t.audioSegment?.mediaRefId);
    expect(beds[0].start).toBeCloseTo(rc.taus.slice(0, at).reduce((s, t) => s + (t.audioSegment?.duration ?? 0), 0), 3);
  });
  it("a composition with no pins has none", () => { expect(musicBeds(project.doc, findComp(project, "ui-edit-fixture-orig"))).toEqual([]); });
});

describe("the bar and the landing", () => {
  it("are read from the tempo in the files' names", () => {
    expect(beds.map((b) => [b.loop.from, b.loop.to, b.loop.step, b.loop.restart, b.loop.limit, b.ending])).toEqual([
      [0, 0, { seconds: 2, of: "bar" }, 0, 16, 1], [0, 1, { seconds: 2, of: "bar" }, 0, 16, 2], [0, 0, { seconds: 2, of: "bar" }, 0, 16, 1]]);
    expect(beds.map((b) => landingOf(b)! - b.layers[b.ending!].start)).toEqual([near(2), near(2), near(2)]);
  });
  it("no tempo in the name: no bar; one that no music has: no bar", () => {
    expect([barOf("loop.wav"), barOf("Hook 110bpm.wav"), barOf("hook 92.5 BPM"), barOf("900bpm")]).toEqual([null, near(2.1818), near(2.5946), null]);
  });
  it("the name can say when the last note lands", () => {
    const end = (file: string) => landingIn({ file, offset: asRef(0), duration: 7 });
    expect([end("ring lands 2.2s.wav"), end("ring lands at 3.wav"), end("ring 110bpm lands 2.197s.wav"), end("ring.wav"), end("ring lands 9s.wav")]).toEqual([2.2, 3, 2.197, null, null]);
  });
});

describe("how loud", () => {
  it("the gain, the volume line and the fades together", () => {
    const [l] = beds[0].layers;
    expect(gainAt(l, asComp(l.start + 1))).toBeCloseTo(0.6, 4);
    expect(gainAt(l, asComp(l.start + 3.1))).toBeCloseTo(0.6 * 0.7, 4);
    expect(gainAt(l, asComp(l.start + 6))).toBeCloseTo(0.24, 4);
    expect([gainAt(l, l.start), gainAt(l, l.end), gainAt(l, asComp(l.end + 1))]).toEqual([0, near(0), 0]);
    const tail = beds[0].layers[1];
    expect(gainAt(tail, asComp(tail.end - 0.15))).toBeCloseTo(0.3, 2);
  });
  it("the line has no gap and no fade in it", () => {
    const line = bedLine(beds[0]);
    expect(line[0]).toEqual({ t: beds[0].start, level: near(0.6) });
    for (let i = 1; i < line.length; i++) expect(line[i].t).toBeGreaterThanOrEqual(line[i - 1].t);
    expect(Math.min(...line.map((p) => p.level))).toBeCloseTo(0.24, 3);
    expect([mainLevel(beds[1]), decibels(0.5), decibels(1), decibels(0)]).toEqual([near(0.3), "−6.0 dB", "0.0 dB", "−∞ dB"]);
  });
});

describe("what sounds", () => {
  it("from the middle of a bed: its files from where they have got to, with their gain", () => {
    const [bed] = beds, from = asComp(bed.start + 5), nodes = musicNodes([bed], from, asComp(from + 4));
    expect(nodes.map((n) => [n.at, n.offset, n.dur])).toEqual([[0, near(5), near(3)], [near(3), 0, near(1)]]);
    expect(nodes[0].gain[0]).toEqual({ t: 0, v: near(0.24) });
    expect(nodes[1].gain[0]).toEqual({ t: near(3), v: 0 });
  });
  it("nothing where there is none, and playback goes on to its end", () => {
    expect(musicNodes(beds, asComp(0), asComp(beds[0].start - 0.1))).toEqual([]);
    const { duration } = findComp(project, MUSIC_COMP);
    expect(playEnd(asComp(duration), beds)).toBeCloseTo(beds[2].end, 6);
    expect(beds[2].end).toBeGreaterThan(duration + 1);
    expect(playEnd(asComp(duration), beds.slice(0, 2))).toBe(duration);
  });
  it("sooner by a hair for every cut before it", () => {
    expect([soundsAfter(asComp(13), asComp(10), [1, 2, 5], 0.005), soundsAfter(asComp(10.5), asComp(10), [1, 2, 5], 0.005)]).toEqual([near(2.99), near(0.5)]);
  });
  it("off above 1x until it is asked for", () => {
    expect([1, 0.5, 1.5].map((r) => musicHeard({ slow: true, fast: false }, r))).toEqual([true, true, false]);
    expect(musicHeard({ slow: false, fast: true }, 2)).toBe(true);
  });
});
