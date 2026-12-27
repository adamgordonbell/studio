/**
 * filler-detect.ts — Shared core for free-standing filler/stop-word removal.
 *
 * Detects the SPEAKER'S OWN filler words (um, uh, like, you know, …) — distinct
 * from `remove-continuers`, which strips the OTHER speaker's backchannels. A
 * filler is only a clean removal when there's audio space around it: removing a
 * span [t0,t1] makes one seam joining the audio just before t0 to the audio just
 * after t1, so it's clean iff BOTH faces sit near silence.
 *
 * LABEL-DRIVEN (reads the tiling file, no inline RMS walk). Each word's edge
 * freedom comes from the producer (python/tile.py v5, in `.labels/`): per word,
 * `startDb`/`endDb` = the floor-margin at each boundary (dB above the noise floor;
 * ~0 = the edge dips to the floor → a real pause). A side is free when its own dB
 * is low AND the OTHER speaker isn't voiced across it (the cross-track check, an
 * interval test against the other tracks' word spans — the precomputed-label form
 * of the old combined-RMS gap). So the lint, the build, and the viewer all read
 * ONE labeled file and can't disagree about where a word is or whether its edge
 * is free.
 *
 * Category by the floor-margin of the WORST side (after the cross-track check), a
 * candidate iff both sides are under `candDb`:
 *   - free: both edges under `freeDb` (≈ dips to the floor on both sides) → clean.
 *   - near: both under `candDb` but at least one in [freeDb, candDb) → close, listen.
 *   - embedded: a side ≥ candDb → the word runs into the speaker's own speech, not a clean
 *     removal; not surfaced (removing it would click).
 *
 * One detector, two callers: the lint rule reports each hit's cut range; an edit
 * tool would remove the clean ones. Both share `detectFillers`.
 *
 * Cut range = the run PLUS ITS TAIL (labels.ts word-tail concept): the trailing
 * silence goes with the word — bounded by the next onset on either track minus a
 * lead-in — so the remaining pause is the pre-gap (already cadenced) + lead-in,
 * not two pauses merged into one overlong gap needing a silence re-pass.
 */

import { tailEnd } from "./labels.js";
import { freeEdge } from "./edge-freedom.js";
import type { EditedTiling, RecordedTiling } from "./tiling.js";
import { asTrack, type TrackT } from "./clock-types.js";
import { spansAsPlayedOn } from "./audio/track-clock.js";
import type { TrackSeg } from "./coordinate-clock.js";
import type { TrackName } from "./id-types.js";
import { candidates, valueRange } from "./span-index.js";
import contract from "../labels-contract.json";

// Fillers / discourse markers worth trimming when free-standing (hesitations +
// like/right; content words are never here). Values live in labels-contract.json
// — the ONE source the label-time Python producers read too.
export const DEFAULT_FILLERS = new Set<string>([...contract.lexicon.hesitations, ...contract.lexicon.discourse]);
/** The hesitations alone (um, uh, …): no meaning, so a draft may keep one the composition cut. A
 *  discourse marker ("like", "right") carries meaning; a draft that still has one the composition
 *  dropped is out of step (`descript pull` carries it). */
export const HESITATIONS = new Set<string>(contract.lexicon.hesitations);

// Multi-word markers, matched as whole phrases (NOT as their bare words). None
// currently — the lexicon is held to hesitations + "like"/"right".
export const DEFAULT_PHRASES: string[] = [];

// Edge-freedom thresholds (dB above the noise floor at the boundary). Tunable via
// FillerOpts. A word is a candidate only when BOTH edges are under `candDb`.
// From labels-contract.json (shared with imprint_fill.py's seed/candidate tiers).
export const DEFAULT_FREE_DB = contract.freeDb; // both edges under this ⇒ "free" (clean seam both faces)
export const DEFAULT_CAND_DB = contract.candDb; // both edges under this ⇒ surfaced (free or "near"); else embedded

