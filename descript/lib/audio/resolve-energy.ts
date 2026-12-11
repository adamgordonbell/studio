/**
 * resolve-energy.ts — the single front door for "loudness for this project."
 *
 * Two ways the CLI gets per-ref RMS energy: from the local source WAVs we
 * uploaded to Descript (fast, on the Drive mount, recorded in the per-project
 * manifest) or by downloading each ref's audio from Descript. This module
 * unifies both so every command/rule asks the same way, instead of each
 * re-implementing resolution (build, view-waveform, seams, …).
 *
 * Stays inside the audio concern boundary: takes a list of source files and/or
 * an AudioFetcher callback — never jwt/projectId or transport.
 */

import { asTrack, type TrackT } from "../clock-types.js";
import fs from "node:fs";
import path from "node:path";
import {
  buildEnergyMapFromFiles,
  buildHighResEnergyMap,
  combineOnSequenceClock,
  computeRMSCachedByFile,
  sceneSegsForTrack,
  sourceManifestPath,
  HIGH_RES_HZ,
  type EnergyMap,
  type AudioFetcher,
} from "./audio-energy.js";
import type { ResolvedProject, Tau } from "../types.js";
import { asTrackName, type TrackName } from "../id-types.js";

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

/** Snap/seam threshold: anchored to the noise floor so a cut can't stop inside
 *  a decaying tail. max(p10×3, p90×0.05). Shared with the build. */
