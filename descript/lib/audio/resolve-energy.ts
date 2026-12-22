/**
 * resolve-energy.ts — the single front door for "loudness for this project."
 *
 * Every command and rule gets energy the same way: ask the AudioFetcher for an asset and
 * measure the file it returns. The fetcher returns the asset's slot in the audio cache, which
 * holds a download or, when the uploaded file is on this machine and was named with
 * `--source-audio`, a link to that file (`seedSourceAudio`). There is no second, local-file
 * path through the energy code.
 *
 * Stays inside the audio concern boundary: takes an AudioFetcher callback, never
 * jwt/projectId or transport.
 */

import { asTrack, type TrackT } from "../clock-types.js";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { audioSlotPath, isCloudFile, seedAudioSlot } from "../audio-cache-dir.js";
import {
  buildHighResEnergyMap,
  computeRMSCachedByFile,
  HIGH_RES_HZ,
  type EnergyMap,
  type AudioFetcher,
} from "./audio-energy.js";
import type { ResolvedProject, Tau } from "../types.js";
import { asTrackName, type TrackName } from "../id-types.js";
import { kthSmallest, positives } from "./order-stat.js";

/** One source track's energy, keyed to a speaker. The list form lets a caller
 *  pick the "kept" track at any boundary by argmax (no alignment metadata
 *  needed) and judge a cut against that speaker's own noise floor. */
export interface TrackEnergy {
  speakerId: string;
  name: TrackName;
  /** RMS envelope of this speaker's own recording — indexed by TRACK time. */
  rms: Float64Array;
  hz: number;
  /** Type-only clock marker (energy-db `EnergyWindow.clock`); never set. */
  readonly clock?: TrackT;
  threshold: number;
  /** This track's word spans in TRACK time (sorted by start). Lets a rule ask
   *  "which word does this cut land inside?" to judge a cut against that word's
   *  own energy range (the top-third test), not an absolute level. `w` is the bare
   *  word text, for lexicon tests (e.g. filler detection). */
  words: { t: TrackT; e: TrackT; w: string }[];
}

/** Word spans known to be on a track's own clock (a label file, a hand-built fixture) → the
 *  typed form `TrackEnergy.words` takes. */
export function trackWords(words: { t: number; e: number; w: string }[]): TrackEnergy["words"] {
  return words.map((w) => ({ t: asTrack(w.t), e: asTrack(w.e), w: w.w }));
}

/** Per envelope: an envelope is never written once made, and a server asks again after every
 *  edit for the same (memoised, lib/audio/audio-energy.ts) track envelope. */
const snapMemo = new WeakMap<Float64Array, number>();

/** Snap/seam threshold: anchored to the noise floor so a cut can't stop inside
 *  a decaying tail. max(p10×3, p90×0.05). Shared with the build. */
export function trackSnapThreshold(rms: Float64Array): number {
  const hit = snapMemo.get(rms);
  if (hit !== undefined) return hit;
  const { a: nz, n } = positives(rms);
  // percentiles by selection: the values a sort gives (lib/audio/order-stat.ts)
  const pct = (p: number) => kthSmallest(nz, n, Math.min(n - 1, Math.floor(n * p)));
  const thr = n < 100 ? 0.01 : Math.max(pct(0.1) * 3, pct(0.9) * 0.05);
  snapMemo.set(rms, thr);
  return thr;
}

/**
 * Resolve per-track source energy, one entry per project track that carries a
 * speaker, matched to a source WAV by filename prefix (with positional
 * fallback). Used to judge a cut on the KEPT speaker's own track — in overlaps
 * the combined envelope is masked by the other speaker. Empty if no sources.
 */
/** Per-track metadata (speaker, name, word spans) without energy — shared by the
 *  sync (local-WAV) and async (download-capable) resolvers, and by the label
 *  producer (`cli/ensure-labels.ts`) which needs name+words per track. */
