/** music-levels.test.ts — how loud music is beside the voice, on sound made here: a steady voice with pauses, and tones
 *  for the music, so each level is known. */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { levelsIn, musicLevels, type LevelsMemo } from "../lib/audio/music-levels.js";
import { asComp, asRef, type CompT } from "../lib/clock-types.js";
import { levelFaults, levelLines, unmeasured, type BedLevels } from "../lib/fst/music-levels.js";
import { kindOf, MUSIC_LEVELS, STEP_MOST } from "../lib/fst/music-limits.js";
import { musicBeds, type MusicBed, type MusicLayer } from "../lib/fst/music-view.js";
import { findingTier } from "../lib/fst/tier.js";
import { runLint } from "../lib/lint/index.js";
import { notRunText } from "../lib/lint/inputs.js";
import { compMusicLevelRule } from "../lib/lint/rules/comp-music-level.js";
import { must } from "../lib/maps.js";
import type { DescriptDocument } from "../lib/types.js";
import { MUSIC_COMP, readUiEdit, withMusic } from "./ui-edit-music.js";

/** In place of files: speech that never stops, a steady riff, and a ring out 9 dB louder than it. */
vi.mock("../lib/audio/pcm-media.js", () => ({
  PcmMedia: { open: async (assets: Iterable<string>, fetch: (a: string) => Promise<string>) => {
    for (const a of assets) await fetch(a);
    const level = (a: string): number => (a.endsWith("-9000-000000000001") ? -30 : a.endsWith("-9000-000000000002") ? -21 : -20);
    return { chunks: () => [{ start: 0, duration: 20_000 }], readChunk: async (a: string, _: number, from: number, n: number) => {
      const out = new Float32Array(n).fill(10 ** (level(a) / 20));
      for (let i = 0; i < n; i++) if ((from + i) & 2) out[i] = -out[i];
      return out;
    } };
  } },
}));

const SR = 16_000, amp = (db: number): number => Math.SQRT2 * 10 ** (db / 20);
const layer = (start: number, end: number, more: Partial<MusicLayer> = {}): MusicLayer => ({
  id: `l${start}`, name: "riff", ref: "r", file: "riff 120bpm.wav", media: 60, start: asComp(start), end: asComp(end), offset: asRef(0), duration: end - start, speed: 1, gain: 1, line: [], fadeIn: 0, fadeOut: 0, caret: "c", ...more,
});
const bedOf = (...layers: MusicLayer[]): MusicBed => ({ id: "b", layers, line: layers.length, start: layers[0].start, end: layers[layers.length - 1].end, loop: { from: 0, to: 0, ref: "r", step: null, restart: asRef(0), limit: asRef(60) }, ending: null });
/** the voice at −20 dB but in `silent`; the music at what `music` says of each second */
function heard(seconds: number, silent: [number, number][], music: (t: number) => number, hz = 80): { from: CompT; voice: Float32Array; music: Float32Array } {
  const voice = new Float32Array(seconds * SR), out = new Float32Array(seconds * SR), step = SR / 10;
  for (let k = 0; k < seconds * 10; k++) {
    const t = k / 10, v = silent.some(([a, b]) => t >= a && t < b) ? 1e-4 : amp(-20), m = amp(music(t));
    for (let i = k * step; i < (k + 1) * step; i++) { voice[i] = v * Math.sin(i * 0.9); out[i] = m * Math.sin((2 * Math.PI * hz * i) / SR); }
  }
  return { from: asComp(100), voice, music: out };
}
const known = (x: ReturnType<typeof levelsIn>): BedLevels => { if (unmeasured(x)) throw new Error(x.not); return x; };

