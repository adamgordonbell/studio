/**
 * edge-sound.ts — what an edge can ask of the sound and the tiles near it: where it goes quiet, how
 * loud a stretch is, which word tile a time is in, who starts to talk next.
 *
 * In: one recording's sound (edge-inputs.ts) and a time on its clock. Out: a time, a level or a tile.
 * Moves nothing: the stages of start-edge.ts and end-edge.ts decide.
 */

import { meanAmp, meanDb } from "../energy-db.js";
import { NOTCH_EDGE_WIN, NOTCH_LOUD_DB } from "../notch-gate.js";
import type { LabelAnchor, RecordingSound, RefineLoudCuts, TrackE, VoiceSound } from "./edge-inputs.js";

/** dB — sound under this is silence or bleed, over it speech: the loud-speech floor of the notch
 *  gate (the seam lint's LOUD), so a carry and a slide agree on "loud". */
export const LOUD_FLOOR = NOTCH_LOUD_DB;
/** dB — kept-track level at or under this is quiet (the cut-sound lint's QUIET_DB). */
export const EDGE_QUIET_DB = -45;
/** s — an edge move smaller than this is not made by the last stage of either edge. */
export const EDGE_MIN_MOVE = 0.05;
/** s — two words' marks this near each other are one after the other: times are sums, and off by rounding. */
export const SAME_TIME = 1e-6;
/** s — how far inside the clip its first and last word's middle is kept at the least. */
export const TEXT_SLACK = 0.001;
/** s — how much of the kept word is listened to, to tell which track says it. */
export const SEL_INT = 0.12;
/** s — the farthest a walk over the mixed level may move an edge from the word. */
export const MAX_EXPAND = 0.5;

/** One edge as its stages see it: the word it belongs to, and the recording's sound around it. */
export interface Edge<Word> {
  word: Word;
  /** The word's own speaker: their level and tiles, as far as there are any. */
  own?: VoiceSound;
  /** Everyone else in the recording. */
  others: readonly VoiceSound[];
  sound: RecordingSound;
  /** The loud-edge slide; left out, no edge slides. */
  refine?: RefineLoudCuts;
}

export function edgeOf<Word extends { speaker?: string }>(word: Word, sound: RecordingSound, refine?: RefineLoudCuts): Edge<Word> {
  const { speaker } = word;
  const others = [...sound.voices].filter(([id]) => id !== speaker).map(([, v]) => v);
  return { word, own: speaker ? sound.voices.get(speaker) : undefined, others, sound, refine };
}

/** Each stage of an edge gives a new one of these. */
export interface EdgeState {
  /** s — where the edge is, on the recording's clock. */
  at: number;
  /** What the first stage found the word by. Only an edge on a tile or on a track's own level is
   *  carried through the pause after it. */
  by: { kind: "tile"; tile: LabelAnchor } | { kind: "track" } | { kind: "mix" } | { kind: "transcript" };
  /** The loud-edge slide, when it fired. */
  slid?: { from: number; to: number };
}

/** The edge where the transcript has it, before any stage. */
export const unplaced = (at: number): EdgeState => ({ at, by: { kind: "transcript" } });

export interface Stage<Word> {
  name: string;
  place: (s: EdgeState, e: Edge<Word>) => EdgeState;
}

/** The edge after each stage in turn. `BUILD_EDGE_DEBUG=1` prints the stages that moved it. */
export function runStages<Word>(stages: readonly Stage<Word>[], from: number, e: Edge<Word>): EdgeState {
  const moves: string[] = [];
  const done = stages.reduce((s, stage) => {
    const next = stage.place(s, e);
    if (next.at !== s.at) moves.push(`${stage.name} ${next.at.toFixed(2)}`);
    return next;
  }, unplaced(from));
  if (process.env.BUILD_EDGE_DEBUG) console.log(`   [edge-debug] ${[`raw ${from.toFixed(2)}`, ...moves].join(" | ")}`);
  return done;
}

/** Every track's own level; the mix of them when no track has one. */
export const levelsOf = (sound: RecordingSound): TrackE[] => [...sound.voices.values()].flatMap((v) => v.level ?? []);