export function trackMeta(
  project: ResolvedProject,
  t: ResolvedProject["tracks"][number],
  idx: number,
): { speakerId: string; name: TrackName; words: TrackEnergy["words"] } | null {
  // The speaker is on the track's alignment words — read it there, so finding a track's NAME
  // doesn't pair its whole transcript (formattedWords; ~15k words a track on a long episode,
  // and the spread batch asks for the name several times per row).
  const speakerId =
    (t.alignment as { speaker?: { speakerId?: string } }[] | undefined)?.find((w) => w?.speaker?.speakerId)?.speaker?.speakerId ??
    t.formattedWords.find((w) => w.speaker)?.speaker?.speakerId;
  if (!speakerId) return null;
  const name = asTrackName(((project.voiceMap.byId.get(speakerId) as unknown as string) ?? `track${idx}`).toString().toLowerCase());
  const meta = { speakerId, name } as { speakerId: string; name: TrackName; words: TrackEnergy["words"] };
  let words: TrackEnergy["words"] | null = null;
  Object.defineProperty(meta, "words", {
    enumerable: true,
    get: () =>
      (words ??= t.formattedWords
        .filter((w) => w.startTime != null && w.endTime != null && w.endTime > w.startTime)
        .map((w) => ({ t: w.startTime, e: w.endTime, w: w.bare ?? "" })) // a track's own words: track time
        .sort((a, b) => a.t - b.t)),
  });
  return meta;
}

const trackEntry = (meta: NonNullable<ReturnType<typeof trackMeta>>, rms: Float64Array): TrackEnergy => ({
  ...meta,
  rms,
  hz: HIGH_RES_HZ,
  threshold: trackSnapThreshold(rms),
});

/** Per-track energy from a list of local files, name-matched to the tracks (3-letter speaker
 *  prefix, else by position). For tests and offline fixtures that hold the WAVs and have no
 *  project to fetch from; commands use `resolveTrackEnergyAsync`. */
export function resolveTrackEnergy(project: ResolvedProject, files: string[]): TrackEnergy[] {
  if (files.length === 0) return [];
  const out: TrackEnergy[] = [];
  project.tracks.forEach((t, idx) => {
    const meta = trackMeta(project, t, idx);
    if (!meta) return;
    const key = meta.name.slice(0, 3);
    const wav = files.find((w) => path.basename(w).toLowerCase().startsWith(key)) ?? files[idx];
    if (!wav) return;
    out.push(trackEntry(meta, computeRMSCachedByFile(wav)));
  });
  return out;
}

/**
 * One track's energy: its OWN asset, through the fetcher. The fetcher returns the asset's slot in
 * the audio cache: a download, or a link to the local file that was uploaded when one was seeded
 * there (`seedSourceAudio`), so there is one path either way. Null for a track with no speaker, or
 * whose audio can't be had: the pass goes on without it.
 */
export async function fetchTrackEnergy(project: ResolvedProject, idx: number, fetcher: AudioFetcher): Promise<TrackEnergy | null> {
  const t = project.tracks[idx];
  const meta = trackMeta(project, t, idx);
  const guid = t.mediaRef?.assetGuid;
  if (!meta || !guid) return null;
  try {
    return trackEntry(meta, computeRMSCachedByFile(await fetcher(guid)));
  } catch {
    return null;
  }
}

/** `fetchTrackEnergy` of every track, the ones without left out. */
export async function resolveTrackEnergyAsync(project: ResolvedProject, opts: { fetcher?: AudioFetcher }): Promise<TrackEnergy[]> {
  const out: TrackEnergy[] = [];
  if (!opts.fetcher) return out;
  for (let idx = 0; idx < project.tracks.length; idx++) {
    const e = await fetchTrackEnergy(project, idx, opts.fetcher);
    if (e) out.push(e);
  }
  return out;
}

/** Expand a comma-list of files and/or directories (directories globbed for audio) into a
 *  deduped list of existing audio files. */
export function expandSourceFiles(opt: string | undefined): string[] {
  const files: string[] = [];
  for (const entry of (opt ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)) {
    if (fs.existsSync(entry) && fs.statSync(entry).isDirectory()) {
      files.push(
        ...fs
          .readdirSync(entry)
          .filter((f) => /\.(wav|flac|m4a|mp3|aiff?)$/i.test(f))
          .map((f) => path.join(entry, f)),
      );
    } else {
      files.push(entry);
    }
  }
  return [...new Set(files)].filter((f) => fs.existsSync(f));
}

/** What Descript recorded for an asset's uploaded file. */
export type AssetIdentity = { size: number; md5: string };

