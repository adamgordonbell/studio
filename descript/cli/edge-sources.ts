/**
 * edge-sources.ts — read what the sound and the labeling say of a project's recordings, for the
 * build's edge placement (lib/build/place-edges.ts, which may not import audio itself).
 *
 * In: the project, the recordings its clips play, an audio fetcher. Out: the energy and tiles of
 * lib/build/edge-inputs.ts, all on the sequence clock. Knows nothing of the draft or its matches.
 */

import type { EnergyLookup, TrackEnergy, LabelAnchors, LabelNoise, LabelAnchor } from "../lib/build/edge-inputs.js";
import {
  buildHighResEnergyMap,
  HIGH_RES_HZ,
  type AudioFetcher,
  type EnergyMap,
} from "../lib/audio/audio-energy.js";
import { resolveTrackEnergyAsync, trackMeta } from "../lib/audio/resolve-energy.js";
import { resolveAll } from "../lib/coordinate-clock.js";
import { localProjectId } from "../lib/project-local-id.js";
import { readTrackLabels, labelsDirFor } from "../lib/labels.js";
import { sceneClocks, seqToTrack, trackToSeq, requireClock, DIRECT_CLOCK } from "../lib/audio/track-clock.js";
import { asSeq, asTrack, later, type SeqT } from "../lib/clock-types.js";
import { outEnd, type Seg } from "../lib/coordinate-clock.js";
import type { Tau, ResolvedProject } from "../lib/types.js";
import type { TrackName } from "../lib/id-types.js";
import type { TileLabel } from "../lib/labels.js";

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
  const frac = process.env.SNAP_FRACTION ? parseFloat(process.env.SNAP_FRACTION) : 0.05;
  const thr = Math.max(p10 * 3, p90 * frac);
  const db = (x: number) => (20 * Math.log10(x + 1e-12)).toFixed(0);
  console.log(
    `   [snap] energy p10=${db(p10)}dB p50=${db(p50)}dB p90=${db(p90)}dB → threshold=${db(thr)}dB (frac=${frac})`,
  );
  return thr;
}

/** Attach a per-ref adaptive snap threshold to a raw energy map. */
function thresholdMap(emap: EnergyMap): EnergyLookup {
  const out: EnergyLookup = new Map();
  for (const [id, e] of emap) out.set(id, { rms: e.rms, hz: e.hz, threshold: snapThreshold(e.rms) });
  return out;
}

/**
 * Raw-clock RMS → sequence-clock RMS through a track's scene clock (lib/audio/track-clock.ts):
 * every sequence frame reads the raw frame the scene plays there, 0 where it plays nothing
 * (spacer / cut). Identity (no clock, or an identity layout) returns the array untouched, so
 * episodes whose tracks were never shifted build exactly as before. Needed since
 * `spread-crosstalk` runs BEFORE the first dump (process v2): a spread inserts silence
 * on both track scenes, so raw time ≠ sequence time from the first spread onward.
 */
