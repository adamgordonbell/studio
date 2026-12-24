/**
 * edge-sources.ts — read what the sound and the labeling say of a project's recordings, for the
 * build's edge placement (lib/build/place-edges.ts, which may not import audio itself).
 *
 * In: the project, the recordings its clips play, an audio fetcher. Out: a `RecordingSound`
 * (lib/build/edge-inputs.ts) for each, all its tracks on its one clock. Knows nothing of the draft or
 * its matches.
 */

import type { LabelAnchor, RecordingSound, TrackE } from "../lib/build/edge-inputs.js";
import { recordingSound, type TrackSound } from "../lib/build/recording-sound.js";
import { buildHighResEnergyMap, HIGH_RES_HZ, type AudioFetcher } from "../lib/audio/audio-energy.js";
import { fetchTrackEnergy, trackMeta } from "../lib/audio/resolve-energy.js";
import { localProjectId } from "../lib/project-local-id.js";
import { currentLabels, labelsDirFor, type Tilings } from "../lib/labels.js";
import { trackClock, seqToTrack, trackToSeq, DIRECT_CLOCK } from "../lib/audio/track-clock.js";
import { asSeq, type SeqT, type TrackT } from "../lib/clock-types.js";
import { outEnd, trackSlots, playsInPlace, type TrackSeg } from "../lib/coordinate-clock.js";
import type { Tau, ResolvedProject, ResolvedTrack } from "../lib/types.js";
import { Tiling } from "../lib/tiling.js";
import { readNumber } from "./flags.js";

/**
 * Silence threshold for boundary snapping. Unlike the trim-silence adaptive
 * threshold (p90×0.20, deliberately conservative), snapping needs to find the
 * *true* silence trough between words so an edge can't stop inside a decaying
 * word tail. We anchor low to the noise floor (gated WAVs sit near zero in
 * silence): threshold = max(p10×3, p90×fraction), fraction default 0.05.
 * Tunable via SNAP_FRACTION for quick experiments.
 */
function snapThreshold(rms: Float64Array): number {
  const nz: number[] = [];
  for (let i = 0; i < rms.length; i++) if (rms[i] > 0) nz.push(rms[i]);
  if (nz.length < 100) return 0.01;
  nz.sort((a, b) => a - b);
  const pct = (p: number) => nz[Math.min(nz.length - 1, Math.floor(nz.length * p))];
  const p10 = pct(0.1),
    p50 = pct(0.5),
    p90 = pct(0.9);
  const frac = process.env.SNAP_FRACTION ? readNumber(process.env.SNAP_FRACTION, { min: 0 }) : 0.05;
  const thr = Math.max(p10 * 3, p90 * frac);
  const db = (x: number) => (20 * Math.log10(x + 1e-12)).toFixed(0);
  console.log(
    `   [snap] energy p10=${db(p10)}dB p50=${db(p50)}dB p90=${db(p90)}dB → threshold=${db(thr)}dB (frac=${frac})`,
  );
  return thr;
}

/**
 * Raw-clock RMS → sequence-clock RMS through a track's scene clock (lib/audio/track-clock.ts):
 * every sequence frame reads the raw frame the scene plays there, 0 where it plays nothing
 * (spacer / cut). Identity (no clock, or an identity layout) returns the array untouched, so
 * episodes whose tracks were never shifted build exactly as before. Needed since
 * `spread-crosstalk` runs BEFORE the first dump (process v2): a spread inserts silence
 * on both track scenes, so raw time ≠ sequence time from the first spread onward.
 */
function rmsToSequenceClock(rms: Float64Array, hz: number, segs: TrackSeg[] | undefined): Float64Array {
  if (!segs) return rms;
  if (playsInPlace(segs, 0.01)) return rms;
  const seqLen = segs.reduce((m, g) => Math.max(m, outEnd(g)), 0);
  const out = new Float64Array(Math.ceil(seqLen * hz));
  for (let i = 0; i < out.length; i++) {
    const src = seqToTrack(segs, asSeq(i / hz));
    if (src == null) continue;
    const j = Math.floor(src * hz);
    if (j >= 0 && j < rms.length) out[i] = rms[j];
  }
  return out;
}

/**
 * Whether a track of the project does not play its recording straight through from 0. When none does,
 * raw time is sequence time and is read as it is.
 *
 * Load-bearing: the edge placement compares per-track RAW data (the audio's level, the `.labels/`
 * tiles) with sequence-clock word times. The two are the same clock only while every track scene is
 * length-preserving (audio at offset 0, cuts as spacers: what import and redact make). A shifted
 * clip (`spread-crosstalk`), a shortening cut or a speed change breaks that, and the cuts would land
 * at wrong instants, so everything raw is then read through each track's own clock. Per-track WORDS
 * already are (`rawWordsBySpeaker`). See lib/audio/track-clock.ts.
 */
function hasShiftedTrack(project: ResolvedProject): boolean {
  const shifted: string[] = [];
  for (const t of project.tracks) {
    for (const slot of trackSlots(t.scene.timeline?.superTau?.taus ?? [])) {
      if (slot.kind !== "audio") continue;
      const { outStart, srcStart, srcEnd, speed } = slot.seg;
      if (!playsInPlace([slot.seg], 0.01)) {
        shifted.push(`${t.scene.name ?? t.mediaRef.id}: clip src [${srcStart.toFixed(2)}, ${srcEnd.toFixed(2)}] plays at ${outStart.toFixed(2)} (speed ${speed})`);
      }
    }
  }
  if (shifted.length > 0)
    console.log(
      `\n   [clock] ${shifted.length} shifted track clip(s) (spread / edited scene) — raw-clock energy + labels translated through the scene clocks; e.g. ${shifted[0]}`,
    );
  return shifted.length > 0;
}

