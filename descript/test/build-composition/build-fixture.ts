/**
 * build-fixture.ts — a whole build of a fixture episode, offline: the real draft against the real
 * backup, with edge inputs (energy, word tiles, noise tiles) made up from the words.
 *
 * The backups hold no audio, so the energy is synthetic: loud where a track has a word, quiet
 * where it has none, with soft and loud noise at fixed places. It is a function of the words
 * alone, so the same draft gives the same clips every time.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { locateSegments } from "../../lib/build/build-composition.js";
import { buildSegments } from "../../lib/build/draft-model.js";
import { computeBuildCompositionEdits } from "../../lib/build/build-composition-edits.js";
import { type EnergyLookup, type LabelAnchors, type LabelNoise, type TrackEnergy } from "../../lib/build/edge-inputs.js";
import { type SpecProvenance } from "../../lib/build/clip-words.js";
import { NOTCH_GAIN_DB, NOTCH_LOUD_DB, NOTCH_REACH } from "../../lib/notch-gate.js";
import { remapToSequenceTime } from "../../lib/resolve-formatted-words.js";
import type { LocateResult, ResolvedProject, ResolvedSequence } from "../../lib/types.js";
import type { ScriptSegment } from "../../lib/script.js";
import { backupProject, FIXTURES } from "../fixture-docs.js";

/** Draft speaker → voice, as `--speakers` gives it. The narration is a second recording. */
const SPEAKERS = {
  "112": { adam: "Adam", john: "John", narrator: "Narrator" },
  "116": { adam: "Adam", matt: "Matt", narrator: "Narrrator" }, // the backup's spelling
};
/** An episode's real draft, or `116-tape`: a draft made of an hour of the tape (`tapeDraft`). */
export const BUILDS = ["112", "116", "116-tape"] as const;
export type BuildName = (typeof BUILDS)[number];

const HZ = 100;
const REFINE = { reach: NOTCH_REACH, loudDb: NOTCH_LOUD_DB, gainDb: NOTCH_GAIN_DB, reachScale: 0 };

type Env = { rms: Float64Array; hz: number; threshold: number };
export type EdgeSources = { snap: EnergyLookup; trackSnap: TrackEnergy; anchors: LabelAnchors; noise: LabelNoise };

/** A repeatable number in [0, 1) for a place on the tape. */
const jitter = (n: number) => {
  const x = Math.sin(n * 12.9898) * 43758.5453;
  return x - Math.floor(x);
};
const maxOf = (envs: Env[]): Env => {
  const rms = new Float64Array(Math.max(...envs.map((e) => e.rms.length)));
  for (const e of envs) for (let i = 0; i < e.rms.length; i++) if (e.rms[i] > rms[i]) rms[i] = e.rms[i];
  return { rms, hz: HZ, threshold: 0.004 };
};

function sequenceSources(seq: ResolvedSequence, into: EdgeSources): void {
  const tracks: { id: string; env: Env }[] = [];
  for (const t of seq.tracks) {
    const words = remapToSequenceTime(t.alignment, t.scene.timeline?.superTau?.taus ?? [])
      .filter((w) => w.endTime > w.startTime)
      .sort((a, b) => a.startTime - b.startTime);
    const id = words.find((w) => w.speaker?.speakerId)?.speaker?.speakerId;
    if (!id) continue;
    const rms = new Float64Array(Math.ceil((words[words.length - 1].endTime + 5) * HZ)).fill(0.0005);
    const level = (t0: number, t1: number, v: number) => {
      for (let i = Math.max(0, Math.round(t0 * HZ)); i < Math.min(rms.length, Math.round(t1 * HZ)); i++) rms[i] = Math.max(rms[i], v);
    };
    const tiles: { s: number; e: number; tail?: number }[] = [];
    const noise: { s: number; e: number }[] = [];
    words.forEach((w, i) => {
      const next = words[i + 1]?.startTime ?? w.endTime + 5;
      const gap = next - w.endTime;
      // the sound starts and ends a little off the transcript's marks; one word in 40 has no tile
      const s = w.startTime + (jitter(w.startTime) - 0.5) * 0.06;
      const e = Math.max(s + 0.03, w.endTime + (jitter(w.endTime) - 0.5) * 0.1);
      level(s, e, 0.03 + 0.1 * jitter(i));
      if (jitter(i * 7) > 0.025) tiles.push({ s, e });
      if (gap > 0.6 && jitter(i * 3) > 0.5) {
        const at = w.endTime + gap * 0.4;
        const until = Math.min(next - 0.05, at + 0.25);
        level(at, until, jitter(i * 5) > 0.5 ? 0.02 : 0.007);
        noise.push({ s: at, e: until });
      }
    });
    tiles.sort((a, b) => a.s - b.s);
    tiles.forEach((w, i) => {
      const tail = tiles[i + 1]?.s ?? w.e + 5;
      if (tail > w.e) w.tail = tail;
    });
    tracks.push({ id, env: { rms, hz: HZ, threshold: 0.004 } });
    into.anchors.set(id, tiles);
    into.noise.set(id, noise);
  }
  if (!tracks.length) return;
  into.snap.set(seq.mediaRef.id, maxOf(tracks.map((t) => t.env)));
  for (const t of tracks) {
    into.trackSnap.bySpeaker.set(t.id, t.env);
    const others = tracks.filter((o) => o !== t);
    if (others.length) into.trackSnap.othersBySpeaker.set(t.id, maxOf(others.map((o) => o.env)));
  }
}

