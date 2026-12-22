/**
 * Rule: tau-cut-sound (suspicion; needs per-track audio and the word labels)
 *
 * The general "this cut slices a sound" check. At every real cut in a composition, on every
 * track of the sequence the clip plays, it asks one question of the AUDIO: is the level at the
 * clip's kept edge above a limit? Nothing about words decides whether a row exists.
 *
 * The word labels (the tiler's tiling of each track) then DESCRIBE what was sliced, and that
 * picks the fix:
 *
 *   - own-off-tile  the clip's own speaker, and the cut is not on a tile boundary: it sits
 *                   inside a word tile, usually the removed neighbour's (the composition's cut
 *                   followed the alignment's word time where the tiler's differs).
 *   - own-noise     the clip's own speaker, a breath or other noise at the edge.
 *   - own-touching  the cut IS on a tile boundary, between two words spoken with no gap.
 *                   Nothing better is near: reported without a fix, at the lowest tier.
 *
 * A cut that only grazes the word the clip KEEPS is not raised at all: an own-off-tile or
 * own-touching cut whose sliced tile (`slicedAt`) is
 * the clip's own edge word, at most GRAZE inside that word's far edge. That is the word's natural
 * ending (or start) as the speaker said it; the level there is the word, not a slice of anything,
 * and a listener hears nothing (owner listening, ep 122 draft7: "company", "you" 42 ms in, "it's",
 * "this"). The removed neighbour touching it with no gap, loud as it is, does not change that (it
 * was loud at every one of those). One exception keeps the row: the OTHER track sounding within
 * REACH of the cut (≥ CUT_SOUND_DB), crosstalk at the seam, the one case of these where the owner
 * did hear something and took a spread. A cut deeper into the kept word, or inside the removed
 * neighbour's tile, or on a noise, is raised as before.
 *   - other-word / other-noise
 *                   the other speaker's word or noise, at a cut that is clean on the clip's
 *                   speaker. A spread moves it out of the cut; no move of this edge helps.
 *
 * What a row offers, each only where it applies:
 *
 *   - `moveEdge`   moving this one edge lands it in quiet on EVERY track without gaining or
 *                  losing a word: to the tile boundary, or to the nearest quiet spot, whichever
 *                  is the smaller move. Words are judged on the tiles (a move inward must not
 *                  touch the tile of the clip's own edge word; a move outward must not enter any
 *                  other word's tile). A move that takes off (or adds) only a word's tail or onset,
 *                  under SHAVE_MAX (80 ms) and under a third of the word, loses or gains nothing:
 *                  the tiles overrun the audio. Failing those, the clip's own sound gets the move
 *                  OUT to the first dip under the track's floor within 0.3 s, and failing that,
 *                  either way to the trough of the level (the lowest point within 50 ms either
 *                  side) when it is DIP_DB (15 dB) under the word at the cut; both under the same
 *                  word test.
 *   - `spreadOut`  the other speaker's sound: a spread that takes it out of the cut. The first
 *                  offer for that kind of row.
 *   - `mutes` (+ `redact`)
 *                  the other speaker's sound where no spread can be placed: silence it on their
 *                  own track (the word or noise tile, widened to the alignment word under the
 *                  cut), so the clip's clean cut stands. Only when the clip's speaker is quiet
 *                  at the cut, and never over speech the edit keeps: a word some clip of this
 *                  composition plays whole, or a word the sequence's text carries as that
 *                  speaker's (unless the other microphone has the same word, a duplicate the
 *                  sequence keeps from there). A redact is track-wide. `descript edit
 *                  redact-bleeds` applies these as a batch.
 *   - `seamGap` …  the cut sits on a narrow seam (forward-ordered, same ref, ≤ 0.5 s removed):
 *                  moving the edge out to the neighbour makes the clips contiguous and the cut
 *                  is gone (Close seam).
 *
 * This rule replaced tau-energy-cut (is the edge in the loud third of the word the alignment
 * places there), which missed every cut sitting exactly on an alignment boundary and every sliced
 * sound that is not a word. That rule's actions live here now; its name stays readable only for
 * the ignores and resolved rows stored under it (lib/lint/rule-names.ts).
 */

import { trackSpan, type TrackSpan } from "../finding-span.js";
import { asSeq, asTrack, plus, type TrackT } from "../../clock-types.js";
import { defineRule, type Issue } from "../types.js";
import type { Composition, Tau } from "../../types.js";
import { renderedDuration, tauCompStarts } from "../../coordinate-clock.js";
import { dbFromAmp, sampleAt } from "../../energy-db.js";
import { seqToTrack, trackToSeq, requireClock, trackNamesByRef } from "../../audio/track-clock.js";
import type { TrackEnergy } from "../../audio/resolve-energy.js";
import type { TileLabel } from "../../labels.js";
import { candidates, valueRange } from "../../span-index.js";
import { spreadPlanner, SpreadRefusal } from "../../spread-edits.js";

