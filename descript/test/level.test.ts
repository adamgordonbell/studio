/** What each track plays and what its recording has, on the sequence's clock (cli/fst/levels.ts, lib/fst/track-silences.ts
 *  `silencesOf`), and how that is printed (lib/level-text.ts). The audio is a file whose every second has its own loudness. */
import { afterAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stepFor } from "../cli/level.js";
import { levelsOf } from "../cli/fst/levels.js";
import { PEAKS_CACHE_SR as SR } from "../lib/audio/wav-peaks.js";
import { asSeq } from "../lib/clock-types.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { silencesOf } from "../lib/fst/track-silences.js";
import type { LevelResponse } from "../lib/fst/routes.js";
import { bar, levelLines, summary } from "../lib/level-text.js";
import type { DescriptDocument, TrackTau } from "../lib/types.js";
import { FIXTURES, GUEST, HOST, LENGTH, narrated, SEQ, silenceInPlace } from "./edit-table-fixtures.js";

const clip = (offset: number, duration: number, speed = 1, ref = "r") => ({ id: `c${offset}`, text: { string: "" }, audioSegment: { mediaRefId: ref, offset, duration, gain: 1, speed } }) as unknown as TrackTau;
const gap = (duration: number) => ({ id: "s", text: { string: "" }, audioSegment: { offset: 0, duration, gain: 0, speed: 1 } }) as unknown as TrackTau;

describe("a track's silences, and the recording under them", () => {
  const read = (...taus: TrackTau[]) => silencesOf(taus).map((s) => [s.kind, s.start, s.end, ...(s.under ? [s.under.srcStart, s.under.srcEnd] : [])]);
  it.each<[string, TrackTau[], (string | number)[][]]>([
    ["a mute inside a clip", [clip(10, 2), gap(1), clip(13, 2)], [["muted", 2, 3, 12, 13]]],
    ["a mute to the end", [clip(10, 2), gap(3)], [["muted", 2, 5, 12, 15]]],
    ["a mute from the start", [gap(2), clip(2, 2)], [["muted", 0, 2, 0, 2]]],
    ["a track that begins later than its recording", [gap(3), clip(1, 2)], [["empty", 0, 2], ["muted", 2, 3, 0, 1]]],
    ["a silence a spread put in", [clip(0, 2), gap(1), clip(2, 2)], [["empty", 2, 3]]],
    ["a mute beside a silence put in", [clip(0, 2), gap(1.5), gap(1), clip(3, 2)], [["empty", 2, 3.5], ["muted", 3.5, 4.5, 2, 3]]],
    ["a mute in two pieces", [clip(0, 2), gap(1), gap(2), clip(5, 2)], [["muted", 2, 5, 2, 5]]],
    ["a mute of a clip at double speed", [clip(0, 4, 2), gap(1), clip(6, 2, 2)], [["muted", 2, 3, 4, 6]]],
    ["clips that do not say", [clip(0, 2), gap(1), clip(9, 2)], [["unknown", 2, 3]]],
    ["two that would each fit", [clip(0, 2), gap(1), gap(1), clip(3, 2)], [["unknown", 2, 4]]],
    ["clips of two recordings", [clip(0, 2), gap(1), clip(3, 2, 1, "other")], [["unknown", 2, 3]]],
  ])("%s", (_, taus, expected) => expect(read(...taus)).toEqual(expected));
});

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "levels-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
/** Second n of the recording is at (n + 1) / 100. */
const file = path.join(dir, "seconds.f32");
fs.writeFileSync(file, Buffer.from(Float32Array.from({ length: LENGTH * SR }, (_, i) => (Math.floor(i / SR) + 1) / 100).buffer));
const files = new Map([[HOST, file], [GUEST, file]]);
const ask = (doc: DescriptDocument, from: number, to: number, o: Partial<Parameters<typeof levelsOf>[0]> = {}) => {
  const project = resolveProject(doc);
  return levelsOf({ project, comp: project.compositions[0], files, from: asSeq(from), to: asSeq(to), step: 1, speaker: null, ...o });
};
const levels = (...a: Parameters<typeof ask>): LevelResponse => {
  const got = ask(...a);
  if ("error" in got) throw new Error(got.error);
  return got;
};
const muted = () => {
  const doc = FIXTURES.plain();
  silenceInPlace(doc, `${SEQ}-host`, 11, 13);
  return doc;
};

