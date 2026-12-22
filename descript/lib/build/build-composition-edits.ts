/**
 * build-composition-edits.ts — Bridge between build-composition and the store Edit pattern.
 *
 * Converts the output of locateSegments into Edit[] (addComposition) for applyEdits.
 * Replicates the tau construction logic from buildTausAndCards, but produces
 * TauSpec/MarkerSpec/CardBoundarySpec instead of raw Tau/Component objects.
 */

import type { ResolvedProject, LocateResult } from "../types.js";
import { pickVideoScene } from "../script-convert.js";
import type { ScriptSegment } from "../script.js";
import { CONTINUATION } from "./draft-model.js";
import type { Edit, TauSpec, MarkerSpec, CardBoundarySpec } from "../store/types.js";
import { snapStartPost, snapEndPost } from "../snap-boundaries.js";
import { meanAmp, meanDb } from "../energy-db.js";
import { NOTCH_EDGE_WIN, NOTCH_LOUD_DB, clearsNotch } from "../notch-gate.js";
import { intentKey, verifyAssembly, type AssemblyDeviation, type AssemblyIntent } from "./assembly-verify.js";

function isQuote(seg: ScriptSegment): boolean {
  return seg.type === "speech" && !!seg.speaker;
}
function isNarration(seg: ScriptSegment): boolean {
  return seg.type === "speech" && !seg.speaker;
}

/**
 * Per-mediaRef source energy for boundary snapping. Built in the CLI layer
 * (so build/ never imports audio/) and threaded into the edit computation.
 * `rms` is a high-res energy envelope at `hz` samples/sec; `threshold` is the
 * adaptive silence cutoff for that source.
 */
export type EnergyLookup = Map<string, { rms: Float64Array; hz: number; threshold: number }>;

type TrackE = { rms: Float64Array; hz: number; threshold: number };

/**
 * Per-track source energy keyed by speakerId, for word-boundary snapping on the
 * KEPT word's own speaker track (not the combined max-energy envelope, which is
 * masked in overlaps). `othersBySpeaker[sid]` is the max-energy of all OTHER
 * speakers — used to stop an end-cut carrying into the other speaker. Built in
 * the CLI. See docs/snap-cut-points.md. */
export type TrackEnergy = {
  bySpeaker: Map<string, TrackE>;
  othersBySpeaker: Map<string, TrackE>;
};

/** Per-spec snap metadata, kept for the merge and snap passes. `contigNext` marks
 *  a boundary that plays straight through (pinned/bridged) — no cut to snap. */
type SnapMeta = {
  startSpeaker?: string;
  startWordOnset: number;
  /** End of the previous same-speaker source word — snap must not expand the
   * start past it (it would play that word's tail / the whole word). */
  prevWordEnd: number | null;
  endSpeaker?: string;
  /** Start of the clip's last kept word (alignment): where the search for its trailing pause begins. */
  endWordStart?: number;
  endWordOffset: number;
  nextWordStart: number | null;
  contigNext?: boolean;
};

// Per-track edge placement (walk to the kept word's own silence trough, seeded
// on the refined content) now lives in the shared snap brain
// (lib/snap-boundaries.ts: refinedSnapStart / refinedSnapEnd) so the build and
// the read-side (the cut lints) cut at the SAME post and can't
// disagree. The build-only passes below (the per-track trailing-silence carry
// and the loud-edge slide) run on top of that shared placement.

