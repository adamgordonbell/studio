/** bar-score-plan.test.ts — a score built under the fixture, with sound made here for its words: each is heard 0.15 s
 *  after its time, as a recogniser's times are off. */
import { beforeAll, describe, expect, it } from "vitest";
import { parseBarScore } from "../lib/bar-score.js";
import { planBarScore, type BarBedMade, type Ear } from "../lib/bar-score-plan.js";
import { landingOf, musicBeds, OVER } from "../lib/fst/music-view.js";
import { endOf, runMusicOps } from "../lib/fst/music-ops.js";
import { rowOfStep } from "../lib/fst/record-edit.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { mustGet } from "../lib/maps.js";
import { musicMediaRefEdit } from "../lib/media-ref.js";
import { compWords, type CompWord } from "../lib/music-beds.js";
import { requireComposition } from "../lib/pick-comp.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { ResolvedProject } from "../lib/types.js";
import { MUSIC_COMP, readUiEdit } from "./ui-edit-music.js";

const SR = 8000, LATE = 0.15, BAR = 2;
const tone = (seconds: number, level: number): Float32Array => Float32Array.from({ length: seconds * SR }, (_, i) => level * Math.sin(i * 0.9));
let n = 0, project: ResolvedProject;
const takes = new Map<string, { mediaRefId: string; duration: number; label: string; pcm: Float32Array }>();
const rcOf = (p: ResolvedProject) => requireComposition(p.compositions, MUSIC_COMP);
const beds = (p: ResolvedProject) => musicBeds(p.doc, rcOf(p));
/** The words closer together than a quiet are one sound. */
const ear: Ear = { sr: SR, takes, listen: async (p, _, from, to) => {
  const out = new Float32Array(Math.round((to - from) * SR)), rc = rcOf(p);
  for (const w of compWords(p, rc)) for (let i = Math.max(0, Math.round((w.time + LATE - from) * SR)), e = Math.min(out.length, Math.round((endOf(rc, w) + LATE - from) * SR)); i < e; i++) out[i] = 0.2 * Math.sin(i * 0.7);
  return out;
} };
/** Words with a pause of 0.6 s or more before them, and one after the other. */
let lines: { word: CompWord; name: string }[];

beforeAll(() => {
  project = resolveProject(readUiEdit());
  for (const [file, label, seconds, level] of [["/t/riff.wav", "riff 120bpm lands 20s.wav", 26, 0.1], ["/t/lead.wav", "lead 120bpm.wav", 20, 0.4]] as const) {
    const edit = musicMediaRefEdit({ displayName: label, duration: seconds, channelCount: 1, assetGuid: `g${n}`, mintId: () => `00000000-0000-4000-b000-${String(++n).padStart(12, "0")}` });
    project = applyEdits(project, [edit], { share: true });
    takes.set(file, { mediaRefId: edit.mediaRef.id, duration: seconds, label, pcm: tone(seconds, level) });
  }
  const rc = rcOf(project), words = compWords(project, rc), count = new Map<string, number>();
  lines = words.flatMap((word, i) => {
    const w = word.word.bare.toLowerCase(), k = (count.get(w) ?? 0) + 1;
    count.set(w, k);
    return i > 0 && word.time - endOf(rc, words[i - 1]) > 0.6 ? [{ word, name: `${w}#${k}` }] : [];
  });
});
const score = (more: object = {}) => parseBarScore({ take: "/t/riff.wav", bpm: 120, in: lines[0].word.time - 0.3, pieces: [{ bar: 0, bars: 12 }], ...more });
const build = async (on: ResolvedProject, more?: object, opts = {}): Promise<BarBedMade> => (await planBarScore(on, MUSIC_COMP, score(more), ear, opts))[0];
const said = (p: ResolvedProject): string => compWords(p, rcOf(p)).map((w) => w.word.bare).join(" ");
const heardAt = (p: ResolvedProject, w: CompWord): number => (compWords(p, rcOf(p)).find((x) => x.word.startTime === w.word.startTime)?.time ?? NaN) + LATE;

