/**
 * music-add.ts — `descript music add`: a score in bars and words, built as beds under a composition.
 *
 *   in      a score file and a composition; music.ts has read the command line
 *   out     the talk on its bars, the music under it, the table of it and how much each bed repeats itself; saved with --apply, as one run in History
 *   owns    the recordings: found in the project or uploaded, once, under a name that says their tempo and landing
 *   not     the format (lib/bar-score.ts), the building (lib/bar-score-plan.ts)
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { barSeconds, parseBarScore, type BarBed } from "../lib/bar-score.js";
import { barTable, checkNames, planBarScore, type BarBedMade, type BarTake } from "../lib/bar-score-plan.js";
import { energiesForFile } from "../lib/audio/audio-energy.js";
import { decodeAsMixed } from "../lib/audio/mixdown-media.js";
import { notesOfFile, type NoteFrames } from "../lib/audio/note-frames.js";
import { SAMPLE_RATE } from "../lib/audio/mixdown-render.js";
import { seedAudioSlot } from "../lib/audio-cache-dir.js";
import { uploadAsset } from "../lib/descript-api.js";
import { rowOfStep } from "../lib/fst/record-edit.js";
import { varietyLines, varietyOf, type Unheard, type Variety } from "../lib/fst/music-variety.js";
import { barOf, musicBeds } from "../lib/fst/music-view.js";
import { mustGet } from "../lib/maps.js";
import { musicMediaRefEdit } from "../lib/media-ref.js";
import { cname, requireComposition } from "../lib/pick-comp.js";
import { findExistingMediaRef, probeAudioFile, registerAudioMediaRef, type LocalAudioFile } from "../lib/register-media.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { DescriptDocument, MediaRef, ResolvedProject } from "../lib/types.js";
import { FlagError } from "./flags.js";
import { finishLiveEdit, gateLiveEdit, saveLiveEdit, type LiveEdit } from "./live-edit.js";
import { openLive } from "./open-live.js";
import { Originals } from "./original-media.js";
import { compositionOrExit } from "./shared.js";

export interface AddOptions { comp?: string; apply: boolean; force: boolean; replace: boolean }

export function scoreIn(file: string): BarBed[] {
  try {
    return parseBarScore(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch (e) {
    throw new FlagError(`${file}: ${(e as Error).message}`);
  }
}

/** The name a recording has in the project. Music mode and `music list` read a bar and a landing off it, and a
 *  document says neither. */
export function takeName(filename: string, beds: readonly BarBed[], isIt: (file: string) => boolean): string {
  const ext = path.extname(filename), stem = filename.slice(0, -ext.length || undefined);
  const uses = beds.flatMap((b) => b.pieces.filter((p) => isIt(p.file)).map((p) => ({ b, p }))), last = uses.find(({ p }) => p.toEnd);
  const bed = beds.find((b) => [...b.pieces, ...b.over].some((p) => isIt(p.file))), tempo = barOf(filename) === null && bed ? ` ${bed.bpm}bpm` : "";
  const lands = last && !/\blands?\b/i.test(stem) ? ` lands ${Number((last.p.firstBeat + (last.p.bar + last.p.bars) * barSeconds(last.b)).toFixed(3))}s` : "";
  return `${stem}${tempo}${lands}${ext}`;
}

/** `had`: the recording the project has, to play; `also`: the same one under every name there, for a bed laid with it. */
interface Take { file: LocalAudioFile; paths: string[]; pcm: Float32Array; had?: MediaRef; also: string[] }

export async function takesOf(beds: readonly BarBed[], doc: DescriptDocument): Promise<Take[]> {
  const byMd5 = new Map<string, Omit<Take, "also">>();
  for (const p of new Set(beds.flatMap((b) => [...b.pieces, ...b.over].map((x) => x.file)))) {
    const file = probeAudioFile(p), had = byMd5.get(file.md5);
    if (had) had.paths.push(p);
    else byMd5.set(file.md5, { file, paths: [p], pcm: await decodeAsMixed(p, SAMPLE_RATE) });
  }
  return [...byMd5.values()].map((t): Take => {
    const stem = t.file.filename.replace(/\.\w+$/, ""), named = { ...t.file, filename: takeName(t.file.filename, beds, (f) => t.paths.includes(f)) };
    // by any name an earlier score gave it; but one that ends a bed needs the name that says where it lands
    const names = [named.filename, ...doc.mediaLibrary.mediaRefs.flatMap((r) => (r.displayName?.startsWith(`${stem} `) || r.displayName === t.file.filename ? [r.displayName] : []))];
    const same = names.flatMap((filename) => findExistingMediaRef(doc, { ...named, filename }) ?? []), ends = beds.some((b) => b.pieces.some((p) => p.toEnd && t.paths.includes(p.file)));
    const had = same.find((r) => !ends || r.displayName === named.filename);
    return { ...t, file: named, also: same.map((r) => r.id), ...(had ? { had } : {}) };
  });
}