function rmsToSequenceClock(rms: Float64Array, hz: number, segs: Seg[] | undefined): Float64Array {
  if (!segs) return rms;
  const identity = segs.every((g) => Math.abs(g.outStart - g.srcStart) <= 0.01 && g.speed === 1);
  if (identity) return rms;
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

type SnapTrack = { speakerId: string; name: string; rms: Float64Array; threshold: number };

/**
 * Per-speaker energy for placing clip edges: each track's own audio through the fetcher (the
 * same pull the lint makes), on the sequence clock. An edge is judged on the kept word's OWN
 * speaker track: in overlaps the combined envelope never dips (the other speaker fills the
 * gap), the speaker's own track does. `othersBySpeaker` is the max of all OTHER tracks, used
 * to stop an end-cut carrying into the other speaker. See docs/snap-cut-points.md.
 */
async function fetchTrackSnap(project: ResolvedProject, fetcher: AudioFetcher, clocks?: Map<TrackName, Seg[]>): Promise<TrackEnergy | undefined> {
  const tracks: SnapTrack[] = [];
  for (const t of await resolveTrackEnergyAsync(project, { fetcher })) {
    tracks.push({ speakerId: t.speakerId, name: t.name, rms: rmsToSequenceClock(t.rms, HIGH_RES_HZ, clocks?.get(t.name)), threshold: t.threshold });
    console.log(`   [snap] per-track ${t.name}`);
  }
  return trackSnapOf(tracks);
}

function trackSnapOf(tracks: SnapTrack[]): TrackEnergy | undefined {
  if (tracks.length === 0) return undefined;

  const bySpeaker: TrackEnergy["bySpeaker"] = new Map();
  const othersBySpeaker: TrackEnergy["othersBySpeaker"] = new Map();
  for (const t of tracks) {
    bySpeaker.set(t.speakerId, { rms: t.rms, hz: HIGH_RES_HZ, threshold: t.threshold });
    const others = tracks.filter((o) => o !== t);
    if (others.length > 0) {
      const len = Math.max(...others.map((o) => o.rms.length));
      const combined = new Float64Array(len);
      for (const o of others) for (let i = 0; i < o.rms.length; i++) if (o.rms[i] > combined[i]) combined[i] = o.rms[i];
      othersBySpeaker.set(t.speakerId, {
        rms: combined,
        hz: HIGH_RES_HZ,
        threshold: Math.min(...others.map((o) => o.threshold)),
      });
    }
  }
  return { bySpeaker, othersBySpeaker };
}

/**
 * The clocks of the project's tracks when one of them does not play its recording straight through
 * from 0; undefined when they all do, and raw time is sequence time.
 *
 * Load-bearing: the edge placement compares per-track RAW data (the audio's level, the `.labels/`
 * tiles) with sequence-clock word times. The two are the same clock only while every track scene is
 * length-preserving (audio at offset 0, cuts as spacers: what import and redact make). A shifted
 * clip (`spread-crosstalk`), a shortening cut or a speed change breaks that, and the cuts would land
 * at wrong instants, so everything raw is then read through these. Per-track WORDS already are
 * (`rawWordsBySpeaker`). See lib/audio/track-clock.ts.
 */
function shiftedClocks(project: ResolvedProject): Map<TrackName, Seg[]> | undefined {
  const shifted: string[] = [];
  project.tracks.forEach((t, idx) => {
    for (const slot of resolveAll(t.scene.timeline?.superTau?.taus ?? [])) {
      if (slot.kind !== "audio") continue;
      if (Math.abs(slot.seg.outStart - slot.seg.srcStart) > 0.01 || slot.seg.speed !== 1) {
        shifted.push(
          `${trackMeta(project, t, idx)?.name ?? `track${idx}`}: clip src [${slot.seg.srcStart.toFixed(2)}, ${slot.seg.srcEnd.toFixed(2)}] plays at ${slot.seg.outStart.toFixed(2)} (speed ${slot.seg.speed})`,
        );
      }
    }
  });
  if (shifted.length === 0) return undefined;
  console.log(
    `\n   [clock] ${shifted.length} shifted track clip(s) (spread / edited scene) — raw-clock energy + labels translated through the scene clocks; e.g. ${shifted[0]}`,
  );
  return sceneClocks(project);
}

/** A track's tiles on the sequence clock (`clock`): its words, each with the silence or noise after
 *  it, and its noise. A tile the scene does not play is left out. */
export function edgeTiles(labels: readonly TileLabel[], clock: Parameters<typeof trackToSeq>[0]): { words: LabelAnchor[]; noise: { s: SeqT; e: SeqT }[] } {
  const onSequence = (tiles: readonly TileLabel[]) =>
    tiles
      .map((l) => ({ s: trackToSeq(clock, l.start), e: trackToSeq(clock, l.end) }))
      .filter((w): w is { s: SeqT; e: SeqT } => w.s != null && w.e != null && w.e > w.s)
      .sort((a, b) => a.s - b.s);
  // The tiling is complete (word | silence | noise), so the run after a word
  // extends exactly to the next word's onset — that span is the word's `tail`
  // (the trailing silence a content-cut end carries; see carryTrailingSilence).
  const timelineEnd = labels.reduce((m, l) => later(m, l.end), asTrack(0));
  const words = onSequence(labels.filter((l) => l.kind === "word")).map((w, i, arr): LabelAnchor => {
    const tail = i + 1 < arr.length ? arr[i + 1].s : (trackToSeq(clock, timelineEnd) ?? w.e);
    return tail > w.e ? { ...w, tail } : w;
  });
  return { words, noise: onSequence(labels.filter((l) => l.kind !== "word" && l.kind !== "silence")) };
}

/**
 * Everything the edge placement reads, for the recordings in `refIds`: their energy and each
 * speaker's own (`fetcher`: an asset's slot in the audio cache), and unless `noLabel` the tiles of
 * every labeled track. Without audio a recording's edges fall back to the transcript's times.
 */
export async function readEdgeSources(
  project: ResolvedProject,
  refIds: ReadonlySet<string>,
  fetcher: AudioFetcher,
  opts: { noLabel?: boolean } = {},
): Promise<{ snap?: EnergyLookup; trackSnap?: TrackEnergy; labelAnchors: LabelAnchors; labelNoise: LabelNoise }> {
  const clocks = shiftedClocks(project);
  let snap: EnergyLookup | undefined;
  let trackSnap: TrackEnergy | undefined;
  if (refIds.size > 0) {
    const taus = [...refIds].map((id) => ({ audioSegment: { mediaRefId: id } }) as Tau);
    snap = thresholdMap(await buildHighResEnergyMap(project, taus, fetcher));
    trackSnap = await fetchTrackSnap(project, fetcher, clocks);
  }
  if (!snap || snap.size === 0) {
    console.log("\n   [snap] no source energy available — boundaries fall back to alignment-only (contiguous) joins");
  }

  const labelAnchors: LabelAnchors = new Map();
  const labelNoise: LabelNoise = new Map();
  if (!opts.noLabel) {
    project.tracks.forEach((t, idx) => {
      const meta = trackMeta(project, t, idx);
      if (!meta) return;
      const labels = readTrackLabels(project, t, meta, labelsDirFor(localProjectId(project.doc)));
      if (!labels) return;
      const { words, noise } = edgeTiles(labels, clocks ? requireClock(clocks, meta.name, "build label anchors") : DIRECT_CLOCK);
      if (words.length) labelAnchors.set(meta.speakerId, words);
      if (noise.length) labelNoise.set(meta.speakerId, noise);
    });
    if (labelAnchors.size)
      console.log(`\n   [label] cut placement from labeling anchors for ${labelAnchors.size} track(s)`);
  }
  return { snap, trackSnap, labelAnchors, labelNoise };
}