const MIN_AUDIO_TAUS = 4; // skip seed/import comps
const CONTIG = 0.02; // s — an edge this close to its neighbour's is continuous: no cut
const WIN = 0.015; // s — the kept-side window the edge level is read over (its minimum)
/** dB — an edge at or above this slices something audible. */
export const CUT_SOUND_DB = -40;
/** dB — an edge moved to here or below is in quiet. */
export const QUIET_DB = -45;
const REACH = 0.25; // s — how far an edge may move
const MIN_MOVE = 0.02; // s — below this it is not a move
const ON_TILE = 0.03; // s — a cut this close to a tile boundary is on it
const OWNER_REACH = 0.35; // s — the clip's edge word is looked for this close to the edge
const STEP = 0.01; // s — quiet-spot search step
const DIP_REACH = 0.3; // s — how far out the move to a dip under the track's floor may go
// A cut on a seam this narrow is CLOSABLE: dragging the edge out to meet its neighbour makes the
// two clips contiguous, and the cut stops existing rather than merely sounding better. Beyond it
// you are replaying real removed speech, an editorial decision rather than a repair.
const CLOSE_MAX = 0.5;
const BOUNDARY_EPS = 1e-4; // s — a time this close to a word's start or end is ON the boundary, not in the word
const CARRIED_S = 0.05; // s — the same word: start times this close on the sequence clock
const TWIN_S = 0.3; // s — a duplicate on another microphone: the same word this close
/** s — a cut at most this far inside the clip's own edge word (from the word's removed-side edge)
 *  only grazes it: the word's natural ending or start, not raised. Heard: 42 ms, inaudible. */
export const GRAZE = 0.05;
/** A move that takes off (or adds) less than this much of a word's tile, and less than SHAVE_FRAC
 *  of it, only shaves the word's tail (or onset): it is no word lost or gained. GRAZE + ON_TILE:
 *  GRAZE is how deep into a word's far edge a cut goes unheard (owner listening, 42 ms), and
 *  ON_TILE is how far a tile boundary may sit from the sound it marks (tiles follow Descript's
 *  stretched alignment and overrun the real audio by tens of ms). A move only ever lands where the
 *  level is already quiet (or deep in a dip), so the shaved stretch is the word's decay, not its
 *  body. Heard: ep 122 draft7 43:21, "down" refused for a 30 ms move in. */
export const SHAVE_MAX = GRAZE + ON_TILE;
/** …and less than this share of the word: a third leaves its loud middle untouched (the old
 *  tau-energy-cut's "loud third"), so a short word ("a", "it") is never shaved to a sliver. */
export const SHAVE_FRAC = 1 / 3;
/** dB — where no spot within reach is quiet (QUIET_DB) and no dip goes under the track's floor, the
 *  edge may go to the local minimum of the level when that is at least this far under the peak of
 *  the word at the cut: deep enough that the cut sits in the trough between sounds, not on one
 *  (an edit that is 15 dB down from the word body reads as a gap to the ear). */
export const DIP_DB = 15;
/** s — a trough is the lowest level this far either side of it: a valley between two sounds, not
 *  the first point of a word's decay that crosses DIP_DB. */
const TROUGH_W = 0.05;

/** How much of tile `l` lies inside [lo, hi] (track time). */
const overlap = (l: { start: number; end: number }, lo: number, hi: number): number => Math.max(0, Math.min(l.end, hi) - Math.max(l.start, lo));
/** Does a move over [lo, hi] only shave word tile `l` (SHAVE_MAX, SHAVE_FRAC)? */
export function shaves(l: { start: number; end: number }, lo: number, hi: number): boolean {
  const o = overlap(l, lo, hi);
  return o < SHAVE_MAX && o < SHAVE_FRAC * (l.end - l.start);
}

const mss = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;
/** A word as compared across text and labels: lower-case letters, digits and inner apostrophes
 *  ("it's" stays apart from "its"; "'Cause" in a clip's text is the tile "Cause"). */