/** How much each bed repeats itself, as it lies in the last project. */
async function varietiesOf(made: readonly BarBedMade[], comp: string, takes: readonly { ref: string; file: string }[]): Promise<(Variety | Unheard)[]> {
  const sounds = new Map<string, NoteFrames>(), { doc, compositions } = made[made.length - 1].after, beds = musicBeds(doc, requireComposition(compositions, comp));
  for (const t of takes) sounds.set(t.ref, await notesOfFile(t.file));
  return made.map((m) => {
    const bed = beds.find((b) => b.layers.some((l) => m.layers.includes(l.id)));
    return bed ? varietyOf(bed, sounds) : { not: "it is not there any more" };
  });
}

const asSaid = (made: readonly BarBedMade[], varieties: readonly (Variety | Unheard)[]) =>
  made.map((m, i) => ({ variety: varieties[i], composition: m.comp, start: m.start, bars: m.bars, levels: m.levels, lastWordToNextVoice: m.toNext ?? null, rows: m.rows, notes: m.notes }));

export async function addMusic(jwt: string, projectId: string, beds: readonly BarBed[], { comp: wanted, apply, force, replace }: AddOptions, held: () => Promise<void>): Promise<void> {
  const { store, project: loaded, target: comp } = await openLive(jwt, projectId, {
    apply, force, share: true,
    resolve: (project, { name }) => {
      const found = cname(compositionOrExit(project.compositions, wanted, name));
      checkNames(project, found, beds);
      return found;
    },
  });
  const takes = await takesOf(beds, loaded.doc), fresh = takes.filter((t) => !t.had);
  for (const t of takes) console.log(`   ${t.file.filename}: ${t.file.duration.toFixed(2)} s, ${t.had ? "in the project already" : apply ? "to be uploaded" : "not in the project yet"}`);
  const ear = new Originals(jwt, projectId, (l) => console.log(l));

  /** Built with the recordings the project has, and `added` for the others. */
  const build = async (added: ReadonlyMap<Take, ReturnType<typeof musicMediaRefEdit>>): Promise<{ made: BarBedMade[]; project: ResolvedProject }> => {
    const withRefs = added.size ? applyEdits(loaded, [...added.values()], { share: true }) : loaded, byPath = new Map<string, BarTake>();
    for (const t of takes) {
      const ref = t.had ?? mustGet(added, t, "recording").mediaRef;
      for (const p of t.paths) byPath.set(p, { mediaRefId: ref.id, duration: ref.audio?.duration ?? t.file.duration, label: t.file.filename, pcm: t.pcm, also: t.also });
    }
    const made = await planBarScore(withRefs, comp, beds, { sr: SAMPLE_RATE, listen: ear.listen, takes: byPath }, { replace });
    return { made, project: made[made.length - 1].after };
  };
  const standIns = new Map(fresh.map((t) => [t, musicMediaRefEdit({ displayName: t.file.filename, duration: t.file.duration, channelCount: t.file.channelCount, assetGuid: "not-uploaded", energies: energiesForFile(t.file.path), mintId: () => crypto.randomUUID() })]));
  let { made, project } = await build(standIns);
  const varieties = await varietiesOf(made, comp, takes.map((t) => ({ ref: t.had?.id ?? mustGet(standIns, t, "recording").mediaRef.id, file: t.file.path })));
  made.forEach((m, i) => console.log(`\n${beds.length > 1 ? `Bed ${i + 1} on` : "On"} "${comp}", ${m.bars} bars at ${beds[i].bpm} bpm:\n${[...barTable(m), ...varietyLines(varieties[i])].map((l) => `   ${l}`).join("\n")}`));

  const ending = (refusedNote: string): LiveEdit => ({
    store, projectId, project, apply, way: "direct", note: { ops: ["music"] }, refusedNote, table: asSaid(made, varieties), toSave: "nothing uploaded; pass --apply to upload and save",
    history: made.map(({ pre, after }) => ({ op: "music add", comp, pre, rows: () => rowOfStep(pre, after, { op: "music add", comp }) })),
  });
  if (!gateLiveEdit(ending("Nothing uploaded."))) return;
  await held();
  if (fresh.length) {
    console.log(`\nUploading ${fresh.length} recording(s)...`);
    const real = new Map<Take, ReturnType<typeof musicMediaRefEdit>>();
    for (const t of fresh) real.set(t, await registerAudioMediaRef(t.file, { upload: async (f) => { const up = await uploadAsset(jwt, projectId, f); seedAudioSlot(up.assetGuid, t.file.path); return up; } }));
    ({ made, project } = await build(real));
    await held();
    await finishLiveEdit(ending("The recording is in the project's storage and nothing refers to it."));
  } else await saveLiveEdit(ending(""));
  console.log(`\nURL: https://web.descript.com/${projectId}`);
}