/**
 * Pick the KEPT speaker's track at a seam. The active speaker is the kept word's
 * own speaker — snap on THAT track and follow it to its end, accepting any other
 * speaker who overlaps underneath (an early-starting co-speaker is a separate
 * "mute the other track" concern, not a track-selection input; choosing the
 * loudest track would wrongly hand the seam to that overlapping voice). The one
 * exception: a seam word is sometimes attributed to the SILENT mic (a phantom /
 * misaligned word on the quiet track) while the other speaker is the one truly
 * voiced — there the tagged track is silent, so we fall back to the voiced
 * track. `tagged` is the kept word's speaker track (may be undefined). See
 * docs/snap-cut-points.md.
 */
export function keptTrack(tagged: TrackE | undefined, all: Iterable<TrackE>, t0: number, t1: number): TrackE | undefined {
  if (tagged && meanAmp(tagged, t0, t1) >= tagged.threshold) return tagged; // tag is voiced — trust it
  // Tag missing or sitting on a silent mic (phantom word): use the voiced track.
  let best = tagged,
    bestE = -Infinity;
  for (const e of all) {
    const m = meanAmp(e, t0, t1);
    if (m > bestE) {
      bestE = m;
      best = e;
    }
  }
  return best;
}

// A real silence trough must stay below threshold this long; shorter dips are
// between-syllable micro-gaps inside continuous speech, not editable pauses.
const SUSTAIN_S = 0.04;

// Cap on the trailing silence an end-snap carries past the word. At a content
// cut the silence after a phrase runs all the way to the (removed) next
// material, so we keep a natural breath, not the whole dead-air gap.
const TRAIL_KEEP = 0.3;

/**
 * Snap a START boundary to silence: walk backward from the word onset `ws`
 * looking for a *sustained* sub-threshold region (≥ SUSTAIN_S), and cut at its
 * edge nearest the word. May cross a word boundary to reach a real trough (the
 * "go earlier" case — a clipped onset whose true silence sits before an unspoken
 * connector). Searches no further back than `lo`. Returns null when no real
 * trough exists in range (continuous speech) so the caller can fall back.
 */
export function quietBefore(e: TrackE, ws: number, lo: number): number | null {
  const need = Math.max(1, Math.round(SUSTAIN_S * e.hz));
  const loi = Math.max(0, Math.ceil(lo * e.hz));
  let i = Math.min(e.rms.length - 1, Math.floor(ws * e.hz));
  let run = 0;
  let silEdge = -1; // sub-threshold sample closest to the word
  while (i >= loi) {
    if (e.rms[i] < e.threshold) {
      if (run === 0) silEdge = i;
      if (++run >= need) return silEdge / e.hz;
    } else run = 0;
    i--;
  }
  return null;
}

/**
 * Snap an END boundary so the clip carries its full trailing silence: skip the
 * word's own tail, confirm a *sustained* trailing pause, then walk across that
 * silence and cut just before the next non-silent sound (the inverse of the
 * start snap — the start cuts at the END of the preceding silence, the end cuts
 * at the END of the trailing silence). Searches no further than `hi`. Returns
 * null when there's no sustained trailing silence (continuous speech) so the
 * caller can fall back.
 */
export function quietAfter(e: TrackE, we: number, hi: number): number | null {
  const need = Math.max(1, Math.round(SUSTAIN_S * e.hz));
  const hii = Math.min(e.rms.length - 1, Math.floor(hi * e.hz));
  let i = Math.max(0, Math.floor(we * e.hz));
  while (i <= hii && e.rms[i] >= e.threshold) i++; // skip the word's own tail
  if (i > hii) return null; // continuous speech to the bound → no trailing pause
  const silStart = i; // word ends / trailing silence begins
  // Confirm the trailing silence is a real pause, then run through it.
  let sil = 0;
  while (i <= hii && e.rms[i] < e.threshold) {
    sil++;
    i++;
  }
  if (sil < need) return null; // only a brief intra-phrase dip, not a real pause
  // `i` is the next sound's onset (or past `hi`). Keep the word plus a natural
  // breath, but cap the carried silence at TRAIL_KEEP — beyond that it's dead
  // air before removed material, not a pause we want to ride along.
  const cap = silStart / e.hz + TRAIL_KEEP;
  return Math.min(i / e.hz, cap, hi);
}