// Interior window (s) used to judge which track is the active speaker at a seam.
const SEL_INT = 0.12;
// Max distance (s) a fallback energy walk may move an edge from the word.
const MAX_EXPAND = 0.5;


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
function keptTrack(tagged: TrackE | undefined, all: Iterable<TrackE>, t0: number, t1: number): TrackE | undefined {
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
/** Most trailing silence a content-cut end may carry from the labeling `tail` (s). */
const TRAIL_CARRY_MAX = 2.0;

/**
 * Snap a START boundary to silence: walk backward from the word onset `ws`
 * looking for a *sustained* sub-threshold region (≥ SUSTAIN_S), and cut at its
 * edge nearest the word. May cross a word boundary to reach a real trough (the
 * "go earlier" case — a clipped onset whose true silence sits before an unspoken
 * connector). Searches no further back than `lo`. Returns null when no real
 * trough exists in range (continuous speech) so the caller can fall back.
 */
function snapStartTime(e: TrackE, ws: number, lo: number): number | null {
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
function snapEndTime(e: TrackE, we: number, hi: number): number | null {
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
function localMinEnd(e: TrackE, we: number, hi: number): number | null {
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

/** True if the source energy across [t0,t1] never rises above the threshold. */
function allSilent(e: TrackE, t0: number, t1: number): boolean {
  const a = Math.max(0, Math.floor(t0 * e.hz));
  const b = Math.min(e.rms.length - 1, Math.ceil(t1 * e.hz));
  for (let i = a; i <= b; i++) if (e.rms[i] >= e.threshold) return false;
  return true;
}

/**
 * Bridge short source-adjacent gaps between consecutive taus. Two cases warrant
 * playing through instead of cutting: a short stretch of continuous speech (≤
 * BRIDGE_SPEECH) or a pure silence gap (≤ BRIDGE_SILENCE). When two consecutive
 * taus play the same source forward, collapse them into one continuous tau.
 * Pinned boundaries (draft headings) and ellipsis-continuation markers are made
 * contiguous but kept as separate taus. Mutates specs, markers, cardBoundaries.
 */
function mergeTaus(
  specs: TauSpec[],
  markers: MarkerSpec[],
  cardBoundaries: CardBoundarySpec[],
  snap: EnergyLookup,
  snapMeta: Map<TauSpec, SnapMeta>,
  deviations?: AssemblyDeviation[],
  provenance?: SpecProvenance,
): void {
  const BRIDGE_SPEECH = 0.5;
  const BRIDGE_SILENCE = 1.5;
  const pinned = new Set<number>();
  for (const m of markers) pinned.add(m.tauIndex);
  for (const c of cardBoundaries) pinned.add(c.tauIndex);
  const removed: boolean[] = new Array(specs.length).fill(false);

  let i = 0;
  while (i < specs.length) {
    const a = specs[i];
    let j = i + 1;
    while (j < specs.length && removed[j]) j++;
    if (j >= specs.length) break;
    const b = specs[j];
    if (!a.mediaRefId || a.mediaRefId !== b.mediaRefId || a.offset == null || a.duration == null || b.offset == null) {
      i = j;
      continue;
    }
    const aEnd = a.offset + a.duration;
    const gap = b.offset - aEnd;
    const e = snap.get(a.mediaRefId);
    if (!e) {
      i = j;
      continue;
    }
    // Decide on the WORD gap, not the raw-span gap. A run's raw end extends to
    // just shy of the next source word, so when the next tau starts at that
    // word the raw gap is ~0 no matter how long the pause between them — a
    // 50 s silence between two consecutive draft lines used to bridge (and
    // play) here, leaving the trim pass to find it. Fall back to the raw gap
    // when either side lacks word metadata.
    const ma = snapMeta.get(a),
      mb = snapMeta.get(b);
    const wordGap = ma && mb ? mb.startWordOnset - ma.endWordOffset : gap;
    const silentSpan: [number, number] = ma && mb ? [ma.endWordOffset, mb.startWordOnset] : [aEnd, b.offset];
    const join =
      b.offset > a.offset &&
      (wordGap <= BRIDGE_SPEECH || (wordGap <= BRIDGE_SILENCE && allSilent(e, silentSpan[0], silentSpan[1])));
    if (!join) {
      i = j;
      continue;
    }
    // The seam gap [aEnd, b.offset) will now PLAY — record it so the assembly
    // verify can label any word inside as an intentional bridge.
    if (gap > 0.001 && deviations) {
      deviations.push({ mediaRefId: a.mediaRefId, t0: aEnd, t1: b.offset, kind: "bridge" });
    }
    const bEnd = b.offset + (b.duration ?? 0);
    const mergeable = !pinned.has(j) && !b.prependText;
    if (mergeable) {
      a.duration = Math.max(aEnd, bEnd) - a.offset;
      a.continuesAsParagraph = b.continuesAsParagraph;
      if (ma && mb) {
        ma.endSpeaker = mb.endSpeaker;
        ma.endWordStart = mb.endWordStart;
        ma.endWordOffset = mb.endWordOffset;
        ma.nextWordStart = mb.nextWordStart;
        ma.contigNext = mb.contigNext;
      }
      removed[j] = true;
      if (provenance) {
        // The merged spec now plays both draft lines: it belongs to both.
        const pa = provenance.get(a) ?? [];
        for (const seg of provenance.get(b) ?? []) if (!pa.includes(seg)) pa.push(seg);
        provenance.set(a, pa);
        provenance.delete(b);
      }
    } else {
      a.duration = b.offset - a.offset;
      if (ma) ma.contigNext = true;
      i = j;
    }
  }

  if (removed.some(Boolean)) {
    const idxMap = new Map<number, number>();
    const compacted: TauSpec[] = [];
    for (let k = 0; k < specs.length; k++) {
      if (removed[k]) continue;
      idxMap.set(k, compacted.length);
      compacted.push(specs[k]);
    }
    const remap = (idx: number) => (idx >= specs.length ? compacted.length : (idxMap.get(idx) ?? compacted.length));
    for (const m of markers) m.tauIndex = remap(m.tauIndex);
    for (const c of cardBoundaries) c.tauIndex = remap(c.tauIndex);
    specs.length = 0;
    specs.push(...compacted);
  }
}

/** Corrected word anchors per speaker, read from the labeling file (the producer
 *  already floor-walked them — the same cut points snapStartPost/snapEndPost
 *  re-derive). `{s,e}` spans in source time, sorted by `s`. `tail` is the end of
 *  the silence/noise run following the word (= the next own-track word's onset,
 *  or the end of the labeled timeline) — the span a content-cut end may carry. */
export type LabelAnchor = {
  s: number;
  e: number;
  tail?: number;
};
export type LabelAnchors = Map<string, LabelAnchor[]>;
/** The labeling's NOISE tiles per speaker (breaths, clicks, room sound: what is neither a word
 *  nor silence), sequence time, sorted by `s`. Edge placement reads them as sound: an end stops
 *  before the other speaker's noise, a start is not slid back into the kept speaker's. */
export type LabelNoise = Map<string, { s: number; e: number }[]>;

// ── Clean edges (stage F) ───────────────────────────────────────────────────────────
// The labeling anchor of a word is its TILE, and a tile can hold more than the word: the
// tiler's word edges follow the alignment, which here and there stretches a word over the
// pause after it ("…bed at 8:00" ran 0.85 s past the sound, up to the next word) or over the
// noise before it ("And" started on 0.3 s of breath). Stages A–E trust the tile edge, so the
// cut rode the pause into the other speaker's noise, or started on the breath. Stage F reads
// the kept speaker's own level inside that stretch and moves the edge back to the word.
/** dB — kept-track level at or under this is quiet (the cut-sound lint's QUIET_DB). */
const EDGE_QUIET_DB = -45;
/** s — the kept track must stay quiet this long after the word before an end may stop early:
 *  a real pause, not a stop consonant inside the word. */
const EDGE_PAUSE_S = 0.15;
/** s — an end that stops early keeps at least this much of the pause after the word. */
const EDGE_MIN_TAIL = 0.1;
/** s — an edge move smaller than this is not made. */
const EDGE_MIN_MOVE = 0.05;
/** dB — a start moves in only past sound this much quieter than the word it starts. */
const START_NOISE_GAP_DB = 10;
/** s — a start moved in to a word keeps this much before the alignment's onset. */
const START_PREROLL = 0.05;
/** s — how far before that pre-roll a quieter landing spot is looked for. */
const START_DIP_REACH = 0.15;
/** s — a kept-speaker noise tile ending this close before the start counts as noise at the start. */
const START_NOISE_TOUCH = 0.05;

/** Loudest window (NOTCH_EDGE_WIN long, 10 ms steps) in [t0, t1], dB. */
function maxWinDb(e: TrackE, t0: number, t1: number): number {
  let m = -Infinity;
  for (let t = t0; t <= t1 - NOTCH_EDGE_WIN + 1e-9; t += 0.01) m = Math.max(m, meanDb(e, t, t + NOTCH_EDGE_WIN));
  return m === -Infinity ? meanDb(e, t0, t1) : m;
}

/**
 * Stage F of an END: stop before the next sound when the kept word's tile ran on past it.
 * From the kept word's start, find where the kept track goes quiet for EDGE_PAUSE_S (the word
 * is over); then the first sound on ANY OTHER track before the edge — its level over
 * NOTCH_LOUD_DB, or (labels) the start of one of its word tiles or audible noise tiles. The
 * edge moves to just before that sound when the kept track stays quiet all the way to it.
 * Nothing changes when the stretch is clean (no other sound before the edge), when the kept
 * track sounds again first (the word may go on), or without per-track energy.
 */
function stopBeforeNextSound(
  end: number,
  m: SnapMeta,
  la: LabelAnchor | undefined,
  trackSnap: TrackEnergy | undefined,
  labelAnchors: LabelAnchors | undefined,
  labelNoise: LabelNoise | undefined,
): number {
  if (!m.endSpeaker || !trackSnap) return end;
  const te = trackSnap.bySpeaker.get(m.endSpeaker);
  if (!te) return end;
  const from = Math.max(la?.s ?? -Infinity, m.endWordStart ?? -Infinity);
  if (!Number.isFinite(from) || from >= end) return end;
  // q: the kept word is over (the kept track quiet for EDGE_PAUSE_S from here)
  let q: number | null = null;
  for (let t = from; t + EDGE_PAUSE_S <= end + 1e-9; t += 0.01) {
    if (maxWinDb(te, t, t + EDGE_PAUSE_S) <= EDGE_QUIET_DB) {
      q = t;
      break;
    }
  }
  if (q == null) return end;
  // o: the first sound on another track in (q, end)
  let o = Infinity;
  for (const [sid, e] of trackSnap.bySpeaker) {
    if (sid === m.endSpeaker) continue;
    for (let t = q; t < Math.min(o, end); t += 0.01) {
      if (meanDb(e, t, t + NOTCH_EDGE_WIN) > NOTCH_LOUD_DB) {
        o = t;
        break;
      }
    }
  }
  const tileOnset = (spans: Iterable<[string, { s: number; e: number }[]]>, audible: (sid: string, w: { s: number; e: number }) => boolean) => {
    for (const [sid, ws] of spans) {
      if (sid === m.endSpeaker) continue;
      for (const w of ws) {
        if (w.s >= o || w.s >= end) break;
        if (w.s > q && audible(sid, w)) o = w.s;
      }
    }
  };
  if (labelAnchors) tileOnset(labelAnchors, () => true); // another speaker's word: always sound
  if (labelNoise) {
    tileOnset(labelNoise, (sid, w) => {
      const e = trackSnap.bySpeaker.get(sid);
      return !!e && maxWinDb(e, w.s, w.e) > EDGE_QUIET_DB; // a noise tile you can hear
    });
  }
  if (!(o < end) || o - q < EDGE_PAUSE_S) return end;
  if (maxWinDb(te, q, o) > EDGE_QUIET_DB) return end; // the kept speaker sounds again before it
  const to = Math.max(q + EDGE_MIN_TAIL, o - NOTCH_EDGE_WIN);
  return to < end - EDGE_MIN_MOVE ? to : end;
}

/**
 * Stage F of a START: start at the word, not on the noise before it. When the edge sits well
 * before the kept word's alignment onset, everything between is at least START_NOISE_GAP_DB
 * quieter than the word itself (a breath, a click, room noise: not the word's own soft onset),
 * and a quiet dip (≤ NOTCH_LOUD_DB) sits within START_DIP_REACH before the onset's pre-roll,
 * the start moves in to that dip — a clean cut right before the word. No dip, no move: a cut
 * that would still land in sound is no better than the one it replaces.
 * With labels the stretch must hold one of the kept speaker's noise tiles (the labeling says
 * there IS noise there) and no other word tile of theirs (the alignment's onset could have
 * drifted onto the word before). Without labels the level alone decides. Without per-track
 * energy, nothing changes.
 */
function startAtTheWord(
  offset: number,
  m: SnapMeta,
  la: LabelAnchor | undefined,
  trackSnap: TrackEnergy | undefined,
  labelAnchors: LabelAnchors | undefined,
  labelNoise: LabelNoise | undefined,
): number {
  if (!m.startSpeaker || !trackSnap) return offset;
  const te = trackSnap.bySpeaker.get(m.startSpeaker);
  if (!te) return offset;
  const onset = m.startWordOnset;
  const hi = onset - START_PREROLL;
  if (hi < offset + EDGE_MIN_MOVE) return offset;
  const wordDb = maxWinDb(te, onset, onset + 0.15);
  if (wordDb <= NOTCH_LOUD_DB) return offset; // a quiet word: its onset can't be told from noise
  if (maxWinDb(te, offset, hi) > wordDb - START_NOISE_GAP_DB) return offset; // something word-loud before the onset
  if (labelAnchors?.size) {
    for (const w of labelAnchors.get(m.startSpeaker) ?? []) {
      if (w.s >= hi) break;
      if (w !== la && w.e > offset + 1e-6) return offset; // another word of the kept speaker in the stretch
    }
    const noise = labelNoise?.get(m.startSpeaker) ?? [];
    // noise in the stretch, or ending right at the start (the tile edge the start sits on)
    if (!noise.some((n) => n.e > offset - START_NOISE_TOUCH && n.s < hi)) return offset;
  }
  for (let t = hi; t >= Math.max(offset, hi - START_DIP_REACH) - 1e-9; t -= 0.01) {
    if (meanDb(te, t, t + NOTCH_EDGE_WIN) <= NOTCH_LOUD_DB) return t > offset + EDGE_MIN_MOVE ? t : offset;
  }
  return offset;
}

/** The labeling word whose span is closest to the raw alignment mark `t` (0 if
 *  `t` is inside it). Falls back (undefined) when no word is within `tol` — an
 *  isolated/missing word the tiler couldn't anchor — so the caller can use the
 *  RMS walk instead. */
function nearestAnchor(anchors: LabelAnchor[] | undefined, t: number, tol = 0.25): LabelAnchor | undefined {
  if (!anchors || anchors.length === 0) return undefined;
  let best: LabelAnchor | undefined;
  let bd = Infinity;
  for (const w of anchors) {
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

/** Silence carry for a content-cut end sitting at `end` (the kept word's anchor
 *  end): ride the word's trailing silence/noise (`tail`, per-track) so the pause
 *  travels INSIDE the clip and `edit silence` can later normalize every cut gap
 *  to its standard pads — build carries the silence, trim-silence decides its
 *  length. Bounded by the next voiced onset on ANY OTHER track strictly after
 *  the edge (the per-track tail is deaf to the other speaker; carrying past
 *  their onset would splice their speech into this seam). An other-track word
 *  already open across `end` (overlap/backchannel) does NOT block the carry —
 *  only a NEW onset after the edge does. Restores the `234e326`-era behavior
 *  (capped at TRAIL_KEEP by `bd46c43`, then lost to tight label anchors in
 *  `b817d3e`) on top of the labeling. */
function carryTrailingSilence(
  end: number,
  anchor: LabelAnchor,
  speaker: string | undefined,
  labelAnchors: LabelAnchors | undefined,
): number {
  // Never more than TRAIL_CARRY_MAX: on a walk-and-talk the next own-track word can be
  // 20–40 s away (one video's intro carried 21 s of traffic into a clip), and
  // `edit silence` only needs a pause to normalize, not the whole gap.
  let carryTo = Math.min(anchor.tail ?? end, end + TRAIL_CARRY_MAX);
  if (carryTo <= end) return end;
  if (labelAnchors) {
    for (const [spk, words] of labelAnchors) {
      if (spk === speaker) continue; // own track bounds via `tail` already
      for (const w of words) {
        if (w.s > carryTo) break; // sorted by s — nothing sooner ahead
        if (w.s > end) {
          carryTo = w.s;
          break;
        }
      }
    }
  }
  return Math.max(end, carryTo);
}

/** Slide options for the loud-edge cut round-up — the tunable superset of the
 *  shared `NotchParams` (see lib/notch-gate.ts).
 *  `loudDb` = activation, only slide a cut whose edge is louder than this (dB);
 *  `gainDb` = target depth, the landing dip must be this much quieter than the
 *  edge — these two ARE the notch gate, defaulted from and shared with the seam
 *  lint that detects the same gate. `reach` = base search distance (s, defaults
 *  to NOTCH_REACH); `reachScale` couples reach to loudness — a louder edge earns
 *  proportionally more reach (`reach += reachScale·(edgeDb − loudDb)`), so a
 *  barely-loud cut barely moves and a very loud one searches farther. `reachScale:
 *  0` = fixed reach. reach/reachScale are the build's OWN search, not shared. */
/** The loud-cut slide's knobs. The slide never takes in a word: an end stops at the next
 *  word's onset, a start at the previous word's end, so a build cannot add text its draft
 *  does not have. A cut with no quiet inside those bounds stays put and the lint reports it. */
export type RefineLoudCuts = {
  reach: number;
  loudDb: number;
  gainDb: number;
  reachScale: number;
};

/** Effective reach for an edge at `edgeDb`: base reach plus a loudness-coupled
 *  term (louder cut → slide farther). Only meaningful past the loud gate. */
function effReach(edgeDb: number, o: RefineLoudCuts): number {
  return o.reach + o.reachScale * Math.max(0, edgeDb - o.loudDb);
}

/** Slide an END cut forward to the nearest breath dip: if the kept-track edge is
 *  loud (> `loudDb`), scan forward within reach for the deepest dip that is
 *  ≥ `gainDb` quieter than the edge AND itself quiet (≤ `loudDb`), and return its
 *  time. This is the seam lint's own breath-search turned into the action, so a
 *  fixed cut clears the flag by construction. Returns null when the edge is
 *  already quiet or no usable dip sits within reach. */
function slideEndToNotch(e: TrackE, end: number, o: RefineLoudCuts): number | null {
  const edgeDb = meanDb(e, end - NOTCH_EDGE_WIN, end);
  if (edgeDb <= o.loudDb) return null; // edge already quiet → not a loud cut
  const hi = end + effReach(edgeDb, o);
  // NEAREST landing that clears the flag, not the deepest dip (which overshoots
  // past intervening words). Measure the candidate over the SAME trailing window
  // the seam/energy lint uses to level a cut edge — so where this lands quiet,
  // the lint's own edge measurement there is quiet too, and the flag clears.
  for (let t = end + 0.01; t <= hi; t += 0.01) {
    const d = meanDb(e, t - NOTCH_EDGE_WIN, t);
    if (clearsNotch(edgeDb, d, o)) return t;
  }
  return null;
}

/** Slide a START cut backward, symmetric to slideEndToNotch — measured over the
 *  LEADING window (matching the lint's bStart), the first quiet-enough point. */
function slideStartToNotch(e: TrackE, start: number, o: RefineLoudCuts): number | null {
  const edgeDb = meanDb(e, start, start + NOTCH_EDGE_WIN);
  if (edgeDb <= o.loudDb) return null;
  const lo = start - effReach(edgeDb, o);
  for (let t = start - 0.01; t >= lo; t -= 0.01) {
    const d = meanDb(e, t, t + NOTCH_EDGE_WIN);
    if (clearsNotch(edgeDb, d, o)) return t;
  }
  return null;
}

/** Earliest word onset strictly after `t` across ALL tracks (own removed phrase or
 *  the other speaker, whichever comes first), or null if none. Used to include the
 *  trailing silence after a slid edge up to the next speech — the pause, not the
 *  voice — so `edit silence` normalizes every clip's tail to the same cadence. */
function nextSpeechOnset(labelAnchors: LabelAnchors | undefined, t: number): number | null {
  if (!labelAnchors) return null;
  let best: number | null = null;
  for (const [, words] of labelAnchors) {
    for (const w of words) {
      if (w.s > t) {
        if (best == null || w.s < best) best = w.s;
        break; // words sorted by s — first past t is this track's earliest
      }
    }
  }
  return best;
}

// dB floor for the trailing-silence carry: below this, energy is silence/bleed we
// ride through; above it is real speech we stop at. The same loud-speech floor the
// notch gate uses (the seam lint's LOUD), so a carry and a slide agree on "loud".
const LOUD_FLOOR = NOTCH_LOUD_DB;

/**
 * Carry a silence edge to the end of its silence, by ENERGY: from `from`, walk
 * forward while EVERY track sits at/under `loudDb` (riding any overlap bleed decay)
 * up to `upTo` (the next labeled speech onset), and stop at the first real SOUND on
 * any track — so a word the sparse label list missed can never be swept into the
 * "silence". Backs off the look-ahead window when it halts at a sound (so the onset
 * isn't clipped); carries the full silence when it reaches the onset cleanly.
 *
 * The end-edge's single trailing-carry algorithm, run at TWO positions (stages C
 * and D): before the slide to condition its input, and after the slide to fill the
 * new tail. The two calls can't collapse into one (deleting the pre-slide position
 * makes the slide misfire), but they share this one walk.
 */
function trailingSilenceToNextSpeech(tracks: TrackE[], from: number, upTo: number, loudDb: number): number {
  let t = from;
  while (t < upTo && !tracks.some((e) => meanDb(e, t, t + NOTCH_EDGE_WIN) > loudDb)) t += 0.01;
  return t < upTo ? Math.max(from, t - NOTCH_EDGE_WIN) : upTo;
}

/** True if any OTHER speaker has a word onset strictly inside (t0, t1] — a
 *  backchannel that a round-up would splice in. Round-ups skip when so. */
function otherOnsetWithin(
  labelAnchors: LabelAnchors | undefined,
  speaker: string | undefined,
  t0: number,
  t1: number,
): boolean {
  if (!labelAnchors) return false;
  for (const [spk, words] of labelAnchors) {
    if (spk === speaker) continue;
    for (const w of words) {
      if (w.s > t1) break;
      if (w.s > t0) return true;
    }
  }
  return false;
}

/**
 * Place the START edge of a cut. Stages (mirroring the end's A/D/E — the start skips
 * the B/C carries): A. PLACE the kept word's labeling anchor (else the per-track RMS
 * walk, else the combined-signal walk), then D. GUARD (the word-boundary invariant),
 * then E. SLIDE (refine-loud-cuts) back to the nearest breath if the edge is loud. No
 * trailing-silence carry here — the PREVIOUS clip's stage-C carry already walked the
 * leading silence up to this onset, so carrying again would double-count.
 * Returns the placed offset and, when the slide fired, where it slid FROM (so the
 * assembly verify can attribute the re-added span).
 */
function placeStartEdge(
  spec: TauSpec,
  m: SnapMeta,
  snapE: TrackE | undefined,
  trackSnap: TrackEnergy | undefined,
  labelAnchors: LabelAnchors | undefined,
  refine: RefineLoudCuts | undefined,
  labelNoise?: LabelNoise,
): { offset: number; refineStartTo: number | null } {
  let offset = spec.offset ?? 0;
  let refineStartTo: number | null = null;
  // A. PLACE — prefer the labeling anchor (the producer's floor-walked start); fall
  // back to the per-track RMS walk, then the combined-signal walk.
  const la = m.startSpeaker ? nearestAnchor(labelAnchors?.get(m.startSpeaker), m.startWordOnset) : undefined;
  if (la != null) offset = la.s;
  else {
    const tagged = m.startSpeaker ? trackSnap?.bySpeaker.get(m.startSpeaker) : undefined;
    const startTrk = trackSnap
      ? keptTrack(tagged, trackSnap.bySpeaker.values(), m.startWordOnset, m.startWordOnset + SEL_INT)
      : undefined;
    if (startTrk) offset = snapStartPost(startTrk, m.startWordOnset);
    else if (snapE) {
      const lo = Math.max(0, m.startWordOnset - MAX_EXPAND);
      const s = snapStartTime(snapE, m.startWordOnset, lo);
      if (s != null) offset = s;
    }
  }
  // D. GUARD — word-boundary invariant (the raw spec already respects it): never
  // expand the start past the previous same-speaker word's end — an anchor mispick
  // (label word abutting the kept word's onset) or an RMS overshoot would play that
  // word ("games" edge-echo class).
  if (m.prevWordEnd != null && m.prevWordEnd <= m.startWordOnset && offset < m.prevWordEnd) offset = m.prevWordEnd;
  // D2. RETREAT — see placeEndEdge's D2: the same step, mirrored. A start left loud by
  // the guard steps FORWARD to the nearest quiet point before the kept word's own onset.
  if (m.startSpeaker) {
    const te = trackSnap?.bySpeaker.get(m.startSpeaker);
    // not into the kept word: its tile's start when the tile starts from here on, else its alignment onset
    const hi = la != null && la.s >= offset - 1e-6 ? Math.min(la.s, m.startWordOnset) : m.startWordOnset;
    if (te && meanDb(te, offset, offset + NOTCH_EDGE_WIN) > LOUD_FLOOR) {
      for (let t = offset + 0.01; t <= hi + 1e-6; t += 0.01) {
        if (meanDb(te, t, t + NOTCH_EDGE_WIN) <= LOUD_FLOOR) {
          offset = t;
          break;
        }
      }
    }
  }
  // E. SLIDE — if the kept-track edge is loud, slide the start back to the nearest
  // breath dip within reach. Same-speaker words swept in are re-added on purpose;
  // skipped if the other speaker onsets in the re-added span.
  if (refine && m.startSpeaker) {
    const te = trackSnap?.bySpeaker.get(m.startSpeaker);
    if (te) {
      const slid = slideStartToNotch(te, offset, refine);
      const takesWord = slid != null && m.prevWordEnd != null && slid < m.prevWordEnd - 1e-6;
      if (slid != null && slid < offset && !takesWord && !otherOnsetWithin(labelAnchors, m.startSpeaker, slid, offset)) {
        refineStartTo = offset;
        offset = slid;
      }
    }
  }
  // F. AT THE WORD — a start left on noise ahead of the word moves in to the word (an E slide
  // into that noise included).
  const atWord = startAtTheWord(offset, m, la, trackSnap, labelAnchors, labelNoise);
  if (atWord > offset) {
    offset = atWord;
    refineStartTo = null;
  }
  return { offset, refineStartTo };
}

/**
 * Place the END edge of a cut — a pipeline of ordered stages, each transforming the
 * edge. Every clip's tail must land in silence AND include the pause up to the next
 * speech, so the downstream `edit silence` pass can trim them all to one cadence. The
 * stages (a word onset never plays through any — each stops at, or is bounded by, the
 * next voice):
 *
 * (listed in execution order):
 *   A. PLACE — the labeling anchor's word edge (or an RMS/combined fallback).
 *   B. GAP   — carryTrailingSilence: extend to the next word onset on the label
 *              timeline (a coarse, transcript-based pause between words).
 *   C. TRAIL — trailingSilenceToNextSpeech: from that edge, walk the ENERGY forward
 *              through the quiet (riding any overlap bleed) and stop at the next real
 *              sound on either track. Refines B against the audio, and conditions the
 *              edge so the slide leaves an already-quiet edge alone.
 *   D. GUARD — clamp so the edge never reaches the next source word's onset (either
 *              speaker); bounds the pre-slide edge.
 *   D2. RETREAT — a guarded edge that is still loud steps back to the nearest quiet
 *              point in the gap between the kept word and the next (alignment times).
 *   E. SLIDE — refine-loud-cuts: fires ONLY when A–D left the edge still LOUD (a seam
 *              / mid-word cut). Slides to the nearest breath (deliberately past the
 *              GUARD), then runs C's SAME walk again from the slid edge to fill the
 *              new tail.
 *
 * C and E's post-carry are ONE operation (trailingSilenceToNextSpeech) at two
 * positions — before the slide to condition its input, after it to fill the new tail.
 * They can't collapse to a single call (deleting the pre-slide position makes the
 * slide misfire — 12 echoes on a real-interview test build), but they share one walk: "carry a
 * silence edge to the end of its silence."
 *
 * Returns the placed end, and (when the slide fired) where it slid from / to, for the
 * assembly verify to attribute the re-added span.
 */
function placeEndEdge(
  spec: TauSpec,
  m: SnapMeta,
  snapE: TrackE | undefined,
  trackSnap: TrackEnergy | undefined,
  labelAnchors: LabelAnchors | undefined,
  refine: RefineLoudCuts | undefined,
  labelNoise?: LabelNoise,
): { end: number; refineEndFrom: number | null; slideEndTo: number | null } {
  let end = (spec.offset ?? 0) + (spec.duration ?? 0);
  let refineEndFrom: number | null = null;
  let slideEndTo: number | null = null;
  const trace: string[] = process.env.BUILD_EDGE_DEBUG ? [`raw ${end.toFixed(2)}`] : [];
  // A. PLACE + B. GAP
  let placed = false;
  const la = m.endSpeaker ? nearestAnchor(labelAnchors?.get(m.endSpeaker), m.endWordOffset) : undefined;
  if (la != null) {
    // The word's own edge, then the silence carry — the trailing pause rides inside
    // the clip for `edit silence` to normalize later. The raw spec already carried
    // this pause via alignment timings (nextWordStart); the anchor must not shrink it back
    // to the bare word. `nextWordStart` stays as a bound for any next word the tiler
    // couldn't anchor (absent from labels).
    end = carryTrailingSilence(la.e, la, m.endSpeaker, labelAnchors);
    if (m.nextWordStart != null && m.nextWordStart > la.e) end = Math.min(end, m.nextWordStart);
    placed = true;
    if (trace.length) trace.push(`A/B label e=${la.e.toFixed(2)} tail=${la.tail?.toFixed(2)} → ${end.toFixed(2)}`);
  } else {
    const tagged = m.endSpeaker ? trackSnap?.bySpeaker.get(m.endSpeaker) : undefined;
    const endTrk = trackSnap
      ? keptTrack(tagged, trackSnap.bySpeaker.values(), m.endWordOffset - SEL_INT, m.endWordOffset)
      : undefined;
    if (endTrk) {
      end = snapEndPost(endTrk, m.endWordOffset);
      placed = true;
      if (trace.length) trace.push(`A snapEndPost → ${end.toFixed(2)}`);
    } else if (snapE) {
      const hi = m.endWordOffset + MAX_EXPAND;
      const s = snapEndTime(snapE, m.endWordOffset, hi) ?? localMinEnd(snapE, m.endWordOffset, hi);
      if (s != null) end = s;
    }
  }
  if (placed) {
    // C. TRAIL — carry the trailing silence to the next real sound, by energy, before
    // the slide (the same walk as D). Per-track so it rides the other speaker's
    // decaying bleed and stops at their real speech; combined signal as a lone track
    // when no per-track energy resolved.
    const tracks = trackSnap ? [...trackSnap.bySpeaker.values()] : snapE ? [snapE] : [];
    const nextSp = nextSpeechOnset(labelAnchors, end);
    if (tracks.length && nextSp != null && nextSp > end) {
      // Same cap as carryTrailingSilence: on a speech-only (Adobe background 0)
      // source the walk never meets a loud frame, so uncapped it rode 21 s of
      // digital silence to the next word (seen on a real video project, 2026-09-25).
      // Cap is measured from the kept word's offset, not from the already-carried
      // end, so A/B's carry and this walk share one budget instead of stacking.
      end = trailingSilenceToNextSpeech(tracks, end, Math.min(nextSp, m.endWordOffset + TRAIL_CARRY_MAX), LOUD_FLOOR);
      if (trace.length) trace.push(`C nextSp=${nextSp.toFixed(2)} → ${end.toFixed(2)}`);
    }
  }
  // D. GUARD — the carry may ride the OTHER speaker's decay, but must never reach the
  // NEXT source word's onset (nextWordStart = the next aligned word on EITHER speaker) —
  // riding past it plays that word ("yeah" edge-echo class). Guard
  // nextWordStart >= endWordOffset against alignment slop shrinking the edge below the kept word.
  if (m.nextWordStart != null && m.nextWordStart >= m.endWordOffset && end > m.nextWordStart) end = m.nextWordStart;
  if (trace.length) trace.push(`D nextWordStart=${m.nextWordStart?.toFixed(2)} → ${end.toFixed(2)}`);
  // D2. RETREAT — the guard's bound is the ALIGNMENT's next-word onset, and where words run
  // together the alignment and the sound disagree by tens of milliseconds: an edge held at
  // that bound can sit on the first frames of the next word. When the edge is loud on the
  // kept speaker's track, step back to the nearest quiet point in the alignment's own gap
  // between the two words: never before the kept word's end, so no word is lost. (On one
  // real two-speaker episode 35 of 372 clip ends were clamped this way; the lint's "cut
  // through a sound" row offered this same move for most of them.) An edge that finds no
  // quiet point in the gap is left for the slide below, as before.
  if (m.endSpeaker) {
    const te = trackSnap?.bySpeaker.get(m.endSpeaker);
    // not into the kept word: its tile's end when the tile ends by here, else its alignment end
    const lo = la != null && la.e <= end + 1e-6 ? Math.max(la.e, m.endWordOffset) : m.endWordOffset;
    if (te && meanDb(te, end - NOTCH_EDGE_WIN, end) > LOUD_FLOOR) {
      for (let t = end - 0.01; t >= lo - 1e-6; t -= 0.01) {
        if (meanDb(te, t - NOTCH_EDGE_WIN, t) <= LOUD_FLOOR) {
          if (trace.length) trace.push(`D2 retreat ${end.toFixed(2)} → ${t.toFixed(2)}`);
          end = t;
          break;
        }
      }
    }
  }
  // E. SLIDE — runs on the FINAL edge (after A–D), because its job is to fix
  // the final audible cut point: if that edge is loud, slide it to the nearest breath
  // dip within reach. Same-speaker words swept in are re-added on purpose; skipped if
  // the other speaker onsets in the re-added span. (Slide-before-carry was tried and
  // lost: it misses loud edges the carry creates, and the carry rode into words.)
  if (refine && m.endSpeaker) {
    const te = trackSnap?.bySpeaker.get(m.endSpeaker);
    if (te) {
      const slid = slideEndToNotch(te, end, refine);
      const takesWord = slid != null && m.nextWordStart != null && slid > m.nextWordStart + 1e-6;
      if (slid != null && slid > end && !takesWord && !otherOnsetWithin(labelAnchors, m.endSpeaker, end, slid)) {
        refineEndFrom = end;
        end = slid;
        slideEndTo = end;
        // Post-slide carry: re-fill the trailing silence from the slid edge up to the
        // next speech, so this clip's tail matches every other clip's for `edit
        // silence` to trim to one cadence. Same walk as stage C, but floored at
        // refine.loudDb (the slide's own activation dB) rather than the fixed
        // LOUD_FLOOR — a slid edge is defined by that gate, so its tail rides to the
        // same threshold. Identical at the default (both −40); diverges only if
        // --refine-loud is retuned.
        const nextSp = nextSpeechOnset(labelAnchors, end);
        if (nextSp != null && nextSp > end && trackSnap) {
          end = trailingSilenceToNextSpeech(
            [...trackSnap.bySpeaker.values()],
            end,
            Math.min(nextSp, end + TRAIL_CARRY_MAX),
            refine.loudDb,
          );
        }
      }
    }
  }
  // F. NEXT SOUND — the word's tile (and the carries after it) may run on past the word into
  // a sound on the other track; stop before it. Not after a slide: that edge was placed on
  // purpose at a breath.
  if (slideEndTo == null) {
    const stopped = stopBeforeNextSound(end, m, la, trackSnap, labelAnchors, labelNoise);
    if (trace.length && stopped !== end) trace.push(`F next sound ${end.toFixed(2)} → ${stopped.toFixed(2)}`);
    end = stopped;
  }
  if (trace.length) {
    if (slideEndTo != null) trace.push(`E slide ${refineEndFrom?.toFixed(2)} → ${slideEndTo.toFixed(2)} → ${end.toFixed(2)}`);
    console.log(`   [edge-debug] end @${m.endWordOffset.toFixed(2)}: ${trace.join(" | ")}`);
  }
  return { end, refineEndFrom, slideEndTo };
}

/**
 * Record how the START edge moved vs the raw span, so the assembly verify can tell
 * an intentional re-add from a defect. When a slide fired, [offset, refineStartTo)
 * is the round-up (intentional refine-loud-cuts); the residual [refineStartTo,
 * rawStart) is the normal expand/trim.
 */
function recordStartDeviation(
  deviations: AssemblyDeviation[],
  id: string,
  rawStart: number,
  offset: number,
  refineStartTo: number | null,
): void {
  if (refineStartTo != null) {
    if (offset < refineStartTo - 1e-6)
      deviations.push({ mediaRefId: id, t0: offset, t1: refineStartTo, kind: "refine-loud-cuts", side: "start" });
    if (refineStartTo < rawStart - 1e-6)
      deviations.push({ mediaRefId: id, t0: refineStartTo, t1: rawStart, kind: "start-expand" });
    if (refineStartTo > rawStart + 1e-6)
      deviations.push({ mediaRefId: id, t0: rawStart, t1: refineStartTo, kind: "start-trim" });
  } else {
    if (offset < rawStart - 1e-6) deviations.push({ mediaRefId: id, t0: offset, t1: rawStart, kind: "start-expand" });
    if (offset > rawStart + 1e-6) deviations.push({ mediaRefId: id, t0: rawStart, t1: offset, kind: "start-trim" });
  }
}

/**
 * Record how the END edge moved vs the raw span. When a slide fired, the move splits
 * into three: [rawEnd, refineEndFrom) is the pre-slide carry/trim, [refineEndFrom,
 * slideEndTo) is the SLIDE (words re-added on purpose — refine-loud-cuts), and
 * [slideEndTo, end) is the trailing-silence carry after it. No slide → one carry/trim.
 */
function recordEndDeviation(
  deviations: AssemblyDeviation[],
  id: string,
  rawEnd: number,
  end: number,
  refineEndFrom: number | null,
  slideEndTo: number | null,
): void {
  if (refineEndFrom != null && slideEndTo != null) {
    if (refineEndFrom > rawEnd + 1e-6)
      deviations.push({ mediaRefId: id, t0: rawEnd, t1: refineEndFrom, kind: "trail-carry" });
    if (refineEndFrom < rawEnd - 1e-6)
      deviations.push({ mediaRefId: id, t0: refineEndFrom, t1: rawEnd, kind: "end-trim" });
    if (slideEndTo > refineEndFrom + 1e-6)
      deviations.push({ mediaRefId: id, t0: refineEndFrom, t1: slideEndTo, kind: "refine-loud-cuts", side: "end" });
    if (end > slideEndTo + 1e-6) deviations.push({ mediaRefId: id, t0: slideEndTo, t1: end, kind: "trail-carry" });
  } else {
    if (end > rawEnd + 1e-6) deviations.push({ mediaRefId: id, t0: rawEnd, t1: end, kind: "trail-carry" });
    if (end < rawEnd - 1e-6) deviations.push({ mediaRefId: id, t0: end, t1: rawEnd, kind: "end-trim" });
  }
}

/**
 * Snap ONLY real content cuts: place each cut at the kept word's labeling anchor
 * (the producer's floor-walked edge) when available, else re-derive it on the
 * kept speaker's track (snapStartPost/snapEndPost), then a per-track trailing-silence
 * carry on the end edges. Continuous / pinned boundaries (contigNext) play straight
 * through and are never snapped. Because every real cut sits between NON-adjacent
 * source regions, snapping each side independently can never create a source
 * overlap. See docs/snap-cut-points.md.
 *
 * Per-cut work is two stage pipelines — placeStartEdge / placeEndEdge — and a
 * deviation-recording pass that logs how each edge moved vs the raw span (so the
 * assembly verify can tell an intentional carry/slide from an edge-echo defect).
 */
function snapTaus(
  specs: TauSpec[],
  snap: EnergyLookup | undefined,
  trackSnap: TrackEnergy | undefined,
  snapMeta: Map<TauSpec, SnapMeta>,
  labelAnchors?: LabelAnchors,
  deviations?: AssemblyDeviation[],
  refine?: RefineLoudCuts,
  labelNoise?: LabelNoise,
): void {
  // Loud-edge cut round-up (refine-loud-cuts, in placeStartEdge/placeEndEdge): where
  // a real cut lands on a LOUD kept-track edge (an embedded/loud cut on the kept
  // speaker's own track), the slide expands it outward to the nearest clean pause
  // within `refine.reach`, crossing (and re-adding) the words in between. A cut
  // already on a clean pause is left alone; a loud seam that's really the OTHER
  // speaker bleeding reads clean on the kept track, so it's skipped here and left to
  // redact. Text-changing, so OFF unless `refine` is set; each slide logs
  // refine-loud-cuts. Continuous / pinned boundaries (contigNext) are never snapped.
  for (let k = 0; k < specs.length; k++) {
    const spec = specs[k];
    if (!spec.mediaRefId || spec.offset == null || spec.duration == null) continue;
    const m = snapMeta.get(spec);
    if (!m) continue;
    const snapE = snap?.get(spec.mediaRefId);
    let offset = spec.offset;
    let end = spec.offset + spec.duration;
    // Round-up boundaries: when a slide fires, [offset, refineStartTo) / [refineEndFrom,
    // slideEndTo) is the re-added span, logged as `refine-loud-cuts` (intentional)
    // rather than expand/carry (defect-if-voiced).
    let refineStartTo: number | null = null;
    let refineEndFrom: number | null = null; // end side: where the slide began
    let slideEndTo: number | null = null; // end side: where the slide landed (before the trailing-silence carry)

    const prevContig = k > 0 && snapMeta.get(specs[k - 1])?.contigNext;
    const startIsCut = k === 0 || !prevContig;
    const endIsCut = k === specs.length - 1 || !m.contigNext;

    if (startIsCut) {
      ({ offset, refineStartTo } = placeStartEdge(spec, m, snapE, trackSnap, labelAnchors, refine, labelNoise));
    }
    if (endIsCut) {
      ({ end, refineEndFrom, slideEndTo } = placeEndEdge(spec, m, snapE, trackSnap, labelAnchors, refine, labelNoise));
    }

    if (end > offset) {
      // Record how each edge moved vs the raw (post-merge) span, so the assembly
      // verify can attribute word-level consequences (intentional carry/slide vs
      // edge-echo/edge-trim defect). rawStart/rawEnd read spec BEFORE reassigning it.
      if (deviations && spec.mediaRefId) {
        recordStartDeviation(deviations, spec.mediaRefId, spec.offset, offset, refineStartTo);
        recordEndDeviation(deviations, spec.mediaRefId, spec.offset + spec.duration, end, refineEndFrom, slideEndTo);
      }
      spec.offset = offset;
      spec.duration = end - offset;
    }
  }
}

/**
 * Convert located draft segments into store-layer Edit[].
 *
 * Produces a single addComposition edit with TauSpecs, markers, and card boundaries
 * that replicate what buildTausAndCards + buildCompositionFromSegments produced.
 *
 * Audio taus omit text — applyEdits derives it from formatted words (text layer),
 * keeping the build/text boundary clean.
 */
/** Which draft segments each emitted spec plays (a spec merged across a line boundary lists both).
 *  Out-param of computeBuildCompositionEdits — `descript swap` uses it to find one line's clips. */
export type SpecProvenance = Map<TauSpec, ScriptSegment[]>;

export function computeBuildCompositionEdits(
  segments: ScriptSegment[],
  located: LocateResult,
  project: ResolvedProject,
  compositionName: string,
  snap?: EnergyLookup,
  trackSnap?: TrackEnergy,
  labelAnchors?: LabelAnchors,
  refine?: RefineLoudCuts,
  /** `--scene`: the track scene whose picture every card shows (id / name / fragment). */
  scene?: string,
  /** Filled (when given) with spec → the draft segments it plays. Changes nothing else. */
  provenance?: SpecProvenance,
  /** The labeling's noise tiles per speaker (stage F reads them as sound). */
  labelNoise?: LabelNoise,
): Edit[] {
  const { segmentMatches } = located;

  // Boundaries are energy-snapped: each edge moves to the nearest sustained
  // silence trough (bounded by neighbouring words), then a post-pass bridges
  // short source-adjacent gaps so the joins play contiguous. This is the only
  // build strategy. When a matched ref has no source energy (the caller couldn't
  // resolve local WAVs or pull the audio from Descript), that ref degrades per
  // run to an alignment-only contiguous join — silence carried by word timings
  // rather than by the waveform.

  // Find a "Narrator" voice for script clip taus (defaultSpeaker)
  const narratorVoice = project.voiceMap.voices.find((v) => v.name.toLowerCase() === "narrator");
  const narratorSpeakerId = narratorVoice?.speakerId || narratorVoice?.id;

  const specs: TauSpec[] = [];
  const markers: MarkerSpec[] = [];
  const cardBoundaries: CardBoundarySpec[] = [];
  // Raw specs are built first; mergeTaus bridges source-adjacent gaps; snapTaus
  // then snaps only the surviving real-cut edges on the kept speaker's track.
  const snapMeta = new Map<TauSpec, SnapMeta>();

  // Post-assembly verify inputs: per-ref word universe + the exact word set the
  // raw specs were built to play, plus every deviation the passes record.
  const deviations: AssemblyDeviation[] = [];
  const intents = new Map<string, AssemblyIntent>();
  const intentFor = (refId: string): AssemblyIntent => {
    let it = intents.get(refId);
    if (!it) intents.set(refId, (it = { words: new Map(), intended: new Set() }));
    return it;
  };

  for (const seg of segments) {
    const matchInfo = segmentMatches.get(seg);

    if (seg.type === "heading") {
      const markerText = seg.text;
      // Card and marker will anchor to the next tau (current specs.length)
      cardBoundaries.push({ tauIndex: specs.length });
      markers.push({ text: markerText, tauIndex: specs.length });
      continue;
    }

    if (!matchInfo?.match) {
      if (isNarration(seg) || matchInfo?.scriptClip) {
        // Text-only tau — no audioSegment
        const label = isQuote(seg) && seg.speaker ? `[${seg.speaker}] ` : "";
        specs.push({
          text: label + seg.text + "\n",
          isScriptClip: false,
          defaultSpeakerId: narratorSpeakerId,
        });
        provenance?.set(specs[specs.length - 1], [seg]);
      }
      continue;
    }

    // Matched quote or narration → audio tau.
    // Text is omitted — applyEdits derives it from formatted words so it
    // matches the underlying alignment exactly (no draft/alignment drift).
    const alignWords = matchInfo.alignment || [];
    const mediaRefId = matchInfo.mediaRefId;
    const startTime = matchInfo.match.startTime;
    const endTime = matchInfo.match.endTime;

    // Multi-passage LLM matches (llmSegments) place one draft segment across
    // disjoint source spans — match.startTime/endTime only covers the first
    // passage, so filtering by the outer range silently dropped the rest.
    const passages =
      matchInfo.match.llmSegments && matchInfo.match.llmSegments.length > 1
        ? matchInfo.match.llmSegments.map((s) => ({ startTime: s.startTime as number, endTime: s.endTime as number }))
        : [{ startTime, endTime }];

    // Words inside any passage of this match
    const wordsInRange = alignWords.filter((w) =>
      passages.some((p) => w.startTime >= p.startTime - 0.001 && w.endTime <= p.endTime + 0.001),
    );
    const passageOf = (w: { startTime: number; endTime: number }): number =>
      passages.findIndex((p) => w.startTime >= p.startTime - 0.001 && w.endTime <= p.endTime + 0.001);

    if (mediaRefId) {
      const intent = intentFor(mediaRefId);
      for (const w of alignWords) intent.words.set(intentKey(w), w);
      for (const w of wordsInRange) intent.intended.add(intentKey(w));
    }

    if (wordsInRange.length === 0) {
      // Fallback: no alignment words inside the match (rare). Emit a single
      // spec with PRE_ROLL on the raw match start.
      const PRE_ROLL = 0.12;
      const offset = Math.max(0, startTime - PRE_ROLL);
      const spec: TauSpec = { mediaRefId, offset, duration: endTime - offset, suppressAutoMerge: true };
      if (seg.continuesAsParagraph) spec.continuesAsParagraph = true;
      specs.push(spec);
      provenance?.set(spec, [seg]);
      if (mediaRefId) {
        // Whatever the raw fallback span covers IS the intent for this segment.
        const intent = intentFor(mediaRefId);
        for (const w of alignWords) {
          if (w.startTime >= offset && w.startTime < endTime) intent.intended.add(intentKey(w));
        }
      }
      continue;
    }

    // Split a matched segment into multiple taus only when it would exceed
    // MAX_TAU_LEN (default 3 min) — a conservative safety cap, not active
    // splitting. Probing showed Descript doesn't flag taus by length up to 10
    // min, and real conversational quotes top out ~31 s, so this never fires on
    // normal content; it just guards against a pathologically long quote. We
    // split at the *longest* internal silence (the most natural pause), which
    // the snap logic then renders as a lossless seam.
    // Legacy gap-based splitting stays available via SPLIT_GAP env (default off).
    const MAX_TAU_LEN = process.env.MAX_TAU_LEN ? parseFloat(process.env.MAX_TAU_LEN) : 180;
    const SPLIT_GAP = process.env.SPLIT_GAP ? parseFloat(process.env.SPLIT_GAP) : Infinity;
    const PRE_ROLL = 0.12;

    type Run = { firstIdx: number; lastIdx: number };
    // Recursively split [a,b] at its largest internal gap until each piece's
    // source span is within MAX_TAU_LEN.
    const splitByLength = (a: number, b: number, out: Run[]): void => {
      const span = wordsInRange[b].endTime - wordsInRange[a].startTime;
      if (b <= a || span <= MAX_TAU_LEN) {
        out.push({ firstIdx: a, lastIdx: b });
        return;
      }
      let bestIdx = a + 1;
      let bestGap = -Infinity;
      for (let i = a + 1; i <= b; i++) {
        const gap = wordsInRange[i].startTime - wordsInRange[i - 1].endTime;
        if (gap > bestGap) {
          bestGap = gap;
          bestIdx = i;
        }
      }
      splitByLength(a, bestIdx - 1, out);
      splitByLength(bestIdx, b, out);
    };

    const runs: Run[] = [];
    // First apply legacy gap-based splitting (off by default), then enforce the
    // length cap on each resulting run.
    const initial: Run[] = [];
    let runStart = 0;
    for (let i = 1; i < wordsInRange.length; i++) {
      const gap = wordsInRange[i].startTime - wordsInRange[i - 1].endTime;
      // A passage boundary always splits — bridging it would play the source
      // audio between the passages, which the match deliberately skipped.
      if (gap > SPLIT_GAP || passageOf(wordsInRange[i]) !== passageOf(wordsInRange[i - 1])) {
        initial.push({ firstIdx: runStart, lastIdx: i - 1 });
        runStart = i;
      }
    }
    initial.push({ firstIdx: runStart, lastIdx: wordsInRange.length - 1 });
    for (const r of initial) splitByLength(r.firstIdx, r.lastIdx, runs);

    // Ellipsis-split pieces (see splitOnEllipsis): pieces 2..N carry a
    // leading "... " marker that must reach tau text so the dump round-trip
    // preserves the split. Pieces 1..N-1 carry continuesAsParagraph so
    // adjacent same-speaker taus render as one paragraph in Descript UI.
    const isContinuationPiece = isQuote(seg) && seg.text.startsWith(CONTINUATION);
    const continuesAsParagraph = !!seg.continuesAsParagraph;

    // RAW run edges only — alignment word times plus small margins. Continuity
    // is decided by the MERGE pass below from these raw gaps; energy snapping is
    // deferred to a post-merge pass that touches ONLY the surviving real-cut
    // edges (see end of function). Snapping here would perturb the merge's
    // continuity test and could push a contiguous pair into source overlap.
    const rawStart = (run: Run): number => {
      const first = wordsInRange[run.firstIdx];
      const overallIdx = alignWords.indexOf(first);
      const prevWord = overallIdx > 0 ? alignWords[overallIdx - 1] : null;
      const gapBefore = prevWord ? first.startTime - prevWord.endTime : first.startTime;
      return first.startTime - Math.min(PRE_ROLL, gapBefore);
    };
    const runStarts = runs.map(rawStart);

    runs.forEach((run, runIdx) => {
      const first = wordsInRange[run.firstIdx];
      const last = wordsInRange[run.lastIdx];
      const isLastRun = runIdx === runs.length - 1;
      const offset = runStarts[runIdx];

      const lastOverall = alignWords.indexOf(last);
      const nextSrcWord = lastOverall >= 0 && lastOverall + 1 < alignWords.length ? alignWords[lastOverall + 1] : null;
      // Internal split → end at the next run's raw start (lossless; the merge
      // re-collapses it, or a real pause turns it into a real cut). Final run —
      // or a run ending its passage (extending to the next run's start would
      // play the skipped between-passage audio) → extend to just shy of the
      // next source word; the post-merge snap pass refines real-cut edges.
      const nextRunSamePassage = !isLastRun && passageOf(wordsInRange[runs[runIdx + 1].firstIdx]) === passageOf(last);
      let end: number;
      if (!isLastRun && nextRunSamePassage) {
        end = runStarts[runIdx + 1];
      } else {
        const gapAfter = nextSrcWord ? nextSrcWord.startTime - last.endTime : 0;
        end = nextSrcWord ? nextSrcWord.startTime - Math.min(PRE_ROLL, gapAfter) : last.endTime;
      }

      const spec: TauSpec = { mediaRefId, offset, duration: end - offset, suppressAutoMerge: true };
      // First run of a continuation piece carries the "... " marker.
      if (runIdx === 0 && isContinuationPiece) spec.prependText = CONTINUATION;
      // A tau "continues" (no paragraph break after it) when the draft segment
      // continues, OR this is an intermediate run of a length-split segment.
      if (continuesAsParagraph || !isLastRun) spec.continuesAsParagraph = true;
      specs.push(spec);
      provenance?.set(spec, [seg]);
      const firstOverall = alignWords.indexOf(first);
      const prevSrcWord = firstOverall > 0 ? alignWords[firstOverall - 1] : null;
      snapMeta.set(spec, {
        startSpeaker: first.speaker?.speakerId,
        startWordOnset: first.startTime,
        prevWordEnd: prevSrcWord ? prevSrcWord.endTime : null,
        endSpeaker: last.speaker?.speakerId,
        endWordStart: last.startTime,
        endWordOffset: last.endTime,
        nextWordStart: nextSrcWord ? nextSrcWord.startTime : null,
      });
    });
  }

  if (snap) mergeTaus(specs, markers, cardBoundaries, snap, snapMeta, deviations, provenance);

  if (snap || trackSnap || labelAnchors) snapTaus(specs, snap, trackSnap, snapMeta, labelAnchors, deviations, refine, labelNoise);

  // Post-assembly verify: diff final tau coverage against the matched-span
  // intent; every word-level deviation is labeled by the pass that recorded it
  // (bridge = intentional, echo/trim = defect). Stashed on stats for the CLI.
  if (intents.size > 0) {
    const finalSpans = specs
      .filter((s) => s.mediaRefId && s.offset != null && s.duration != null)
      .map((s) => ({ mediaRefId: s.mediaRefId!, t0: s.offset!, t1: s.offset! + s.duration! }));
    located.stats.assembly = verifyAssembly(finalSpans, intents, deviations);
  }

  // Detect video metadata from source tracks — the shared camera pick (set-video/apply-edits
  // use the same resolver), overridable per build with --scene.
  const videoSeq = pickVideoScene(project.doc, scene);
  const videoMetadata = videoSeq?.videoMetadata
    ? {
        width: videoSeq.videoMetadata.width,
        height: videoSeq.videoMetadata.height,
        framerateNumerator: videoSeq.videoMetadata.framerateNumerator,
        framerateDenominator: videoSeq.videoMetadata.framerateDenominator,
      }
    : undefined;

  const edits: Edit[] = [
    {
      type: "addComposition",
      name: compositionName,
      specs,
      registerInFolder: true,
      addCardBoundary: true, // ensure card at start if no heading provides one
      markers,
      cardBoundaries,
      videoMetadata,
      sequenceSceneId: videoSeq?.id, // every card shows this scene's picture
    },
  ];

  return edits;
}