function md5OfFile(file: string): string {
  const hash = createHash("md5");
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(1 << 22);
    for (let n = fs.readSync(fd, buf, 0, buf.length, null); n > 0; n = fs.readSync(fd, buf, 0, buf.length, null)) hash.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

/**
 * `--source-audio`: the files that were uploaded to this project are on this machine, so use
 * them where a download would go. Each file is matched to the asset it was uploaded as and
 * linked into that asset's slot in the audio cache (`seedAudioSlot`); everything downstream
 * then finds it through the ordinary fetcher. Nothing is remembered per project: the link IS
 * the record, and a project with no link downloads.
 *
 * A file is accepted only as the asset it provably is: the byte size and MD5 Descript recorded
 * at upload (`identify`, the transport's artifact lookup). Names play no part. A file that
 * matches nothing is an error, not a guess: two processings of one recording are the same
 * length to the sample, and a re-processed WAV standing in for what Descript plays is how a
 * build once cut on audio the composition does not contain.
 */
export async function seedSourceAudio(
  project: ResolvedProject,
  opt: string | string[] | undefined,
  identify: (assetGuid: string) => Promise<AssetIdentity | null>,
  opts: { log?: (s: string) => void; cacheDir?: string; lenient?: boolean; mode?: "auto" | "link" | "copy" } = {},
): Promise<number> {
  const given = (Array.isArray(opt) ? opt : (opt ?? "").split(",")).map((e) => e.trim()).filter(Boolean);
  if (given.length === 0) return 0;
  const log = opts.log ?? console.log;
  // `lenient` is for files named by standing configuration (the episode's data.toml), not by
  // this command line: a stale pointer is reported and the run goes on with Descript's audio.
  const fail = (msg: string): number => {
    if (!opts.lenient) throw new Error(`--source-audio: ${msg}. Leave the flag off to use Descript's audio.`);
    log(`   [audio] local source files not used: ${msg}`);
    return 0;
  };
  // Only assets whose slot is empty need a file; with none, nothing is read or looked up.
  const wanted = new Map<string, string>();
  for (const ref of project.doc.mediaLibrary.mediaRefs) {
    if (!ref.assetGuid || !ref.audio || ref.audio.trackSceneIds?.length || wanted.has(ref.assetGuid)) continue;
    if (!fs.existsSync(audioSlotPath(ref.assetGuid, "transcribable", opts.cacheDir))) wanted.set(ref.assetGuid, ref.displayName ?? ref.id.slice(0, 8));
  }
  if (wanted.size === 0) return 0;
  const files = expandSourceFiles(given.join(","));
  if (files.length === 0) return fail(`no audio files at ${given.join(", ")}`);
  // A file named outright must match; a file that came in with a folder is only tried.
  const named = new Set(given.map((e) => path.resolve(e)));
  const assets = new Map<string, { name: string; identity: AssetIdentity | null }>();
  for (const [guid, name] of wanted) assets.set(guid, { name, identity: await identify(guid) });
  let seeded = 0;
  for (const file of files) {
    const size = fs.statSync(file).size;
    const sameSize = [...assets].filter(([, a]) => a.identity?.size === size);
    const md5 = sameSize.length > 0 ? md5OfFile(file) : null;
    const hit = sameSize.find(([, a]) => a.identity?.md5 === md5);
    if (!hit) {
      if (!named.has(path.resolve(file))) continue;
      fail(`${path.basename(file)} is not a file this project was made from ` + (sameSize.length > 0 ? `(same size as "${sameSize[0][1].name}", different content)` : `(no media of its size)`));
      continue;
    }
    const cloud = opts.mode === "copy" || (opts.mode !== "link" && isCloudFile(file));
    if (cloud) log(`   [audio] ${path.basename(file)} is "${hit[1].name}", on a cloud mount: copying it into the audio cache…`);
    seedAudioSlot(hit[0], file, opts.cacheDir, opts.mode);
    if (!cloud) log(`   [audio] ${path.basename(file)} is "${hit[1].name}": read in place, no download`);
    assets.delete(hit[0]);
    seeded++;
  }
  if (seeded === 0 && !opts.lenient) return fail(`none of the ${files.length} file(s) at ${given.join(", ")} is a file this project was made from`);
  return seeded;
}

/** Energy for a composition's taus, each ref's audio through the fetcher. */
export async function energyForTaus(project: ResolvedProject, taus: Tau[], fetcher: AudioFetcher): Promise<EnergyMap> {
  return buildHighResEnergyMap(project, taus, fetcher);
}

export async function resolveProjectEnergy(
  project: ResolvedProject,
  refIds: Iterable<string>,
  opts: { fetcher?: AudioFetcher },
): Promise<EnergyMap> {
  const ids = [...refIds];
  if (opts.fetcher && ids.length > 0) {
    const taus = ids.map((id) => ({ audioSegment: { mediaRefId: id } }) as Tau);
    return buildHighResEnergyMap(project, taus, opts.fetcher);
  }
  return new Map();
}