export function edgeSources(project: ResolvedProject): EdgeSources {
  const out: EdgeSources = { snap: new Map(), trackSnap: { bySpeaker: new Map(), othersBySpeaker: new Map() }, anchors: new Map(), noise: new Map() };
  for (const seq of project.sequences) sequenceSources(seq, out);
  return out;
}

export interface Loaded {
  project: ResolvedProject;
  segments: ScriptSegment[];
  located: LocateResult;
  sources: EdgeSources;
}

/**
 * An hour of the interview as a draft: each turn a line, from the tracks' own words. So it has
 * what a real draft has little of: interjections inside another turn (the reconcile), words the
 * sequence gave to the other speaker (the gap bridge), and lines split by ` ... `.
 */
function tapeDraft(project: ResolvedProject): string {
  const said = project.sequences[0].tracks
    .flatMap((t) => remapToSequenceTime(t.alignment, t.scene.timeline?.superTau?.taus ?? []).map((w) => ({ ...w, name: t.scene.name })))
    .filter((w) => w.startTime > 600 && w.startTime < 4200)
    .sort((a, b) => a.startTime - b.startTime);
  const turns: { name: string; words: string[] }[] = [];
  for (const w of said) {
    if (turns.at(-1)?.name !== (w.name ?? "?")) turns.push({ name: w.name ?? "?", words: [] });
    turns.at(-1)!.words.push(w.word);
  }
  return turns
    .map(({ name, words }, i) => {
      const text = words.length > 14 ? `${words.slice(0, 5).join(" ")} ... ${words.slice(8).join(" ")}` : words.join(" ");
      return `${i % 25 === 0 ? `## Part ${i / 25 + 1}\n\n` : ""}> ${name}: ${text}\n`;
    })
    .join("\n");
}

/** The draft matched against the backup, narration included, no LLM and no embedding. */
export async function locateBuild(name: BuildName): Promise<Loaded> {
  const ep = name === "112" ? "112" : "116";
  const project = await backupProject(`${ep}/${ep}.debackup`);
  const segments = buildSegments(name === "116-tape" ? tapeDraft(project) : readFileSync(join(FIXTURES, ep, "draft4.md"), "utf8"));
  const speakers = new Map(Object.entries(SPEAKERS[ep]));
  const located = await locateSegments(segments, project.sequences, project.tracks, project.compositions, project.voiceMap, speakers);
  return { project, segments, located, sources: edgeSources(project) };
}

/** `labels`: all the edge inputs. `level`: energy, no tiles, no slide. `words`: the transcript alone. */
export type EdgeMode = "labels" | "level" | "words";

export function emit({ project, segments, located, sources: s }: Loaded, mode: EdgeMode) {
  const provenance: SpecProvenance = new Map();
  const edits =
    mode === "words"
      ? computeBuildCompositionEdits(segments, located, project, "golden", undefined, undefined, undefined, undefined, undefined, provenance)
      : mode === "level"
        ? computeBuildCompositionEdits(segments, located, project, "golden", s.snap, s.trackSnap, undefined, undefined, undefined, provenance)
        : computeBuildCompositionEdits(segments, located, project, "golden", s.snap, s.trackSnap, s.anchors, REFINE, undefined, provenance, s.noise);
  return { edits, provenance, assembly: located.stats.assembly! };
}