/** A track's tiles on the clock its recording is laid on (`clock`): its words, each with the silence or noise after
 *  it, and its noise. A tile the scene plays only part of is left out (`Tiling.lift` would keep the part):
 *  its edge is a cut, not the word's own, and is nothing to place another edge by. */
export function edgeTiles(labels: Tiling<TrackT>, clock: Parameters<typeof trackToSeq>[0]): { words: LabelAnchor[]; noise: { s: SeqT; e: SeqT }[] } {
  const onSequence = (spans: readonly { start: TrackT; end: TrackT }[]) =>
    spans
      .map((l) => ({ s: trackToSeq(clock, l.start), e: trackToSeq(clock, l.end) }))
      .filter((w): w is { s: SeqT; e: SeqT } => w.s != null && w.e != null && w.e > w.s)
      .sort((a, b) => a.s - b.s);
  // The tiling is complete (word | silence | noise), so the run after a word
  // extends exactly to the next word's onset — that span is the word's `tail`
  // (the trailing silence a content-cut end carries; see carryTrailingSilence).
  const words = onSequence(labels.words.filter((w) => !w.part)).map((w, i, arr): LabelAnchor => {
    const tail = i + 1 < arr.length ? arr[i + 1].s : (trackToSeq(clock, labels.end) ?? w.e);
    return tail > w.e ? { ...w, tail } : w;
  });
  return { words, noise: onSequence(labels.runs("noise")) };
}

/** What was read of one track, on its own clock. */
export interface TrackRead {
  speakerId: string;
  level?: { rms: Float64Array; threshold: number };
  tilings?: Tilings | null;
}

/** The tracks heard when a clip plays `refId`: a sequence's, or for a clip that cites a recording
 *  itself (a project with no sequence) that recording's alone, whose own time the clip is on. */
function tracksOf(project: ResolvedProject, refId: string): { tracks: ResolvedTrack[]; direct: boolean } {
  const seq = project.sequences.find((s) => s.mediaRef.id === refId);
  return seq ? { tracks: seq.tracks, direct: false } : { tracks: project.tracks.filter((t) => t.mediaRef.id === refId), direct: true };
}

/** Each recording's sound from what was read of its tracks, every track laid on the recording's clock. */
export function layRecordings(
  project: ResolvedProject,
  refIds: ReadonlySet<string>,
  read: ReadonlyMap<ResolvedTrack, TrackRead>,
  mixes: ReadonlyMap<string, TrackE> = new Map(),
): Map<string, RecordingSound> {
  const shifted = hasShiftedTrack(project);
  return new Map(
    [...refIds].map((refId) => {
      const { tracks, direct } = tracksOf(project, refId);
      const laid = tracks.flatMap((t): TrackSound[] => {
        const r = read.get(t);
        if (!r) return [];
        const clock = shifted && !direct ? trackClock(t) : undefined;
        const level = r.level && { rms: rmsToSequenceClock(r.level.rms, HIGH_RES_HZ, clock), hz: HIGH_RES_HZ, threshold: r.level.threshold };
        const { words, noise } = edgeTiles((direct ? r.tilings?.recorded : r.tilings?.edited) ?? Tiling.none(), clock ?? DIRECT_CLOCK);
        return [{ speakerId: r.speakerId, level, words: words.length ? words : undefined, noise: noise.length ? noise : undefined }];
      });
      return [refId, recordingSound(laid, mixes.get(refId))];
    }),
  );
}

/**
 * Everything the edge placement reads, for the recordings in `refIds`: the level of each and of each
 * of its tracks (`fetcher`: an asset's slot in the audio cache), and unless `noLabel` the tiles of
 * every labeled track. Without audio a recording's edges fall back to the transcript's times.
 */
export async function readEdgeSources(
  project: ResolvedProject,
  refIds: ReadonlySet<string>,
  fetcher: AudioFetcher,
  opts: { noLabel?: boolean } = {},
): Promise<Map<string, RecordingSound>> {
  const taus = [...refIds].map((id) => ({ audioSegment: { mediaRefId: id } }) as Tau);
  const mixes = new Map<string, TrackE>();
  for (const [id, { rms, hz }] of await buildHighResEnergyMap(project, taus, fetcher)) mixes.set(id, { rms, hz, threshold: snapThreshold(rms) });
  if (mixes.size === 0) {
    console.log("\n   [snap] no source energy available — boundaries fall back to alignment-only (contiguous) joins");
  }

  const read = new Map<ResolvedTrack, TrackRead>();
  const labelsDir = labelsDirFor(localProjectId(project.doc));
  for (const t of new Set([...refIds].flatMap((id) => tracksOf(project, id).tracks))) {
    const idx = project.tracks.indexOf(t);
    const meta = trackMeta(project, t, idx);
    if (!meta) continue;
    const level = (await fetchTrackEnergy(project, idx, fetcher)) ?? undefined;
    if (level) console.log(`   [snap] per-track ${meta.name}`);
    const labels = opts.noLabel ? undefined : currentLabels(project, t, meta, labelsDir);
    if (labels?.why) console.log(`   [label] ⚠ ${meta.name}: ${labels.why}. Its cut edges are placed by ${labels.is === "older" ? "those" : "level alone"}`);
    read.set(t, { speakerId: meta.speakerId, level, tilings: labels?.is === "older" ? labels.older : labels?.tilings });
  }
  const labeled = [...read.values()].filter((r) => r.tilings?.recorded.words.length).length;
  if (labeled) console.log(`\n   [label] cut placement from labeling anchors for ${labeled} track(s)`);
  return layRecordings(project, refIds, read, mixes);
}