describe("a line on a bar", () => {
  /** the next whole bar after where the second line is said */
  const talk = () => ({ talk: [{ word: `word:${lines[1].name}`, bar: Math.ceil((lines[1].word.time + LATE - lines[0].word.time + 0.3) / BAR + 0.2) }] });
  it("starts there by its sound, with no word lost, and one row takes all of it back", async () => {
    const made = await build(project, talk()), [{ bar }] = talk().talk;
    expect(heardAt(made.after, lines[1].word)).toBeCloseTo(made.start + bar * BAR, 1);
    expect(Math.abs(heardAt(made.after, lines[1].word) - (made.start + bar * BAR))).toBeLessThan(0.02);
    expect(said(made.after)).toBe(said(project));
    expect(made.notes).toEqual([]);
    const [row] = rowOfStep(project, made.after, { op: "music add", comp: MUSIC_COMP });
    expect(JSON.stringify(applyEdits(made.after, row.inverse ?? [], { share: true }).doc)).toBe(JSON.stringify(project.doc));
  });
  it("stays there when the score is built again, and the bed is replaced, not doubled", async () => {
    const once = await build(project, talk()), again = await build(once.after, talk());
    expect(rcOf(again.after).duration).toBeCloseTo(rcOf(once.after).duration, 6);
    expect(beds(again.after)).toHaveLength(1);
    await expect(build(once.after, { ...talk(), take: "/t/lead.wav", pieces: [{ bar: 0, bars: 9 }] })).rejects.toThrow("there is music there already");
    expect(beds((await build(once.after, { ...talk(), take: "/t/lead.wav", pieces: [{ bar: 0, bars: 9 }] }, { replace: true })).after).map((b) => b.layers[0].file)).toEqual(["lead 120bpm.wav"]);
  });
  it("that cannot be so early is refused, by how much", async () => {
    await expect(build(project, { talk: [{ word: `word:${lines[1].name}`, bar: 0.1 }] })).rejects.toThrow(/not over until bar [\d.]+, [\d.]+ s later/);
  });
  it("comes sooner by closing the quiet before it, and no more than there is", async () => {
    const made = await build(project, { talk: [{ word: `word:${lines[1].name}`, after: 0.3 }] });
    expect(made.rows.find((r) => r.what === "line")).toMatchObject({ pause: expect.closeTo(0.3, 2) as number });
    expect(rcOf(made.after).duration).toBeLessThan(rcOf(project).duration);
    expect(said(made.after)).toBe(said(project));
    await expect(build(project, { talk: [{ word: `word:${lines[1].name}`, after: 0.01 }] })).rejects.toThrow(/can only give [\d.]+ s: [\d.]+ s too much/);
  });
});

describe("the music", () => {
  const outro = () => ({ in: lines[lines.length - 1].word.time, pieces: [{ bar: 0, bars: 8 }, { bar: 8, bars: 2, toEnd: true }], ring: { dieFrom: 1, goneBy: 3 }, over: [{ take: "/t/lead.wav", on: 2, bars: 4, level: -6 }] });
  it("may outlast the talk: the composition then lasts as long, and no longer when it is built again", async () => {
    const made = await build(project, { ...outro(), pieces: [{ bar: 0, bars: 9 }, { bar: 9, bars: 1, toEnd: true }] }), end = made.start + 10 * BAR + 3;
    expect(rcOf(made.after).duration).toBeCloseTo(Math.max(end, rcOf(project).duration), 3);
    expect(rcOf((await build(made.after, outro())).after).duration).toBeCloseTo(rcOf(made.after).duration, 3);
  });
  it("keeps the room at the end that another bed needs, when an earlier one is built again", async () => {
    const end = { ...outro(), pieces: [{ bar: 0, bars: 9 }, { bar: 9, bars: 1, toEnd: true }] }, early = { in: lines[0].word.time, pieces: [{ bar: 0, bars: 1 }] };
    const both = await build((await build(project, end)).after, early), again = await build(both.after, early);
    expect(rcOf(again.after).duration).toBeCloseTo(rcOf(both.after).duration, 6);
    expect(beds(again.after)).toHaveLength(2);
  });
  it("has a layer over it at its level, which is part of the bed in every verb", async () => {
    const { after } = await build(project, outro()), [bed, ...none] = beds(after), lead = bed.layers[bed.line];
    expect(none).toEqual([]);
    expect([bed.layers.length, bed.line, lead.name.startsWith(OVER)]).toEqual([3, 2, true]);
    expect(landingOf(bed)).toBeCloseTo(bed.start + 10 * BAR, 2);
    // the lead's file is 12 dB louder, and it is to be 6 dB quieter
    expect(20 * Math.log10(lead.gain / bed.layers[0].gain)).toBeCloseTo(-18, 0);
    const [{ after: moved }] = runMusicOps(after, MUSIC_COMP, [{ do: "move", bed: 1, by: -1 }]), [b] = beds(moved);
    expect(b.layers.map((l, i) => l.start - bed.layers[i].start)).toEqual([-1, -1, -1].map((x) => expect.closeTo(x, 3) as number));
    const [{ after: softer }] = runMusicOps(after, MUSIC_COMP, [{ do: "level", bed: 1, by: -6 }]);
    expect(beds(softer)[0].layers.map((l, i) => l.gain / bed.layers[i].gain)).toEqual([1, 1, 1].map(() => expect.closeTo(0.501, 2) as number));
    expect(() => runMusicOps(after, MUSIC_COMP, [{ do: "length", bed: 1, bars: 1 }])).toThrow("change its score");
    expect(beds(runMusicOps(after, MUSIC_COMP, [{ do: "remove", bed: 1 }])[0].after)).toEqual([]);
  });
  it("too quiet a recording is refused", async () => {
    takes.set("/t/faint.wav", { ...mustGet(takes, "/t/riff.wav", "take"), pcm: tone(26, 0.001) });
    await expect(build(project, { take: "/t/faint.wav" })).rejects.toThrow("Make the file louder");
  });
});
