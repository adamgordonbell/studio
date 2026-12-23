/**
 * audio-windows.ts — the samples and peaks of a stretch of time, read from decoded audio files.
 *
 * In: tracks as file + taus (lib/fst/source-model.ts) and a window on the sequence's or a composition's
 * clock. Out: samples, peak bins, a WAV. Owns nothing. Must not know the open project, or HTTP.
 */
import { asRef, type RefT } from "../../lib/clock-types.js";
import { trackSegs } from "../../lib/coordinate-clock.js";
import { seqWindowSlices } from "../../lib/resolve-formatted-words.js";
import { concatWithXfade, encodeWav16, PEAKS_CACHE_SR, peaksFromArray, readMixWindow, type PeakBin, type PeakMode } from "../../lib/audio/wav-peaks.js";
import type { TrackSource } from "../../lib/fst/source-model.js";
import type { ViewSegment } from "../../lib/fst/types.js";
import type { TrackTau } from "../../lib/types.js";

/**
 * Read a sequence-time window [s0,s1] from ONE track's source PCM. Each audio tau's
 * slice is placed at its correct offset within the window; spacers and cuts stay
 * silent. Always returns a fixed-length buffer (the window's sample count), so windows
 * from different tracks are equal-length and sequence-aligned — sample/bin i is the
 * same sequence instant in every track. The mix/blend/peak math relies on that, and
 * it's what keeps the fold lane from blanking where a window straddles a spacer edge.
 */
export function readSeqWindow(file: string, taus: TrackTau[], s0: RefT, s1: RefT, sr: number): Float32Array {
  const count = Math.floor(s1 * sr) - Math.floor(s0 * sr);
  if (count <= 0) return new Float32Array(0);
  const out = new Float32Array(count);
  // seqWindowSlices treats NO audio segs as identity — the standalone-ref convention
  // (empty taus). A real track whose taus are all blocked/spacers plays NOTHING; letting
  // it fall through would resurrect its raw audio at source time. Silence, not identity.
  if (taus.length > 0 && trackSegs(taus).length === 0) return out;
  for (const sl of seqWindowSlices(s0, s1, taus)) {
    const chunk = readMixWindow([file], sl.srcStart, sl.srcEnd, sr);
    const off = Math.round(sl.outStart * sr);
    const m = Math.min(chunk.length, count - off);
    for (let i = 0; i < m; i++) out[off + i] += chunk[i];
  }
  return out;
}

/**
 * Mix a sequence-time window [s0,s1] from per-track source PCM. Each track is read
 * sequence-aligned (readSeqWindow), so non-co-timed tracks read the right source slice
 * and silence-pad their spacers. Returns the window's full sample count (silence where
 * no track has audio) so composition timing is preserved.
 */
export function readMixWindowRemapped(trackSources: TrackSource[], s0: RefT, s1: RefT, sr: number): Float32Array {
  if (trackSources.length === 0) return new Float32Array(0);
  const count = Math.floor(s1 * sr) - Math.floor(s0 * sr);
  if (count <= 0) return new Float32Array(0);
  const mix = new Float32Array(count);
  for (const { path: p, taus } of trackSources) {
    const w = readSeqWindow(p, taus, s0, s1, sr);
    const m = Math.min(count, w.length);
    for (let i = 0; i < m; i++) mix[i] += w[i];
  }
  if (trackSources.length > 1) {
    const scale = 1 / Math.sqrt(trackSources.length);
    for (let i = 0; i < count; i++) mix[i] *= scale;
  }
  return mix;
}

/**
 * Assemble a composition-time window [c0,c1] from the cached source PCM (`sourcesFor`: the tracks a clip's ref plays) —
 * kept slices read from source, silence as zeros — the TS port of fst.py's
 * `render_window`. Returns a 16-bit WAV. Threshold-independent (kept/silence
 * times don't depend on the marker threshold).
 */
export function renderCompWindow(sourcesFor: (refId: string | undefined) => TrackSource[], segs: ViewSegment[], c0: number, c1: number): Buffer {
  const sr = PEAKS_CACHE_SR;
  const chunks: Float32Array[] = [];
  for (const s of segs) {
    if (!s.playable) continue;
    const a = Math.max(c0, s.outStart);
    const b = Math.min(c1, s.outEnd);
    if (b <= a) continue;
    if (s.type === "silence") {
      chunks.push(new Float32Array(Math.round((b - a) * sr)));
    } else {
      // ss/se are in this segment's ref coordinate; readMixWindowRemapped converts each
      // of the ref's tracks to source time before reading. Per-segment ref lookup means
      // narration/overdub clips read their OWN audio, not the main sequence's.
      //
      // The `* s.speed` is the outer (comp→ref) hop of the coordinate clock: an output
      // offset `(a - outStart)` becomes a ref offset by scaling at the clip's speed —
      // identical to clip()'s `srcStart + (lo - outStart) * speed`. With derive-segments
      // now on resolveAll, outStart/speed are speed-correct, so a sped (speed≠1) clip
      // reads the right source samples instead of running ~speed× too slow. The inner
      // ref→source hop is readMixWindowRemapped (already on the clock via seqWindowSlices).
      const ss = asRef(s.sourceStart + (a - s.outStart) * s.speed); // the segment's own clock
      const se = asRef(s.sourceStart + (b - s.outStart) * s.speed);
      chunks.push(readMixWindowRemapped(sourcesFor((s as { sourceId?: string }).sourceId), ss, se, sr));
    }
  }
  return encodeWav16(concatWithXfade(chunks, sr), sr);
}

/**
 * Mixed peak envelope for a sequence-time window [s0,s1], remapping each track to
 * its own source time first. Each track returns `n` bins over the SAME sequence-time
 * window, so bin i lines up across tracks — merge by index into a single min/max
 * envelope. This is the peaks analogue of readMixWindowRemapped, and the correct
 * source for the fold lane (which reads sequence/composition-time ranges).
 */
export function peaksFromPcmRemapped(
  trackSources: TrackSource[],
  s0: RefT,
  s1: RefT,
  n: number,
  mode: PeakMode = "peak",
): PeakBin[] {
  if (trackSources.length === 0) return [];
  const perTrack = trackSources.map((ts) =>
    peaksFromArray(readSeqWindow(ts.path, ts.taus, s0, s1, PEAKS_CACHE_SR), n, mode),
  );
  if (perTrack.length === 1) return perTrack[0];
  const out: PeakBin[] = Array.from({ length: n }, () => [0, 0] as PeakBin);
  for (const bins of perTrack) {
    for (let i = 0; i < bins.length && i < n; i++) {
      if (bins[i][0] < out[i][0]) out[i][0] = bins[i][0];
      if (bins[i][1] > out[i][1]) out[i][1] = bins[i][1];
    }
  }
  return out;
}
