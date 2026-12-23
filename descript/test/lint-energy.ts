/**
 * lint-energy.ts — made-up audio for a lint in a test: an envelope loud over each track's words with a
 * noise floor elsewhere, the same for the same seed, so nothing is decoded.
 */
import { trackMeta, trackSnapThreshold, type TrackEnergy } from "../lib/audio/resolve-energy.js";
import { sceneSegsForTrack, combineOnSequenceClock, HIGH_RES_HZ, type EnergyMap } from "../lib/audio/audio-energy.js";
import type { ResolvedProject } from "../lib/types.js";

/** A fixed envelope per track (the "audio"): loud over the words the track was recorded with. */
export function envelopes(project: ResolvedProject, rng: () => number): Map<string, Float64Array> {
  const out = new Map<string, Float64Array>();
  for (const t of project.tracks) {
    const n = Math.ceil((t.mediaRef.audio?.duration ?? 0) * HIGH_RES_HZ);
    const rms = new Float64Array(n);
    for (let i = 0; i < n; i++) rms[i] = 0.001 + rng() * 0.002;
    for (const w of t.alignment as { startTime: number; endTime: number }[]) {
      const lvl = 0.03 + rng() * 0.25;
      for (let i = Math.floor(w.startTime * HIGH_RES_HZ); i < Math.min(n, Math.ceil(w.endTime * HIGH_RES_HZ)); i++) rms[i] = lvl * (0.7 + rng() * 0.3);
    }
    out.set(t.mediaRef.id, rms);
  }
  return out;
}

/** What fst-serve's ensureEnergy gives for this document state: per-track energy (the track's
 *  words from the document) and the mix laid out through the current scenes. */
export function energy(project: ResolvedProject, env: Map<string, Float64Array>): { tracks: TrackEnergy[]; mix: EnergyMap } {
  const tracks: TrackEnergy[] = [];
  project.tracks.forEach((t, idx) => {
    const meta = trackMeta(project, t, idx);
    const rms = env.get(t.mediaRef.id);
    if (meta && rms) tracks.push({ ...meta, words: meta.words, rms, hz: HIGH_RES_HZ, threshold: trackSnapThreshold(rms) });
  });
  const mix: EnergyMap = new Map();
  for (const seq of project.sequences) {
    let len = 0;
    const laid = seq.tracks.map((t) => {
      const rms = env.get(t.mediaRef.id)!;
      const { segs, end } = sceneSegsForTrack(t, rms.length);
      if (end > len) len = end;
      return { rms, segs };
    });
    mix.set(seq.mediaRef.id, { rms: combineOnSequenceClock(laid, len), hz: HIGH_RES_HZ });
  }
  return { tracks, mix };
}