const plain = (w: string): string => w.toLowerCase().replace(/[^a-z0-9']+/g, "").replace(/^'+|'+$/g, "");

/** The word whose span holds time t, on a list sorted by start; null when t is between words.
 *  INSIDE means strictly inside. A snapped cut sits exactly on a word's start or end, and the
 *  time reaches the rule through clock arithmetic that leaves it a few 1e-13 s either side of
 *  that boundary: read as "≥ start" it made the cut a slice of the word on one document state
 *  and a clean boundary on the next. A time on the boundary is between words. */
export function wordContaining<W extends { t: number; e: number }>(words: readonly W[], t: number): W | null {
  for (const w of words) {
    if (w.t > t - BOUNDARY_EPS) break; // sorted by start — no later word can contain t
    if (w.e > t + BOUNDARY_EPS) return w;
  }
  return null;
}

export type CutSoundWhat = "own-off-tile" | "own-noise" | "own-touching" | "other-word" | "other-noise";

export type TauCutSoundPayload = {
  compName: string;
  compTime: number;
  kind: "start" | "end";
  /** whose sound is sliced (the track the span is on) */
  speaker: string;
  /** the level at the cut */
  cutDb: number;
  category: CutSoundWhat;
  tauId: string;
  /** A plain trim of this clip's edge that lands it in quiet on every track with no word gained
   *  or lost. What /edit/trim takes, plus its size and reason. */
  moveEdge?: { tauId: string; edge: "start" | "end"; toSrcTime: number; by: number; why: string };
  /** The other speaker's word or noise at this cut, and a spread that takes it out of the cut:
   *  at a clip's START their sound goes first and the clip's speaker (and the clip's start) moves
   *  `d` later; at a clip's END the clip's speaker goes first and their sound moves `d` later,
   *  past the cut. s0/s1/overlap are what /edit/spread takes (sequence time). */
  spreadOut?: { first: string; second: string; s0: number; s1: number; overlap: number; d: number };
  /** Where no spread can be placed: silence the other speaker's sound at the cut on their own
   *  track (track time on `speaker`'s track, what /edit/redact takes). One entry, with `redact`. */
  mutes?: { speaker: string; s0: TrackT; s1: TrackT }[];
  /** A mute is on offer (the Problems panel's "bleed"; what `redact-bleeds` applies). */
  redact?: true;
  /** Present only when the seam is closable: move edge `seamEdge` of `tauId` from `seamFrom`
   *  out to `seamTo` (the clip's ref clock) and the clips meet; `seamGap` seconds play again. */
  seamGap?: number;
  seamEdge?: "start" | "end";
  seamFrom?: number;
  seamTo?: number;
  /** Why an offer that applies to this kind of row is missing: each edge-move candidate tried
   *  (`move`, own-* rows with no `moveEdge`), and why no spread / mute (other-* rows without one).
   *  Each entry starts with a code (`loud`, `text`, `gains`, `loses`, `neighbour`, `clip`, `scene`,
   *  `clock`, `reach`, `no-quiet`, `no-dip`, `no-trough`, `no-owner`, `planner`, …) and then the detail. What
   *  `descript problems show` prints to say why a row has no mechanical fix. */
  refused?: { move?: string[]; spread?: string; mute?: string };
} & TrackSpan;

/** Lowest level in [t0,t1] on a track, dB. */
function minDb(tr: TrackEnergy, t0: number, t1: number): number {
  const lo = Math.max(0, sampleAt(t0, tr.hz));
  const hi = Math.min(tr.rms.length - 1, sampleAt(t1, tr.hz));
  let m = Infinity;
  for (let i = lo; i <= hi; i++) if (tr.rms[i] < m) m = tr.rms[i];
  return dbFromAmp(m === Infinity ? 0 : m);
}

/** What a cut at track time `tCut` slices on its speaker's tiles: the non-silence tile it is in
 *  (on a boundary, the one on the side the clip plays), else one within ON_TILE of it; and
 *  whether that tile is the clip's own edge word (`edgeTok`, already `plain`). The rule's
 *  kept-word test reads this. */
export function slicedAt(T: readonly TileLabel[], tCut: number, edge: "start" | "end", edgeTok: string): { tile: TileLabel; keptWord: boolean } | undefined {
  const inside = edge === "start" ? tCut + 0.001 : tCut - 0.001;
  const tile = T.find((l) => l.start <= inside && inside < l.end && l.kind !== "silence") ?? T.find((l) => l.start - ON_TILE <= tCut && tCut < l.end + ON_TILE && l.kind !== "silence");
  return tile && { tile, keptWord: tile.kind === "word" && plain(tile.w) === edgeTok };
}

/** Does the cut only graze the clip's own kept edge word (GRAZE)? Then the level at it is the word's
 *  own ending or start, and nothing was sliced. */
export function grazesKeptWord(T: readonly TileLabel[], tCut: number, edge: "start" | "end", edgeTok: string): boolean {
  const s = slicedAt(T, tCut, edge, edgeTok);
  if (!s?.keptWord) return false;
  const depth = edge === "end" ? s.tile.end - tCut : tCut - s.tile.start; // how much of the word the cut takes off
  return depth <= GRAZE;
}

/** Highest level in [t0,t1] on a track, dB. */
function maxDb(tr: TrackEnergy, t0: number, t1: number): number {
  const lo = Math.max(0, sampleAt(t0, tr.hz));
  const hi = Math.min(tr.rms.length - 1, sampleAt(t1, tr.hz));
  let m = 0;
  for (let i = lo; i <= hi; i++) if (tr.rms[i] > m) m = tr.rms[i];
  return dbFromAmp(m);
}

const tileStart = (l: TileLabel): number => l.start;
const tileEnd = (l: TileLabel): number => l.end;
const wordT = (w: { t: number }): number => w.t;
const wordE = (w: { e: number }): number => w.e;

/** The first tile holding t (`start <= t < end`), or -1 — over an index range (lib/span-index.ts):
 *  tiles before it all end at or before t, tiles after it all start after t. */
function tileAt(L: TileLabel[], t: number): number {
  const [from] = candidates(L, "start-end", tileStart, tileEnd, t, t);
  const [, to] = valueRange(L, "start", tileStart, -Infinity, t);
  for (let k = from; k < to; k++) if (L[k].start <= t && t < L[k].end) return k;
  return -1;
}

/** Does some word's midpoint lie strictly inside (lo, hi)? A midpoint lies within its word, so
 *  only words overlapping (lo, hi) can — when every word ends at or after it starts. */
function midpointIn(words: readonly { t: number; e: number }[], lo: number, hi: number): boolean {
  const [k0, k1] = candidates(words, "t-e", wordT, wordE, lo, hi, true);
  for (let k = k0; k < k1; k++) {
    const w = words[k];
    if ((w.t + w.e) / 2 > lo && (w.t + w.e) / 2 < hi) return true;
  }
  return false;
}

/** The `refused` field, present only when it says something. */
function refused(move: string[] | undefined, spread: string | undefined, mute: string | undefined): { refused?: TauCutSoundPayload["refused"] } {
  const r: NonNullable<TauCutSoundPayload["refused"]> = {};
  if (move?.length) r.move = move;
  if (spread) r.spread = spread;
  if (mute) r.mute = mute;
  return Object.keys(r).length ? { refused: r } : {};
}

export const tauCutSoundRule = defineRule({
  name: "tau-cut-sound",
  description:
    "A cut whose edge lands on audible sound on some track (level at the edge, nothing about words), described from the word labels: the clip's own speaker off a tile boundary, a noise, two touching words, or the other speaker's sound. Carries a ready edge move when one lands in quiet with no word gained or lost. Needs per-track source audio and labels.",
  class: "suspicion",
  docReads: "per-composition", // each composition on its own (lint/reuse.ts)

  needs: ["tracks", "project", "clocks", "labels"],
  check({ doc, tracks, project, clocks, labels }) {
    const issues: Issue<"tau-cut-sound">[] = [];
    const comps: Composition[] = doc.compositions ?? [];
    const seqIds = new Set<string>(project.sequences.map((s) => s.mediaRef.id));
    const namesByRef = trackNamesByRef(project);
    const tilesOf = new Map<string, TileLabel[]>();
    const tiles = (tr: TrackEnergy): TileLabel[] => {
      let l = tilesOf.get(tr.name);
      if (!l) tilesOf.set(tr.name, (l = labels.forTrack(tr.name) ?? []));
      return l;
    };

    let planner: ReturnType<typeof spreadPlanner> | undefined;

    // ── what a mute must not silence ────────────────────────────────────────────────────
    // A mute silences a word on its TRACK, in every clip that plays it. So a word some clip of
    // this composition plays whole, with the word in its text, is one the edit keeps, wherever
    // else it gets sliced (observed: "everything" sliced by the clip before a cut and played in
    // full a minute later).
    type Played = { ref: string; s0: number; s1: number; words: Set<string> };
    let played: Played[] = [];
    const playedBy = (c: Composition): Played[] =>
      (c.timeline?.superTau?.taus ?? []).flatMap((tau) => {
        const a = tau.audioSegment;
        if (!a?.mediaRefId || !seqIds.has(a.mediaRefId) || tau.isBlocked || a.offset == null || a.duration == null) return [];
        return [{ ref: a.mediaRefId, s0: a.offset, s1: a.offset + a.duration, words: new Set((tau.text?.string ?? "").split(/\s+/).map(plain).filter(Boolean)) }];
      });
    const keptElsewhere = (tr: TrackEnergy, w: { t: TrackT; e: TrackT; w: string }, refId: string): boolean => {
      const clock = requireClock(clocks, tr.name, "tau-cut-sound");
      const q0 = trackToSeq(clock, w.t);
      const q1 = trackToSeq(clock, plus(w.e, -0.001));
      if (q0 == null || q1 == null) return false;
      const word = plain(w.w);
      return played.some((p) => p.ref === refId && p.s0 <= q0 + 0.02 && q1 <= p.s1 + 0.02 && p.words.has(word));
    };
    // A word the sequence's own text carries as this track's speaker's word is speech: the
    // sequence's full-span composition plays it, and a mute (track-wide) would take it out of the
    // sequence. Energy cannot tell it from a bleed at a cut (observed: an automatic run took the
    // first word of one speaker's sentence and a word from the middle of the other's). Unless
    // another track has the same word at the same time: then this copy is a duplicate the
    // sequence can keep from there, and a mute is what it needs.
    const seqWordsCache = new Map<string, { startTime: number; bare?: string; speaker?: { speakerId?: string } }[]>();
    const sequenceWords = (refId: string) => {
      let ws = seqWordsCache.get(refId);
      if (!ws) seqWordsCache.set(refId, (ws = project.sequences.find((s) => s.mediaRef.id === refId)?.formattedWords ?? []));
      return ws;
    };
    const carriedBySequence = (tr: TrackEnergy, others: TrackEnergy[], w: { t: TrackT; w: string }, refId: string): boolean => {
      const q = trackToSeq(requireClock(clocks, tr.name, "tau-cut-sound"), w.t);
      const word = plain(w.w);
      if (q == null || !word) return false;
      const carried = sequenceWords(refId).some((x) => x.speaker?.speakerId === tr.speakerId && Math.abs(x.startTime - q) < CARRIED_S && plain(x.bare ?? "") === word);
      if (!carried) return false;
      const twin = others.some((o) => {
        const clock = requireClock(clocks, o.name, "tau-cut-sound");
        return o.words.some((x) => {
          if (plain(x.w) !== word) return false;
          const qx = trackToSeq(clock, x.t);
          return qx != null && Math.abs(qx - q) < TWIN_S;
        });
      });
      return !twin;
    };

    for (const comp of comps) {
      const taus: Tau[] = comp.timeline?.superTau?.taus ?? [];
      if (taus.filter((t) => t.audioSegment?.mediaRefId).length < MIN_AUDIO_TAUS) continue;
      const compName = comp.name ?? "?";
      const starts = tauCompStarts(taus);
      played = playedBy(comp);

      taus.forEach((tau, i) => {
        const a = tau.audioSegment;
        // a clip on the sequence only: a clip that cites one track directly has no "other track"
        if (!a?.mediaRefId || a.offset == null || a.duration == null || !seqIds.has(a.mediaRefId)) return;
        const names = namesByRef.get(a.mediaRefId);
        const trs = (names ? tracks.filter((tr) => names.has(tr.name)) : tracks).filter((tr) => tiles(tr).length > 0);
        if (trs.length === 0) return;
        const clockOf = (tr: TrackEnergy) => requireClock(clocks, tr.name, "tau-cut-sound");
        const words = (tau.text?.string ?? "").split(/\s+/).map(plain).filter(Boolean);

        for (const edge of ["start", "end"] as const) {
          const x = edge === "start" ? a.offset : a.offset + a.duration; // the edge, sequence time
          const nb = (edge === "start" ? taus[i - 1] : taus[i + 1])?.audioSegment;
          const nbEdge = nb && nb.mediaRefId === a.mediaRefId && nb.offset != null ? (edge === "start" ? nb.offset + (nb.duration ?? 0) : nb.offset) : null;
          if (nbEdge != null && Math.abs(nbEdge - x) <= CONTIG) continue; // plays straight through
          const out = edge === "start" ? -1 : 1; // the direction that plays MORE
          const inside = edge === "start" ? 0.001 : -0.001; // a point just inside the clip
          /** a track's time at the edge moved by dx (sequence seconds) */
          const at = (tr: TrackEnergy, dx: number): TrackT | null => seqToTrack(clockOf(tr), asSeq(x + dx + inside));
          /** the level the clip's kept edge would sit at, there */
          const level = (tr: TrackEnergy, dx: number): number => {
            const t = at(tr, dx);
            if (t == null) return -Infinity; // the track's scene plays nothing here
            return edge === "start" ? minDb(tr, t, t + WIN) : minDb(tr, t - WIN, t);
          };

          const faces = trs.map((tr) => ({ tr, t: at(tr, 0), db: level(tr, 0) }));
          const loud = faces.reduce((m, f) => (f.db > m.db ? f : m));
          if (loud.db < CUT_SOUND_DB || loud.t == null) continue;

          // Whose clip edge this is: the one track with the clip's first (or last) word at it.
          const tok = edge === "start" ? words[0] : words[words.length - 1];
          // The NEAREST tile of that word: a repeated word ("it it") has two within reach, and
          // taking the far one made the near one look like a stranger's (or the reverse).
          const edgeWordOn = (f: (typeof faces)[number]): TileLabel | undefined => {
            if (f.t == null || !tok) return undefined;
            const off = (l: TileLabel) => Math.abs((edge === "start" ? l.start : l.end) - f.t!);
            let best: TileLabel | undefined;
            // only tiles whose edge is within reach can qualify: scan that index range, a hair wide
            const T = tiles(f.tr);
            const [k0, k1] = edge === "start" ? valueRange(T, "start", tileStart, f.t - OWNER_REACH - 1e-6, f.t + OWNER_REACH + 1e-6) : valueRange(T, "end", tileEnd, f.t - OWNER_REACH - 1e-6, f.t + OWNER_REACH + 1e-6);
            for (let k = k0; k < k1; k++) {
              const l = T[k];
              if (l.kind === "word" && plain(l.w) === tok && off(l) < OWNER_REACH && (!best || off(l) < off(best))) best = l;
            }
            return best;
          };
          const owners = faces.filter((f) => edgeWordOn(f));
          const owner = owners.length === 1 ? owners[0] : undefined;

          // What the loud track's tiles say sits at the cut.
          const L = tiles(loud.tr);
          const ti = tileAt(L, loud.t);
          const tile = L[ti];
          const toStart = tile ? loud.t - tile.start : Infinity, toEnd = tile ? tile.end - loud.t : Infinity;
          const onBoundary = Math.min(toStart, toEnd) <= ON_TILE;
          const across = tile ? (toStart < toEnd ? L[ti - 1] : L[ti + 1]) : undefined;
          let what: CutSoundWhat;
          if (owner && owner.tr !== loud.tr) what = tile?.kind === "word" ? "other-word" : "other-noise";
          else if (tile?.kind === "word" && !onBoundary) what = "own-off-tile";
          else if (tile?.kind === "word" && across?.kind === "word") what = "own-touching";
          else what = "own-noise";

          // Only the kept word's own ending (or start): nothing was sliced, so no row, unless the
          // other track sounds within reach of the cut (crosstalk at the seam: a spread's business).
          if ((what === "own-off-tile" || what === "own-touching") && tok && grazesKeptWord(L, loud.t, edge, tok)) {
            const crosstalk = faces.some((f) => f.tr !== loud.tr && f.t != null && maxDb(f.tr, f.t - REACH, f.t + REACH) >= CUT_SOUND_DB);
            if (!crosstalk) continue;
          }

          // A move of this edge by dx (sequence seconds; + is later): does it land in quiet on
          // every track, with no word gained or lost?
          // `reach` and `quietDb` are the move to a dip's: further, and quiet on the loud track
          // means under that track's own floor.
          // `refuse` says why not (null = it does); `ok` is the yes/no.
          const refuse = (dx: number, reach = REACH, quietDb: (tr: TrackEnergy) => number = () => QUIET_DB): string | null => {
            const by = Math.abs(dx);
            if (by < MIN_MOVE) return "tiny";
            if (by > reach) return `reach ${by.toFixed(2)} s > ${reach} s`;
            const outward = Math.sign(dx) === out;
            if (outward && nbEdge != null && Math.abs(nbEdge - x) < 1 && by > Math.abs(nbEdge - x) - CONTIG) return `neighbour (its audio ${Math.abs(nbEdge - x).toFixed(2)} s away)`; // would run into the neighbour's audio
            if (!outward && by > a.duration - 0.2) return "clip too short";
            for (const f of faces) {
              const t0 = f.t, t1 = at(f.tr, dx);
              // a track that plays nothing at the cut, at the move, or anywhere between (a muted or
              // spread-out stretch) is silent across the move: nothing of it can be sliced or gained
              if (t0 == null && t1 == null && Array.from({ length: Math.ceil(by / STEP) }, (_, k) => at(f.tr, (Math.sign(dx) * k * STEP))).every((t) => t == null)) continue;
              if (t0 == null || t1 == null) return `scene edge on ${f.tr.name} (${t0 == null && t1 == null ? "plays nothing at the cut or the move" : t0 == null ? "plays nothing at the cut" : "plays nothing at the move"})`; // a scene edge in the way: not a plain move
              if (Math.abs(t1 - t0 - dx) > 0.005) return `clock jump on ${f.tr.name}`; // the track's clock is not continuous across the move
              const lv = level(f.tr, dx);
              if (lv > quietDb(f.tr)) return `loud ${f.tr.name} ${lv.toFixed(0)} dB`;
              const lo = Math.min(t0, t1), hi = Math.max(t0, t1);
              // the alignment's words decide the composition's TEXT: a word whose middle the move
              // crosses would join or leave the clip's text
              if (midpointIn(f.tr.words, lo, hi)) {
                const w = f.tr.words.find((w) => (w.t + w.e) / 2 > lo && (w.t + w.e) / 2 < hi);
                return `text ${f.tr.name} “${w?.w ?? "?"}”`;
              }
              const own = owner?.tr === f.tr ? edgeWordOn(f) : undefined;
              const T = tiles(f.tr);
              const [k0, k1] = candidates(T, "start-end", tileStart, tileEnd, lo + 0.01, hi - 0.01); // the only tiles the test below can stop at
              for (let k = k0; k < k1; k++) {
                const l = T[k];
                if (l.kind !== "word" || l.end <= lo + 0.01 || l.start >= hi - 0.01) continue;
                // a move that takes off (or adds) only a word's tail or onset changes no word
                if (shaves(l, lo, hi)) continue;
                // outward: more of the clip's own edge word is fine, any other word is a word gained.
                if (outward) { if (l !== own) return `gains ${f.tr.name} “${l.w ?? "?"}”`; continue; }
                // inward: a tile that straddles the edge is the removed neighbour's sliver, and its
                // going is the point. The clip's own edge word, and any word that lies wholly on
                // the clip's side of the edge (kept speech, on either track), must stay.
                const keptSide = edge === "start" ? l.start >= t0 - 0.01 : l.end <= t0 + 0.01;
                if (l === own || keptSide) return `loses ${f.tr.name} “${l.w ?? "?"}”${l === own ? " (the edge word)" : ""}`;
              }
            }
            return null;
          };
          const ok = (dx: number, reach = REACH, quietDb?: (tr: TrackEnergy) => number): boolean => refuse(dx, reach, quietDb) == null;
          const moveRefused: string[] = [];
          const cands: { dx: number; why: string }[] = [];
          if (what === "own-off-tile" && tile) {
            const b = toStart < toEnd ? tile.start : tile.end; // the nearest tile boundary
            const dx = b - loud.t;
            cands.push({ dx, why: `${Math.sign(dx) === out ? "out" : "in"} to the word boundary ${Math.abs(dx).toFixed(2)} s away` });
          }
          if (what !== "other-word" && what !== "other-noise") {
            for (const dir of [1, -1]) {
              let found = false;
              for (let k = Math.ceil(MIN_MOVE / STEP); k * STEP <= REACH; k++) {
                const dx = dir * k * STEP;
                if (level(loud.tr, dx) > QUIET_DB) continue;
                cands.push({ dx, why: `${dir === out ? "out" : "in"} to the quiet ${Math.abs(dx).toFixed(2)} s away` });
                found = true;
                break;
              }
              if (!found) moveRefused.push(`no-quiet ${dir === out ? "out" : "in"}: ${loud.tr.name} never under ${QUIET_DB} dB within ${REACH} s`);
            }
          }
          let best = cands.filter((c) => ok(c.dx)).sort((p, q) => Math.abs(p.dx) - Math.abs(q.dx))[0];
          if (!best) for (const c of cands) moveRefused.push(`${c.why}: ${refuse(c.dx)}`);
          // The clip's own sound with no quiet spot in reach: OUT to the first dip under the loud
          // track's floor (its snap threshold), so the word or breath finishes. The same word test.
          if (!best && !what.startsWith("other")) {
            const i0 = sampleAt(loud.t, loud.tr.hz);
            let dip = false;
            for (let d = 1; d <= Math.round(DIP_REACH * loud.tr.hz); d++) {
              const k = i0 + out * d;
              if (k < 0 || k >= loud.tr.rms.length) break;
              if (loud.tr.rms[k] >= loud.tr.threshold) continue;
              const dx = (out * d) / loud.tr.hz;
              const floorDb = dbFromAmp(loud.tr.threshold);
              const no = refuse(dx, DIP_REACH, (tr) => (tr === loud.tr ? floorDb : QUIET_DB));
              if (no == null) best = { dx, why: `out to the dip ${Math.abs(dx).toFixed(2)} s ${edge === "start" ? "before" : "past"} the cut` };
              else moveRefused.push(`out to the dip ${Math.abs(dx).toFixed(2)} s away: ${no}`);
              dip = true;
              break;
            }
            if (!dip) moveRefused.push(`no-dip: ${loud.tr.name} never under its floor within ${DIP_REACH} s out`);
          }
          // Still nothing, and the level never gets quiet or under the floor near the cut: the trough
          // of the level, either way, when it is DIP_DB under the word at the cut (the same word test;
          // the other tracks must still be quiet there).
          if (!best && !what.startsWith("other")) {
            const body = tile && tile.kind !== "silence" ? maxDb(loud.tr, tile.start, tile.end) : maxDb(loud.tr, loud.t - 0.1, loud.t + 0.1);
            const need = body - DIP_DB;
            const troughs: { dx: number; why: string }[] = [];
            for (const dir of [out, -out]) {
              const n = Math.round(REACH / STEP);
              const lvAt = (k: number) => level(loud.tr, dir * k * STEP);
              // a trough, not a point on a decaying tail: the lowest level within TROUGH_W either
              // side (the cut itself included), and DIP_DB under the word
              const W = Math.round(TROUGH_W / STEP);
              const isTrough = (k: number) => {
                const v = lvAt(k);
                if (v > need) return false;
                for (let j = Math.max(-W, -k); j <= W; j++) if (j !== 0 && lvAt(k + j) < v) return false;
                return true;
              };
              let k = Math.ceil(MIN_MOVE / STEP);
              while (k <= n && !isTrough(k)) k++;
              if (k > n) { moveRefused.push(`no-trough ${dir === out ? "out" : "in"}: ${loud.tr.name} never dips ${DIP_DB} dB under the word (${body.toFixed(0)} dB) within ${REACH} s`); continue; }
              const dx = dir * k * STEP;
              const lv = level(loud.tr, dx);
              const why = `${dir === out ? "out" : "in"} to the trough ${Math.abs(dx).toFixed(2)} s away (${(body - lv).toFixed(0)} dB under the word)`;
              const no = refuse(dx, REACH, (tr) => (tr === loud.tr ? need : QUIET_DB));
              if (no == null) troughs.push({ dx, why });
              else moveRefused.push(`${why}: ${no}`);
            }
            best = troughs.sort((p, q) => Math.abs(p.dx) - Math.abs(q.dx))[0];
          }
          // the same instant on the clip's own clock, checked through the loud track's clock
          const toSeq = best ? trackToSeq(clockOf(loud.tr), asTrack(loud.t + best.dx)) : null;

          // The other speaker's sound: a spread parts the two. Offered only when the planner can
          // place it, it costs at most a second, and their track is quiet where the cut then sits.
          let spreadOut: TauCutSoundPayload["spreadOut"];
          let spreadRefused: string | undefined;
          if (what.startsWith("other")) spreadRefused = !owner ? "no-owner: the clip's edge word is on no single track" : !tile || (tile.kind !== "word" && tile.kind !== "noise") ? "no-tile: no word or noise tile at the cut" : trs.length !== 2 ? `tracks: ${trs.length}, not 2` : undefined;
          if ((what === "other-word" || what === "other-noise") && owner && tile && (tile.kind === "word" || tile.kind === "noise") && trs.length === 2) {
            const oc = clockOf(loud.tr);
            const q0 = trackToSeq(oc, tile.start);
            const q1 = trackToSeq(oc, asTrack(tile.end - 0.001));
            if (q0 != null && q1 != null) {
              const first = edge === "start" ? loud.tr.name : owner.tr.name;
              const second = edge === "start" ? owner.tr.name : loud.tr.name;
              const spec = { first, second, s0: q0, s1: plus(q1, 0.05), overlap: Math.max(0.02, edge === "start" ? q1 - x : x - q0) };
              try {
                planner ??= spreadPlanner(project);
                const plan = planner.plan(spec);
                // where the cut sits on THEIR track once the spread is in: `d` further into their
                // sound's far side (a start follows its speaker later; an end stays and they move on)
                const tNew = edge === "start" ? loud.t + plan.d : loud.t - plan.d;
                const clear = edge === "start" ? tNew >= tile.end - 0.01 && minDb(loud.tr, tNew, tNew + WIN) <= QUIET_DB : tNew <= tile.start + 0.01 && minDb(loud.tr, tNew - WIN, tNew) <= QUIET_DB;
                const inTurn = edge === "start" ? plan.pSecond <= x + 0.05 && x <= plan.pFirst : plan.pSecond <= x && x <= plan.pFirst + 0.3;
                // The planner clears word against word. A laugh or a breath is no word to it, so
                // check sounds too: nothing of the moved speaker's (word, or a noise long enough
                // to hear) may land on the staying speaker's sound that plays before the gap.
                const firstTr = edge === "start" ? loud.tr : owner.tr, secondTr = edge === "start" ? owner.tr : loud.tr;
                const sounds = (tr: TrackEnergy, lo: number, hi: number) => {
                  const c = clockOf(tr), out: { s0: number; s1: number }[] = [];
                  for (const l of tiles(tr)) {
                    if (l.kind === "silence" || (l.kind === "noise" && l.end - l.start < 0.15)) continue;
                    const s0 = trackToSeq(c, l.start), s1 = trackToSeq(c, asTrack(l.end - 0.001));
                    if (s0 != null && s1 != null && s1 > lo && s0 < hi) out.push({ s0, s1 });
                  }
                  return out;
                };
                const stay = sounds(firstTr, plan.pSecond - 1, plan.pFirst).filter((b) => b.s0 < plan.pFirst);
                const lands = sounds(secondTr, plan.pSecond, plan.pFirst + 1).some((m) => m.s0 >= plan.pSecond - 0.01 && stay.some((b) => Math.min(m.s1 + plan.d, b.s1) - Math.max(m.s0 + plan.d, b.s0) >= 0.1));
                if (clear && inTurn && !lands && plan.d <= 1 && a.duration >= plan.d + 0.2) spreadOut = { ...spec, d: plan.d };
                else
                  spreadRefused = !clear
                    ? `not-clear: ${loud.tr.name} is not quiet at the cut once spread (+${plan.d.toFixed(2)} s)`
                    : !inTurn
                      ? `not-in-turn: the cut is outside the parted turn (${plan.pSecond.toFixed(2)}–${plan.pFirst.toFixed(2)})`
                      : lands
                        ? "lands: the moved speaker's sound would land on the other's"
                        : plan.d > 1
                          ? `too-far: +${plan.d.toFixed(2)} s`
                          : `clip-short: the clip is ${a.duration.toFixed(2)} s, the spread ${plan.d.toFixed(2)} s`;
              } catch (e) {
                if (!(e instanceof SpreadRefusal)) throw e; // no spread can be placed here; anything else is a real failure
                spreadRefused = `planner: ${e.message.replace(/^spread: /, "")}`;
              }
            } else spreadRefused = "clock: their tile is not in the sequence";
          }

          // No spread: silence their sound on their own track, so the clip's clean cut stands.
          // Only where the clip's speaker IS clean at the cut, and never over speech the edit keeps.
          let mute: { speaker: string; s0: TrackT; s1: TrackT } | undefined;
          let muteRefused: string | undefined;
          if (!spreadOut && what.startsWith("other")) muteRefused = !owner ? "no-owner" : owner.db >= CUT_SOUND_DB ? `own-loud: ${owner.tr.name} is ${owner.db.toFixed(0)} dB at the cut too` : !tile || (tile.kind !== "word" && tile.kind !== "noise") ? "no-tile" : undefined;
          if (!spreadOut && what.startsWith("other") && owner && owner.db < CUT_SOUND_DB && tile && (tile.kind === "word" || tile.kind === "noise")) {
            // the tile, widened to the alignment word under the cut: silencing the whole word drops
            // it from the track's words, so nothing of it is left to slice
            const aw = wordContaining(loud.tr.words, loud.t);
            // …clamped to the stretch of their track that plays at the cut: past it the track is
            // already silent (a spacer or cut), and a redact acts within one clip, so a span
            // reaching across a gap is refused outright
            const seg = clockOf(loud.tr).find((s) => loud.t! >= s.srcStart - 1e-6 && loud.t! < s.srcEnd);
            const s0 = asTrack(Math.max(seg?.srcStart ?? -Infinity, Math.min(tile.start, aw?.t ?? Infinity)));
            const s1 = asTrack(Math.min(seg?.srcEnd ?? Infinity, Math.max(tile.end, aw?.e ?? -Infinity)));
            const others = trs.filter((tr) => tr !== loud.tr);
            const ref = a.mediaRefId;
            const speech = loud.tr.words.some(
              (w) => (w.t + w.e) / 2 > s0 && (w.t + w.e) / 2 < s1 && (keptElsewhere(loud.tr, w, ref) || carriedBySequence(loud.tr, others, w, ref)),
            );
            if (!speech) mute = { speaker: loud.tr.name, s0, s1 };
            else muteRefused = `speech: ${loud.tr.name}'s “${loud.tr.words.find((w) => (w.t + w.e) / 2 > s0 && (w.t + w.e) / 2 < s1)?.w ?? "?"}” there is kept speech (played whole by a clip, or the sequence's text)`;
          }

          // The seam, when it is closable: the neighbour plays the same ref, forward-ordered, with
          // at most CLOSE_MAX of removed material between (a backward jump is a reorder, not a gap).
          const gap = nbEdge == null ? null : edge === "start" ? x - nbEdge : nbEdge - x;
          const closable = gap != null && gap >= 0 && gap <= CLOSE_MAX;

          const compTime = edge === "start" ? starts[i] : starts[i] + renderedDuration(a);
          const whose = what.startsWith("other") ? `${loud.tr.name} (the other speaker)` : loud.tr.name;
          const whatStr: Record<CutSoundWhat, string> = {
            "own-off-tile": `inside “${tile?.w ?? "?"}”, ${(Math.min(toStart, toEnd) * 1000).toFixed(0)} ms off the word boundary`,
            "own-noise": "a breath or noise",
            "own-touching": `between “${toStart < toEnd ? across?.w : tile?.w}” and “${toStart < toEnd ? tile?.w : across?.w}”, spoken with no gap`,
            "other-word": `their word “${tile?.w ?? "?"}”`,
            "other-noise": "their breath or noise",
          };
          issues.push({
            rule: "tau-cut-sound",
            severity: "warn",
            message: `${mss(compTime)}: ${edge === "end" ? "Before" : "After"} the cut, ${whose} (${loud.db.toFixed(0)}dB) — ${whatStr[what]}${best ? `; move ${best.why}` : ""}${spreadOut ? `; spread ${spreadOut.first} first (+${spreadOut.d.toFixed(1)} s)` : ""}${mute ? `; mute ${mute.speaker} (${(mute.s1 - mute.s0).toFixed(2)} s)` : ""}${closable ? `; seam closable (${gap.toFixed(2)} s)` : ""}`,
            location: `composition "${compName}"`,
            fixable: false, // suspicion: a person approves the move
            data: {
              compName,
              compTime,
              kind: edge,
              speaker: loud.tr.name,
              cutDb: loud.db,
              category: what,
              tauId: tau.id,
              ...(best && toSeq != null ? { moveEdge: { tauId: tau.id, edge, toSrcTime: x + best.dx, by: Math.abs(best.dx), why: best.why } } : {}),
              ...(spreadOut ? { spreadOut } : {}),
              ...(mute ? { mutes: [mute], redact: true as const } : {}),
              ...(closable ? { seamGap: gap, seamEdge: edge, seamFrom: x, seamTo: nbEdge! } : {}),
              ...(refused(!best && !what.startsWith("other") ? moveRefused : undefined, spreadOut ? undefined : spreadRefused, mute || spreadOut ? undefined : muteRefused)),
              ...trackSpan(asTrack(loud.t - 0.02), asTrack(loud.t + 0.02)), // the sliced instant on that speaker's own track: it never moves
            },
          });
        }
      });
    }
    return issues;
  },
});
