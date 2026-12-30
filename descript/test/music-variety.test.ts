/** music-variety.test.ts — how much a bed repeats itself, on tones made here: which bars are the same, what is too
 *  much of one, how it is said, and that a recording is worked out once. The rows of it: lint-comp-music.test.ts. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { noteFrames, NOTE_SR } from "../lib/audio/note-frames.js";
import { encodeWav16 } from "../lib/audio/wav-peaks.js";
import { asComp, asRef, plus } from "../lib/clock-types.js";
import { musicLines, musicListing } from "../lib/fst/music-ops.js";
import { OVER, type MusicBed, type MusicLayer } from "../lib/fst/music-view.js";
import { unheard, varietyOf, varietySaid, type Variety } from "../lib/fst/music-variety.js";
import { BAR, FIRST, sound, take } from "./music-tones.js";
import { MUSIC_COMP, readUiEdit, withMusic } from "./ui-edit-music.js";

/** Layers of one take, each from a bar of it for some bars, one after the other. The last rings for 2 s after it lands. */
function bedOf(pieces: readonly [bar: number, bars: number][], o: { file?: string; lands?: number; ring?: number } = {}): MusicBed {
  let at = 10;
  const layers = pieces.map(([bar, bars], i): MusicLayer => {
    const ring = i === pieces.length - 1 ? (o.ring ?? 0) : 0, start = asComp(at);
    at += bars * BAR;
    return { id: `l${i}`, name: "bed", ref: "take", file: o.file ?? `take 240bpm${o.lands === undefined ? "" : ` lands ${FIRST + o.lands}s`}.wav`, media: 99, start, end: plus(start, bars * BAR + ring), offset: asRef(FIRST + bar * BAR), duration: bars * BAR + ring, speed: 1, gain: 1, line: [], fadeIn: 0, fadeOut: 0, caret: "w" };
  });
  return { id: "bed", layers, line: layers.length, start: layers[0].start, end: layers[layers.length - 1].end, loop: { from: 0, to: layers.length - 1, ref: "take", step: { seconds: BAR, of: "bar" }, restart: asRef(0), limit: asRef(99) }, ending: null };
}
const heard = async (bars: string, bed = bedOf([[0, bars.length]])): Promise<Variety> => {
  const v = varietyOf(bed, new Map([["take", await sound(bars)]]));
  if (unheard(v)) throw new Error(v.not);
  return v;
};
const dull = (v: Variety) => v.dull.map(({ kind, from, to, start, end }) => ({ kind, from, to, start: Number(start), end: Number(end) }));

describe("the bars of a bed", () => {
  it("have one letter where they sound the same, in the order they are heard", async () => {
    expect((await heard("ABACDEDE")).order).toBe("ABAC DEDE");
    expect((await heard("ABCD", bedOf([[2, 2], [0, 1], [2, 1], [0, 2]]))).order, "C D A C A B of the take").toBe("ABCA CD");
  });
  it("are the same however loud they are, or with a little else in them", async () => {
    const quiet = take("AABB"), other = take("CCCC");
    for (let i = 0; i < quiet.length; i++) quiet[i] = quiet[i] * (i > (FIRST + BAR) * NOTE_SR && i < (FIRST + 2 * BAR) * NOTE_SR ? 0.7 : 1) + 0.004 * other[i];
    const v = varietyOf(bedOf([[0, 4]]), new Map([["take", await noteFrames(quiet, "q")]]));
    expect(!unheard(v) && v.order).toBe("AABB");
  });
  it("end where the last note lands, and what plays over them is not looked at", async () => {
    const ends = bedOf([[0, 4]], { lands: 4, ring: 1.9 }), lead: MusicLayer = { ...ends.layers[0], id: "lead", name: `${OVER}lead`, ref: "lead" };
    expect((await heard("ABCD", ends)).order).toBe("ABCD");
    expect((await heard("ABCD", { ...ends, layers: [...ends.layers, lead] })).order).toBe("ABCD");
  });
  it("are not known without a tempo, or without the recording", async () => {
    expect(varietyOf(bedOf([[0, 4]], { file: "take.wav" }), new Map([["take", await sound("ABCD")]]))).toEqual({ not: "no tempo in the name of its file" });
    expect(varietySaid(varietyOf(bedOf([[0, 4]]), new Map()))).toBe("not known: its recording is not at hand");
  });
  it("where nothing plays are none, and break a run", async () => {
    const bed = bedOf([[0, 3], [3, 1], [4, 3]]), [a, , c] = bed.layers;
    const v = await heard("AAABAAA", { ...bed, layers: [a, c], line: 2, loop: { ...bed.loop, to: 1 } });
    expect([v.order, v.different, v.longest]).toEqual(["AAA- AAA", 1, { from: 1, to: 3 }]);
  });
});