describe("levels", () => {
  it("under a mute the recording is still there, and what plays is 0; the other track is as it was", () => {
    const [host, guest] = levels(muted(), 10, 14).speakers;
    expect(host).toMatchObject({ speaker: "host", edited: [0.11, 0, 0, 0.14], recorded: [0.11, 0.12, 0.13, 0.14], peak: { edited: 0.14, recorded: 0.14 } });
    expect(host.silences).toEqual([{ from: 11, to: 13, kind: "muted", edited: 0, recorded: 0.13 }]);
    expect(guest).toMatchObject({ edited: [0.11, 0.12, 0.13, 0.14], silences: [] });
  });
  it("a track moved on the sequence is read where it plays, not at the sequence's own time", () => {
    const doc = muted();
    // two seconds put in before everything: each second of the recording is heard two later
    doc.sequenceScenes!.find((s) => s.id === `${SEQ}-host`)!.timeline.superTau.taus.unshift({ ...gap(2), id: "put-in" });
    const [host] = levels(doc, 0, 16, { step: 2, speaker: "HOST" }).speakers;
    expect(host.recorded).toEqual([null, 0.02, 0.04, 0.06, 0.08, 0.1, 0.12, 0.14]);
    expect(host.edited).toEqual([0, 0.02, 0.04, 0.06, 0.08, 0.1, 0.11, 0.14]);
    expect(host.silences.map((s) => [s.kind, s.from, s.to])).toEqual([["empty", 0, 2], ["muted", 13, 15]]);
  });
  it("each word has the state its lane shows", () => {
    const states = new Set(levels(muted(), 10, 13).speakers[0].words.map((w) => `${w.word} ${w.state}`));
    expect(states).toContain("Kilo played");
    expect([...states].some((s) => s.endsWith("silenced"))).toBe(true);
  });
  it("a track whose audio is not here says so, and claims no silence", () => {
    const [, guest] = levels(muted(), 10, 12, { files: new Map([[HOST, file]]) }).speakers;
    expect(guest).toMatchObject({ noAudio: true, edited: [null, null], peak: { edited: null } });
  });
  it("the sequence is the one the composition plays, or the one with the speaker", () => {
    const doc = narrated();
    expect(levels(doc, 0, 2, { speaker: "guest" }).sequence).toBe(SEQ);
    expect(levels(doc, 0, 2, { speaker: "narrator" }).speakers).toHaveLength(1);
    expect(ask(doc, 0, 2, { comp: null })).toEqual({ error: expect.stringContaining("name a composition") as string });
  });
  it("what it cannot answer it refuses, with the reason", () => {
    expect(ask(FIXTURES.plain(), 0, 2, { speaker: "nobody" })).toEqual({ error: 'no speaker "nobody": there is host, guest' });
    expect(ask(FIXTURES.plain(), 2, 2)).toHaveProperty("error");
    expect(ask(FIXTURES.plain(), 0, 20, { step: 0.001 })).toEqual({ error: expect.stringContaining("the most") as string });
  });
});

describe("as text", () => {
  it("a mute is bars over dots, with its summary and its words", () => {
    const r = levels(muted(), 10, 14, { step: 0.5, speaker: "host" });
    const lines = levelLines(r);
    expect(lines).toContain("host: muted 0:11.00–0:13.00 (recorded peak 0.13, edited 0)");
    expect(lines).toContain("  0:10.00  recorded ▇▇▇▇████");
    expect(lines).toContain("           edited   ▇▇····██");
    expect(lines.some((l) => /under a silence: /.test(l))).toBe(true);
  });
  it("the quietest sound is not a silence, and a silence is not a missing recording", () => {
    expect([bar(0.00001), bar(0), bar(null), bar(1)]).toEqual(["▁", "·", "-", "█"]);
    expect(summary({ speaker: "don", edited: [], recorded: [], words: [], peak: { edited: 0.4, recorded: 0.4 }, silences: [] })).toBe("don: not muted (recorded peak 0.4, edited 0.4)");
  });
  it("about 40 steps, each a round number of seconds", () => {
    expect([0.3, 2, 4, 60, 600].map(stepFor)).toEqual([0.01, 0.05, 0.1, 2, 20]);
  });
});