export function trackSnapThreshold(rms: Float64Array): number {
  const nz: number[] = [];
  for (let i = 0; i < rms.length; i++) if (rms[i] > 0) nz.push(rms[i]);
  if (nz.length < 100) return 0.01;
  nz.sort((a, b) => a - b);
  const pct = (p: number) => nz[Math.min(nz.length - 1, Math.floor(nz.length * p))];
  return Math.max(pct(0.1) * 3, pct(0.9) * 0.05);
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

/** Name-match a local source WAV to a track (3-char speaker prefix, positional
 *  fallback). Returns undefined when there are no sources. */
export function matchWav(name: string, idx: number, sources: string[]): string | undefined {
  if (sources.length === 0) return undefined;
  const key = name.slice(0, 3);
  return sources.find((w) => path.basename(w).toLowerCase().startsWith(key)) ?? sources[idx];
}

export function resolveTrackEnergy(project: ResolvedProject, sources: string[]): TrackEnergy[] {
  if (sources.length === 0) return [];
  const out: TrackEnergy[] = [];
  project.tracks.forEach((t, idx) => {
    const meta = trackMeta(project, t, idx);
    if (!meta) return;
    const wav = matchWav(meta.name, idx, sources);
    if (!wav) return;
    out.push(trackEntry(meta, computeRMSCachedByFile(wav)));
  });
  return out;
}

/**
 * Download-capable per-track energy: prefer a local WAV (name-matched), else
 * download the track's OWN asset by assetGuid via the fetcher. Lets a VIEWER
 * (fst-serve's lints) get per-track energy straight from the project — no local
 * files, no manifest — the same way `resolveProjectEnergy` already downloads the
 * combined refs. One entry per speaker-carrying track that resolves to audio.
 */
export async function resolveTrackEnergyAsync(
  project: ResolvedProject,
  opts: { sources?: string[]; fetcher?: AudioFetcher },
): Promise<TrackEnergy[]> {
  const sources = opts.sources ?? [];
  const out: TrackEnergy[] = [];
  for (let idx = 0; idx < project.tracks.length; idx++) {
    const t = project.tracks[idx];
    const meta = trackMeta(project, t, idx);
    if (!meta) continue;
    const wav = matchWav(meta.name, idx, sources);
    let rms: Float64Array | null = null;
    if (wav) rms = computeRMSCachedByFile(wav);
    else if (opts.fetcher) {
      const guid = t.mediaRef?.assetGuid;
      if (guid) {
        try {
          rms = computeRMSCachedByFile(await opts.fetcher(guid));
        } catch {
          rms = null; // track asset unavailable — skip this track, not the whole pass
        }
      }
    }
    if (rms) out.push(trackEntry(meta, rms));
  }
  return out;
}

/**
 * Expand a comma-list of files and/or directories (dirs globbed for audio) into
 * a deduped list of existing audio files. Pure path resolution — NO manifest
 * read or write — so a viewer can honor an explicit --source without inheriting
 * (or mutating) the build's per-project manifest. Falls back to SNAP_WAVS env.
 */
export function expandSourceFiles(opt: string | undefined): string[] {
  const raw = opt || process.env.SNAP_WAVS;
  const files: string[] = [];
  if (raw) {
    for (const entry of raw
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
  }
  return [...new Set(files)].filter((f) => fs.existsSync(f));
}

/**
 * Resolve the local source audio for a project. Accepts a comma-list of files
 * and/or directories (dirs globbed for audio); falls back to the per-project
 * manifest, then the SNAP_WAVS env. When resolved from an explicit source, the
 * manifest is written so later runs need no flag. These are the WAVs uploaded
 * to Descript — normally still on the Drive mount.
 *
 * NOTE: the manifest is for the BUILD's snap energy. A *viewer* (fst-serve)
 * must NOT read it — it draws the composition's referenced media instead, so it
 * can't diverge from Descript. Viewers use expandSourceFiles for explicit
 * --source only. See fst-serve loadProject.
 */
export function resolveSourceAudio(opt: string | undefined, projectId: string): string[] {
  const raw = opt || process.env.SNAP_WAVS;
  let files = expandSourceFiles(opt);
  const manifest = sourceManifestPath(projectId);
  if (files.length === 0 && fs.existsSync(manifest)) {
    try {
      files = JSON.parse(fs.readFileSync(manifest, "utf-8")) as string[];
    } catch {
      /* ignore malformed manifest */
    }
  }
  files = [...new Set(files)].filter((f) => fs.existsSync(f));
  if (files.length > 0 && raw) fs.writeFileSync(manifest, JSON.stringify(files, null, 2));
  return files;
}

/**
 * Build a per-ref RMS energy map for the given refs. Prefers local source WAVs
 * (each ref mapped from the combined-track energy); falls back to downloading
 * each ref from Descript via the fetcher. Returns an empty map if neither is
 * available (callers degrade to alignment-only / skip energy work).
 */
/**
 * Energy for a composition's taus: from local source WAVs when the caller has them
 * (`--source-audio`, `SNAP_WAVS`, or the project's source manifest the build wrote),
 * else by downloading each ref. The download path dies past 2 GB (Node buffer) — a
 * 49-min 1080p ref — and leaves an empty cache file, so local sources aren't just faster.
 */
export async function energyForTaus(
  project: ResolvedProject,
  taus: Tau[],
  fetcher: AudioFetcher,
  sources?: string[],
): Promise<EnergyMap> {
  if (sources && sources.length > 0) {
    const ids = new Set(taus.map((t) => t.audioSegment?.mediaRefId).filter((x): x is string => !!x));
    console.log(`  Energy (100hz) from ${sources.length} local source file(s): ${sources.map((s) => path.basename(s)).join(", ")}`);
    return resolveProjectEnergy(project, ids, { sources });
  }
  console.log("  Downloading audio for high-res energy analysis (100hz)...");
  return buildHighResEnergyMap(project, taus, fetcher);
}

/** A sequence's combined energy on the SEQUENCE clock from local per-track files, or null
 *  when its tracks can't each be matched to a file (caller falls back to the raw combine). */
function layLocalTracks(project: ResolvedProject, tracks: ResolvedProject["tracks"], sources: string[]): Float64Array | null {
  const laid: { rms: Float64Array; segs: ReturnType<typeof sceneSegsForTrack>["segs"] }[] = [];
  const used = new Set<string>();
  let seqLen = 0;
  for (const track of tracks) {
    const idx = project.tracks.indexOf(track);
    const meta = trackMeta(project, track, idx);
    if (!meta) continue; // no speaker on it — nothing to lay
    const wav = matchWav(meta.name, idx, sources);
    if (!wav || used.has(wav)) return null;
    used.add(wav);
    const rms = computeRMSCachedByFile(wav);
    const { segs, end } = sceneSegsForTrack(track, rms.length);
    laid.push({ rms, segs });
    if (end > seqLen) seqLen = end;
  }
  return laid.length ? combineOnSequenceClock(laid, seqLen) : null;
}

export async function resolveProjectEnergy(
  project: ResolvedProject,
  refIds: Iterable<string>,
  opts: { sources?: string[]; fetcher?: AudioFetcher },
): Promise<EnergyMap> {
  const ids = [...refIds];
  if (opts.sources && opts.sources.length > 0) {
    const emap: EnergyMap = new Map();
    for (const id of ids) {
      // A SEQUENCE ref is read on the sequence clock (a comp tau's offset is sequence time),
      // so each track's file energy has to be laid through its scene first. Indexing the
      // files by raw time is right only while the scene is an identity layout: every spread
      // inserts a spacer, and after one episode's 156 spreads the raw index was up to 185 s off —
      // trim-silence then "found" silence in speech and cut it (2026-12-04).
      const seq = project.sequences.find((q) => q.mediaRef.id === id);
      const laid = seq ? layLocalTracks(project, seq.tracks, opts.sources) : null;
      if (laid) emap.set(id, { rms: laid, hz: HIGH_RES_HZ });
      else for (const [k, v] of buildEnergyMapFromFiles(id, opts.sources)) emap.set(k, v);
    }
    return emap;
  }
  if (opts.fetcher && ids.length > 0) {
    const taus = ids.map((id) => ({ audioSegment: { mediaRefId: id } }) as Tau);
    return buildHighResEnergyMap(project, taus, opts.fetcher);
  }
  return new Map();
}