export interface FillerOpts {
  lexicon?: Set<string>;
  phrases?: string[];
  maxRunWords?: number; // longest filler run to treat as one removable unit
  joinGap?: number; // s — words closer than this on a track join into one run
  freeDb?: number; // both edges under this ⇒ "free"
  candDb?: number; // both edges under this ⇒ a candidate (free or near); else embedded
  tail?: { leadIn?: number; max?: number }; // word-tail bounds (labels.ts tailEnd); {max:0} disables
  /** STT word timings per track NAME (source time) — enables the cross-source
   *  confidence check. Without it only the duration check runs (unknown ⇒ high). */
  stt?: Map<TrackName, SttWord[]>;
  /** The OTHER speakers' voiced spans as they play against track `name`, on `name`'s own
   *  clock (othersAsPlayed). Without it the tracks are compared at the same recording
   *  instant, which is only what plays together on a project no edit has shifted. */
  othersOn?: (name: TrackName) => { s: TrackT; e: TrackT }[] | undefined;
}

/** An independent word opinion (Descript's own STT alignment) for confidence. */
export interface SttWord {
  text: string; // bare word, will be norm()ed
  start: number;
  end: number;
}

// Boundary-confidence thresholds — calibrated on one episode against a by-ear
// seam-safe review (19 mislabeled ignores / 294 accepts): flagged 19/19 low with
// 218/294 kept high. Tuned on one speaker's recordings; adjust per voice. Values from labels-contract.json (tile.py
// applies the same check at label time as the per-word `sttOk` field).
export const CONF_MIN_WORD_DUR = contract.conf.minWordDur; // s — a shorter "word" tile is a mis-anchored sliver
export const CONF_STT_MIN_IOU = contract.conf.sttMinIou; // matched STT word must lie ≥50% inside the tile run
const CONF_STT_MIN_OVERLAP = contract.conf.sttMinOverlap; // s — an STT word must overlap the run by this to count

/** How a filler's removal-seam would land. `free` = clean both faces, `near` =
 *  both faces close to the floor but not clean, `embedded` = a side is loud /
 *  the other speaker talks under it (removing it clicks). */
export type FillerCategory = "free" | "near" | "embedded";

/** One track's labeling + its speaker identity, as the detector consumes it. */
export interface TrackLabeling {
  speakerId: string;
  name: TrackName;
  /** as its track plays it, where a filler under a mute is not there to remove; as recorded for clips that
   *  play the recording itself */
  tiling: EditedTiling | RecordedTiling;
}

/** `C` is the clock the four span fields are on: the speaker's own track as detected
 *  (the default), or a clip's clock once a caller has mapped the hit onto the composition. */
export interface FillerHit<C extends number = TrackT> {
  speakerId: string;
  name: TrackName;
  start: C; // filler run span (the corrected word anchors)
  end: C;
  cutStart: C; // removable range start = run.start (the pre-gap belongs to the PREVIOUS word)
  cutEnd: C; // run.end + the run's TAIL (labels.ts: trailing silence to next onset − lead-in, capped)
  text: string;
  /** the first and last word tile of the run, by index in its track's words */
  tiles: readonly [first: number, last: number];
  startKind: string; // own-track neighbour-tile kind before the run (display)
  endKind: string; // own-track neighbour-tile kind after the run (display)
  startDb: number; // floor-margin at the run's leading boundary
  endDb: number; // floor-margin at the run's trailing boundary
  /** How clean the run's edges are on the speaker's OWN track — nothing else. */
  category: FillerCategory;
  /** Another speaker is voiced somewhere in the span a cut would take. A cut removes that
   *  stretch of the composition for everyone, so it would take their words too: only
   *  silencing this speaker's track (which keeps the time) is possible. Independent of
   *  `category` — a filler can be perfectly clean on its own track and still be under talk. */
  otherTalking: boolean;
  clean: boolean; // free on its own track and nobody talking over it: safe to cut outright
  /** Boundary confidence — do we trust the tile's word anchors enough to cut on
   *  them? `low` = the label itself is suspect (mis-anchored sliver / merged
   *  words); review by eye, never batch-cut. `rescued` = the text-alignment
   *  checks failed but the voice imprint (an independent ACOUSTIC opinion —
   *  labels.ts `imprintOk`, python/imprint_fill.py) vouches for the span:
   *  review-first in FST, never batch-cut until the tier graduates on evidence.
   *  Orthogonal to `category` (which judges the SEAM); indeterminate checks
   *  default to high. */
  conf: "high" | "rescued" | "low";
  confWhy?: string; // present when conf !== "high" — the failed check / rescue detail
}