describe("too much of one bar", () => {
  it("is more than 3 times running, and is said with its place", async () => {
    expect((await heard("AAABCDEF")).dull).toEqual([]);
    const v = await heard("ABCDDDDDEF");
    expect(dull(v)).toEqual([{ kind: "run", from: 4, to: 8, start: 13, end: 18 }]);
    expect(varietySaid(v)).toBe("6 different bars of 10, longest run 5 (bars 4–8)");
    expect(dull(await heard("AAAABBBBCDEF")), "each run").toHaveLength(2);
  });
  it("is fewer than 4 different in some 16, or fewer than 3 in all of a bed of 8 to 15", async () => {
    expect(dull(await heard("ABCABCABCABCABCADE"))).toMatchObject([{ kind: "few", from: 1, to: 16 }]);
    expect(dull(await heard("ABCDABCDABCDABCD"))).toEqual([]);
    expect(dull(await heard("ABABABAB"))).toMatchObject([{ kind: "few", from: 1, to: 8 }]);
    expect(dull(await heard("ABCABCABC"))).toEqual([]);
    expect(dull(await heard("ABABABA")), "too short to say").toEqual([]);
  });
});

it("the listing says it under its bed", async () => {
  const project = withMusic(readUiEdit()), refs = project.doc.mediaLibrary.mediaRefs.map((r) => r.id), played = await sound("ABABABABABABABAB"), sounds = new Map(refs.map((r) => [r, played]));
  expect(musicLines(musicListing(project, MUSIC_COMP, sounds)).join("\n")).toMatch(/variety: \d+ different bars? of \d+, longest run \d+ \(bars \d+–\d+\)\n +[A-Z ]+\n +same bar \d+ times, \d+:\d\d–\d+:\d\d/);
  expect(musicLines(musicListing(project, MUSIC_COMP)).join("\n")).toContain("variety: not known: its recording is not at hand");
});
it("a recording is worked out once, and again when its file changes", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "note-frames-")), file = path.join(dir, "take.wav");
  vi.stubEnv("STUDIO_AUDIO_CACHE", path.join(dir, "cache"));
  vi.resetModules();
  const { notesOfFile } = await import("../lib/audio/note-frames.js");
  fs.writeFileSync(file, encodeWav16(take("AB"), NOTE_SR));
  const first = await notesOfFile(file), notes = () => fs.readdirSync(path.join(dir, "cache")).filter((f) => f.endsWith(".notes"));
  expect(await notesOfFile(file)).toBe(first);
  expect(notes()).toHaveLength(1);
  vi.resetModules();
  const fromDisk = await (await import("../lib/audio/note-frames.js")).notesOfFile(file);
  expect([fromDisk.key, fromDisk.frames]).toEqual([first.key, first.frames]);
  expect(Buffer.from(fromDisk.strength.buffer).equals(Buffer.from(first.strength.buffer))).toBe(true);
  fs.writeFileSync(file, encodeWav16(take("ABC"), NOTE_SR));
  expect((await notesOfFile(file)).frames).toBeGreaterThan(first.frames);
  vi.unstubAllEnvs();
});