describe("a bed over talk with a pause", () => {
  const bed = bedOf(layer(105, 135)), pause: [number, number][] = [[15, 19]];
  const levels = (alone: number, under: number, hz?: number): BedLevels => known(levelsIn(bed, heard(40, pause, (t) => (t > 15.4 && t < 18.6 ? alone : under), hz)));
  const kinds = (x: BedLevels): string[] => levelFaults(x).map((f) => f.which);
  it("is measured alone and under the talk, beside the voice", () => {
    const x = levels(-25.5, -30);
    expect([x.voice, x.alone, x.under]).toEqual([-20, -5.5, -10].map((v) => expect.closeTo(v, 0) as number));
    expect(levelFaults(x)).toEqual([]);
    expect(levelLines(x)).toEqual([expect.stringMatching(/^levels {2}alone −5\.\d, under talk −(9\.9|10\.\d) dB beside the voice; no clipping$/)]);
  });
  it("too loud or too quiet is said where it starts, once for each way", () => {
    expect(kinds(levels(-21, -30))).toEqual(["alone loud"]);
    expect(kinds(levels(-30, -36))).toEqual(["alone quiet", "under quiet"]);
    const [f] = levelFaults(levels(-25.5, -25));
    expect(f).toMatchObject({ which: "under loud", start: 105 });
    expect(f.says).toMatch(/^too loud under the talk: [45]\.\d dB under the voice at worst, in 3 stretches from here on/);
  });
  it("bass is told from music with a middle", () => { expect([80, 200, 330, 1500].map((hz) => levels(-25, -30, hz).kind)).toEqual(["bass", "bass", "full", "full"]); });
  it("music with a middle is held lower under the talk than bass", () => {
    expect([kinds(levels(-25, -28.5, 80)), kinds(levels(-25, -28.5, 1500))]).toEqual([[], ["under loud"]]);
    expect([kinds(levels(-25, -35, 80)), kinds(levels(-25, -35, 1500))]).toEqual([["under quiet"], []]);
  });
  it("a last note ringing and a slow start are not held to the level", () => {
    const ring = bedOf(layer(105, 125), layer(125, 135, { file: "end lands 2s.wav", caret: "d" })), quietAfter = heard(40, [[27, 40]], (t) => (t < 27 ? -30 : -60));
    expect(levelFaults(known(levelsIn({ ...ring, ending: 1 }, quietAfter)))).toEqual([]);
    expect(levelFaults(known(levelsIn(bedOf(layer(105, 127)), quietAfter)))).toEqual([]);
  });
  it("voice and music over full scale together", () => {
    const loud = heard(40, [], () => -3), x = known(levelsIn(bed, { ...loud, voice: loud.voice.map((v) => v * 6) }));
    expect(x.over?.by).toBeGreaterThan(1);
    expect(kinds(x)).toContain("clipping");
  });
  it("where nobody speaks there is nothing to hold it to", () => { expect(levelsIn(bed, heard(40, [[0, 40]], () => -20))).toMatchObject({ voice: expect.any(Number) as number }); expect(levelsIn(bed, { ...heard(40, [], () => -20), voice: new Float32Array(40 * SR) })).toEqual({ not: "nobody speaks near it" }); });
});
it("the limits hold what is aimed for", () => {
  for (const k of [kindOf(0), kindOf(1)]) for (const w of ["alone", "under"] as const) { const { aim, [w]: r } = MUSIC_LEVELS[k]; expect(aim[w]).toBeGreaterThan(r.least); expect(aim[w]).toBeLessThan(r.most); }
});

/** The fixture without the effects on its speech tracks, which are not mixed here. */
function plain(doc: DescriptDocument): DescriptDocument {
  for (const s of doc.sequenceScenes ?? []) { s.effects = []; s.timeline.superTau.effects = []; }
  return doc;
}

describe("under a composition", () => {
  const project = withMusic(plain(readUiEdit())), rc = must(project.compositions.find((c) => c.composition.name === MUSIC_COMP), "the composition");
  let asked: string[] = [];
  const fetch = (guid: string): Promise<string> => { asked.push(guid); return Promise.resolve(guid); };
  const memo: LevelsMemo = new Map();
  let levels: Awaited<ReturnType<typeof musicLevels>>;
  beforeAll(async () => { levels = await musicLevels(project, fetch, memo); });

  it("the step to a louder recording is a check row, at the join", () => {
    const issues = runLint(project.doc, [compMusicLevelRule], { levels }).issuesByRule.get("comp-music-level") ?? [], [bed] = musicBeds(project.doc, rc), step = issues.find((i) => i.which === "step 1" && i.at?.t === bed.layers[1].start);
    expect(step?.message).toMatch(/^music: 9\.\d dB louder from one piece to the next/);
    expect(9).toBeGreaterThan(STEP_MOST);
    for (const i of issues) expect([findingTier(i), i.at?.clock]).toEqual(["check", "comp"]);
    expect(new Set(issues.map((i) => JSON.stringify([i.subject, i.which]))).size).toBe(issues.length);
  });
  it("nothing is mixed again when nothing has changed", async () => {
    asked = [];
    expect(await musicLevels(project, fetch, memo)).toEqual(levels);
    expect(asked).toEqual([]);
  });
  it("a recording that cannot be had is said, and asked for again", async () => {
    const none = await musicLevels(project, () => Promise.reject(new Error("no line"))), missing = must(runLint(project.doc, [compMusicLevelRule], { levels: none }).notRun.get("comp-music-level"), "what it lacked");
    expect([...none.values()].every((x) => unmeasured(x) && x.failed)).toBe(true);
    expect(notRunText("comp-music-level", missing)).toContain("no music levels for");
    const refused = await musicLevels({ ...project, doc: { ...project.doc, sequenceScenes: readUiEdit().sequenceScenes } }, fetch);
    expect([...refused.values()].every((x) => unmeasured(x) && !x.failed && x.not.includes("cannot be mixed here: track effects"))).toBe(true);
  });
});