const norm = (w: string) => w.toLowerCase().replace(/[^a-z']/g, "");

/** Boundary confidence for one filler run: micro-duration always; the STT
 *  cross-check when `stt` words are supplied for the track. A trustworthy run
 *  covers exactly its own words in the INDEPENDENT STT opinion — same texts,
 *  one-to-one, each mostly inside the run. A mis-anchor has no STT word under
 *  it; a merged tile overlaps an extra one. */
export function wordConfidence(
  runStart: number,
  runEnd: number,
  tokens: string[],
  stt: SttWord[] | undefined,
): { conf: "high" | "low"; confWhy?: string } {
  if (runEnd - runStart < CONF_MIN_WORD_DUR * tokens.length) {
    return { conf: "low", confWhy: `tile ${(runEnd - runStart).toFixed(2)}s — too short to be spoken` };
  }
  if (stt) {
    const [from, to] = candidates(stt, "start-end", (w) => w.start, (w) => w.end, runStart, runEnd);
    const ov = stt.slice(from, to).filter((w) => Math.min(w.end, runEnd) - Math.max(w.start, runStart) > CONF_STT_MIN_OVERLAP);
    if (ov.length !== tokens.length) {
      return { conf: "low", confWhy: `spans ${ov.length} STT word${ov.length === 1 ? "" : "s"} (tile says ${tokens.length})` };
    }
    for (let i = 0; i < tokens.length; i++) {
      const w = ov[i];
      if (norm(w.text) !== tokens[i]) return { conf: "low", confWhy: `STT hears "${w.text}" not "${tokens[i]}"` };
      const iou = (Math.min(w.end, runEnd) - Math.max(w.start, runStart)) / (w.end - w.start);
      if (iou < CONF_STT_MIN_IOU) return { conf: "low", confWhy: `STT word only ${Math.round(iou * 100)}% inside the tile` };
    }
  }
  return { conf: "high" };
}

/** Voiced word spans of every OTHER track (source time), for the cross-track
 *  test: a face is only free if no other speaker is voiced there. */
function otherWordSpans(tracks: TrackLabeling[], selfIdx: number): { s: number; e: number }[] {
  const spans: { s: number; e: number }[] = [];
  tracks.forEach((p, idx) => {
    if (idx === selfIdx) return;
    for (const l of p.tiling.words) spans.push({ s: l.start, e: l.end });
  });
  return spans.sort((a, b) => a.s - b.s);
}

/** True if any other-track word overlaps [t0,t1] (the other speaker is talking
 *  somewhere in it), so cutting that stretch would take their audio with it. */
function otherVoicedIn(spans: { s: number; e: number }[], t0: number, t1: number): boolean {
  // from the first word that can end after t0, not from the recording's start
  for (let i = candidates(spans, "s-e", spanStart, spanEnd, t0, t1)[0]; i < spans.length; i++) {
    if (spans[i].s > t1) break; // sorted by start — nothing later can overlap
    if (spans[i].e > t0) return true;
  }
  return false;
}
const spanStart = (sp: { s: number }) => sp.s;
const spanEnd = (sp: { e: number }) => sp.e;

/** FillerOpts.othersOn for a project with scene clocks: every other speaker's words, moved
 *  onto each track's own clock through the sequence (track-clock.ts spansAsPlayedOn). */
export function othersAsPlayed(tracks: TrackLabeling[], clocks: Map<TrackName, TrackSeg[]>): (name: TrackName) => { s: TrackT; e: TrackT }[] | undefined {
  const cache = new Map<TrackName, { s: TrackT; e: TrackT }[]>();
  return (name) => {
    const hit = cache.get(name);
    if (hit) return hit;
    const to = clocks.get(name);
    if (!to) return undefined;
    const spans: { s: TrackT; e: TrackT }[] = [];
    for (const p of tracks) {
      if (p.name === name) continue;
      const from = clocks.get(p.name);
      if (!from) continue;
      const words = p.tiling.words.map((l) => ({ s: l.start, e: l.end }));
      spans.push(...spansAsPlayedOn(from, to, words));
    }
    spans.sort((a, b) => a.s - b.s);
    cache.set(name, spans);
    return spans;
  };
}

/** First other-track word onset at/after `t` (Infinity if none) — the cross-track
 *  bound on a word's tail. */
function otherNextOnset(spans: { s: number; e: number }[], t: number): number {
  for (let i = valueRange(spans, "s", spanStart, t, Infinity)[0]; i < spans.length; i++) if (spans[i].s >= t) return spans[i].s;
  return Infinity;
}

/**
 * Find filler runs across all tracks and judge each by its edge floor-margins +
 * the cross-track silence check. Returns every candidate (with `category`/`clean`
 * set); callers filter as they wish — the lint shows free + near, an edit tool
 * removes the `free` ones. Reads ONLY the tiling labels (no RMS walk here).
 */
export function detectFillers(tracks: TrackLabeling[], opts: FillerOpts = {}): FillerHit[] {
  if (tracks.length === 0) return [];
  const lexicon = opts.lexicon ?? DEFAULT_FILLERS;
  const phrases = (opts.phrases ?? DEFAULT_PHRASES).map((p) => p.split(" "));
  const maxRun = opts.maxRunWords ?? 3;
  const joinGap = opts.joinGap ?? 0.25;
  const freeDb = opts.freeDb ?? DEFAULT_FREE_DB;
  const candDb = opts.candDb ?? DEFAULT_CAND_DB;

  const hits: FillerHit[] = [];
  tracks.forEach((tr, ti) => {
    const ws = tr.tiling.words; // corrected word anchors + freedom, in order
    if (ws.length === 0) return;
    const others = opts.othersOn?.(tr.name) ?? otherWordSpans(tracks, ti);
    const bare = ws.map((w) => norm(w.w));
    // mark each word as filler if it's a single-word filler or part of a phrase match
    const fill = bare.map((b) => lexicon.has(b));
    for (const ph of phrases) {
      for (let k = 0; k + ph.length <= bare.length; k++) {
        if (ph.every((p, m) => bare[k + m] === p)) for (let m = 0; m < ph.length; m++) fill[k + m] = true;
      }
    }
    let i = 0;
    while (i < ws.length) {
      if (!fill[i]) {
        i++;
        continue;
      }
      // greedily extend a run of adjacent filler words on this track
      let j = i;
      while (j + 1 < ws.length && fill[j + 1] && ws[j + 1].start - ws[j].end <= joinGap && j - i + 1 < maxRun) {
        j++;
      }
      const a = ws[i],
        b = ws[j];
      const startDb = a.startDb ?? Infinity; // no freedom field ⇒ treat as embedded
      const endDb = b.endDb ?? Infinity;
      // The category is this speaker's own track only. Whether someone else is talking over
      // the run is a separate fact (otherTalking, below): it rules out a cut, not a silence.
      const startLvl = startDb;
      const endLvl = endDb;
      const worst = Math.max(startLvl, endLvl);
      const free = (...dbs: number[]) => dbs.every((db) => freeEdge("level", { db }, freeDb));
      let category: FillerCategory = free(startLvl, endLvl) ? "free" : worst < candDb ? "near" : "embedded";
      // Single-word runs read the label's own verdict when the tiler recorded one
      // (tile-v9 sttOk — the same duration + STT 1-to-1 check, computed at label
      // time). Multi-word runs, and pre-v9 labels, still cross-check here.
      let { conf, confWhy } =
        i === j && a.sttOk !== undefined
          ? a.sttOk
            ? { conf: "high" as FillerHit["conf"], confWhy: undefined as string | undefined }
            : { conf: "low" as FillerHit["conf"], confWhy: a.sttWhy }
          : (wordConfidence(a.start, b.end, bare.slice(i, j + 1), opts.stt?.get(tr.name)) as {
              conf: FillerHit["conf"];
              confWhy?: string;
            });
      // Voice-imprint rescue (single-word runs only — imprint is a per-word
      // score): the text-alignment checks distrust the label, but the acoustic
      // match says the span sounds exactly like this speaker's verified
      // freestanding instances of the word. Review-first, never batch-cut.
      // Multi-word runs (i !== j, e.g. "um um" or a mixed run) are never
      // rescued: imprint/imprintOk are per-word fields, so there's no single
      // score that speaks for the whole span.
      if (conf === "low" && i === j && a.imprintOk) {
        conf = "rescued";
        confWhy = `imprint ${a.imprint?.toFixed(3)} vouches — ${confWhy}`;
      }
      // Two-signal seam upgrade (single-word runs): a `near` hit is lifted to
      // `free` when the imprint vouches for the WORD (signal 1) and the wide dip
      // search found a true floor dip on the failing face(s) (signal 2) — the
      // ±20ms raw edge missed it because the anchor was off. Cut faces snap to
      // the dips. Neither signal alone is trusted this far; together they are —
      // but still review-first: presented as conf=rescued, never batch-cut.
      // Same i === j restriction as the rescue above, and for the same reason:
      // multi-word runs have no single per-word imprint score to gate on.
      let cutFrom = a.start;
      let tailFrom = b.end;
      let dispStartDb = startDb;
      let dispEndDb = endDb;
      if (i === j && a.imprintOk && category === "near") {
        const dipAt = (t: TrackT | undefined, db: number | undefined) => (t != null && db != null ? { t, db } : null);
        const startDip = dipAt(a.startR, a.startDbR), endDip = dipAt(a.endR, a.endDbR);
        if (free(Math.min(startLvl, startDip?.db ?? Infinity), Math.min(endLvl, endDip?.db ?? Infinity))) {
          category = "free";
          const bits: string[] = [];
          if (startDip && startDip.db < startLvl) {
            cutFrom = startDip.t;
            dispStartDb = startDip.db;
            bits.push(`start dip ${Math.round((startDip.t - a.start) * 1000)}ms ${startDb.toFixed(0)}→${startDip.db.toFixed(0)}dB`);
          }
          if (endDip && endDip.db < endLvl) {
            tailFrom = endDip.t;
            dispEndDb = endDip.db;
            bits.push(`end dip ${Math.round((endDip.t - a.end) * 1000)}ms ${endDb.toFixed(0)}→${endDip.db.toFixed(0)}dB`);
          }
          confWhy = `two-signal upgrade: imprint ${a.imprint?.toFixed(3)} + ${bits.join(", ")}${conf !== "high" ? ` — was: ${confWhy}` : ""}`;
          conf = "rescued";
        }
      }
      const otherTalking = otherVoicedIn(others, Math.min(a.start, cutFrom), Math.max(b.end, tailFrom));
      hits.push({
        speakerId: tr.speakerId,
        name: tr.name,
        start: a.start,
        end: b.end,
        cutStart: cutFrom, // = run start, or the refined start dip on a two-signal upgrade
        // the run's tail goes with it: trailing silence to the next onset on
        // EITHER track (never into other-speaker audio), minus the lead-in.
        cutEnd: asTrack(tailEnd(tailFrom, j + 1 < ws.length ? ws[j + 1].start : Infinity, otherNextOnset(others, tailFrom), opts.tail)), // every input is this track's label time
        text: ws
          .slice(i, j + 1)
          .map((w) => w.w)
          .join(" "),
        tiles: [i, j],
        startKind: a.startKind ?? "?",
        endKind: b.endKind ?? "?",
        startDb: Number.isFinite(dispStartDb) ? dispStartDb : 99,
        endDb: Number.isFinite(dispEndDb) ? dispEndDb : 99,
        category,
        otherTalking,
        clean: category === "free" && !otherTalking,
        conf,
        confWhy,
      });
      i = j + 1;
    }
  });
  return hits.sort((a, b) => a.start - b.start);
}