/**
 * Fallback end-snap for a brief breath/glottal notch that fails the sustained-
 * silence gate (e.g. a 20ms dip to −74 dB between two loud phrases): end at the
 * deepest local minimum in (we, hi] when it dips below the silence threshold.
 * Better than ending mid-word on loud speech. Returns null if nothing reaches
 * silence level (genuinely loud-into-loud, no breath to grab).
 */
export function dipAfter(e: TrackE, we: number, hi: number): number | null {
  const a = Math.max(0, Math.floor(we * e.hz));
  const b = Math.min(e.rms.length - 1, Math.floor(hi * e.hz));
  let minV = Infinity;
  let minI = -1;
  for (let i = a; i <= b; i++) {
    if (e.rms[i] < minV) {
      minV = e.rms[i];
      minI = i;
    }
  }
  if (minI < 0 || minV >= e.threshold) return null; // never dipped to silence level
  return minI / e.hz;
}

/** Loudest window (NOTCH_EDGE_WIN long, 10 ms steps) in [t0, t1], dB. */
export function maxWinDb(e: TrackE, t0: number, t1: number): number {
  let m = -Infinity;
  for (let t = t0; t <= t1 - NOTCH_EDGE_WIN + 1e-9; t += 0.01) m = Math.max(m, meanDb(e, t, t + NOTCH_EDGE_WIN));
  return m === -Infinity ? meanDb(e, t0, t1) : m;
}

/** The labeling word whose span is closest to the raw alignment mark `t` (0 if
 *  `t` is inside it). Falls back (undefined) when no word is within `tol` — an
 *  isolated/missing word the tiler couldn't anchor — so the caller can use the
 *  RMS walk instead. */
export function nearestTile(tiles: readonly LabelAnchor[] | undefined, t: number, tol = 0.25): LabelAnchor | undefined {
  if (!tiles || tiles.length === 0) return undefined;
  let best: LabelAnchor | undefined;
  let bd = Infinity;
  for (const w of tiles) {
    const d = t < w.s ? w.s - t : t > w.e ? t - w.e : 0;
    if (d < bd) {
      bd = d;
      best = w;
    }
    if (w.s > t && bd === 0) break; // past the mark and already found a containing word
  }
  if (!best || bd > tol) return undefined;
  return best;
}

/** Effective reach for an edge at `edgeDb`: base reach plus a loudness-coupled
 *  term (louder cut → slide farther). Only meaningful past the loud gate. */
export function effReach(edgeDb: number, o: RefineLoudCuts): number {
  return o.reach + o.reachScale * Math.max(0, edgeDb - o.loudDb);
}

/** Index of the first tile that starts after `t`; the tiles are sorted by `s`. */
export function firstAfter(tiles: readonly { s: number }[], t: number): number {
  let [lo, hi] = [0, tiles.length];
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (tiles[mid].s > t) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** Earliest word onset strictly after `t` across all the voices given, or null if none. */
export function nextSpeechOnset(voices: Iterable<VoiceSound>, t: number): number | null {
  let best: number | null = null;
  for (const { words = [] } of voices) {
    const next = words[firstAfter(words, t)] as LabelAnchor | undefined;
    if (next && (best == null || next.s < best)) best = next.s;
  }
  return best;
}

/** Whether anyone given starts a word inside (t0, t1]. */
export function onsetWithin(voices: Iterable<VoiceSound>, t0: number, t1: number): boolean {
  const next = nextSpeechOnset(voices, t0);
  return next != null && next <= t1;
}

/**
 * Carry a silence edge to the end of its silence, by ENERGY: from `from`, walk
 * forward while EVERY track sits at/under `loudDb` (riding any overlap bleed decay)
 * up to `upTo` (the next labeled speech onset), and stop at the first real SOUND on
 * any track — so a word the sparse label list missed can never be swept into the
 * "silence". Backs off the look-ahead window when it halts at a sound (so the onset
 * isn't clipped); carries the full silence when it reaches the onset cleanly.
 *
 * Two of the end's stages are this one walk (`trail` and `refill`, end-edge.ts).
 */
export function silentUntil(tracks: readonly TrackE[], from: number, upTo: number, loudDb: number): number {
  let t = from;
  while (t < upTo && !tracks.some((e) => meanDb(e, t, t + NOTCH_EDGE_WIN) > loudDb)) t += 0.01;
  return t < upTo ? Math.max(from, t - NOTCH_EDGE_WIN) : upTo;
}
