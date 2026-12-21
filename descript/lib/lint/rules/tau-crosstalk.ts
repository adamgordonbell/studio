/**
 * Rules: tau-crosstalk + tau-continuer (both suspicion; need per-track audio)
 *
 * BOTH speakers voiced at once inside kept audio — genuine simultaneous speech
 * surviving into the composition. Distinct from redact-bleeds (crosstalk bleeding
 * over the OTHER track's cut) and from alignment-suspect-gap (alignment holes):
 * this audits the mixed output directly for talk-over, however it got there.
 *
 * Detection is the RMS both-voiced scan (unchanged, "working well"): both tracks
 * above the loud floor, spans merged across small holes. The DECISION on each span
 * is turn-based (2026-12-03, projects/episode-rehab/crosstalk-classes.md): what
 * happens to the floor around the overlap, not how many words the interloper said.
 * `classifyTurn` sorts every admitted span into
 *
 *   - FLOOR-SWITCH — the interloper keeps talking past the overlap (takeover, or
 *     both-continue when the holder presses on too), or the "interloper" is really
 *     the outgoing speaker finishing while the other came in early
 *     (finishing-speaker). Two real turns collided ⇒ tau-crosstalk.
 *   - YIELD — the interloper stops and the holder breaks off (≥0.4s pause) within
 *     0.6s: space was given, the spread lands in it ⇒ tau-crosstalk.
 *   - INTERJECTION — the interloper stops and the holder talks straight on. That is
 *     a continuer by definition, whatever its words (reaction, laugh, aborted
 *     fragment) ⇒ tau-continuer, left for a listen-through in FST.
 *
 * So a floor switch is never a continuer: a one-word "Now" that starts "Now okay so
 * the paper has…" is a turn start, not a backchannel to redact. Both rows carry
 * `turn` (+ `turnSub` for floor switches) in their data and message, and the same
 * toolkit (per-speaker redacts + priced spreads). The spread batch acts only on the
 * crosstalk rows and picks the turn-consistent direction (spread-crosstalk-edits.ts).
 * Words only gate ADMISSION (`admitSpan`: a span between the two duration floors needs
 * a real in-footprint word); they never decide the class.
 *
 * The floor-holder (who is talked over) vs interloper (who talks over) is decided
 * by which speaker has more voiced word-mass in a WIDE window around the span; the
 * word count is bleed-guarded (a word counts only if its OWN track clears its
 * noise floor there, rejecting a phantom word riding on the other's bleed).
 *
 * Both suspicions: whether a talk-over is charming or messy is editorial — listen
 * first; never auto-fix.
 */

import { seqSpan, type SeqSpan } from "../finding-span.js";
import { asTrack, earlier, later, plus, type TrackT, asSeq } from "../../clock-types.js";
import { defineRule, type Issue } from "../types.js";
import type { LintInputs } from "../inputs.js";
import type { Composition, Tau } from "../../types.js";
import type { TrackEnergy } from "../../audio/resolve-energy.js";
import { tauCompStarts } from "../../coordinate-clock.js";
import { meanDb, meanAmp } from "../../energy-db.js";
import { NOTCH_LOUD_DB } from "../../notch-gate.js";
import { trackToSeq, seqWindowToSrcIndex, requireClock, DIRECT_CLOCK, trackNamesByRef, requireSeqSpanToTrack } from "../../audio/track-clock.js";
import { spreadPlanner } from "../../spread-edits.js";

const MIN_AUDIO_TAUS = 4; // skip seed/import comps
const WHOLE_SEQUENCE_MIN = 60; // seconds: one clip this long on a sequence is its full-length comp, not a seed
// Scan granularity: the energy envelope's own resolution (HIGH_RES_HZ = 100), so there is
// nothing between two sample points to miss. The points sit on an ABSOLUTE grid (multiples
// of STEP on the clip's source clock), never counted from where a clip happens to start:
// a span's measured length must not depend on clip boundaries or on the sequence's total
// length, or a borderline overlap is found on one run and not the next (silence added by a
// spread an hour away used to move every scan point; spread shifts are whole TRACK_GRID
// steps, so they keep this grid where it was).
const STEP = 0.01;
const WIN = 0.03; // s — voicing window each side of the sample point
const HOLE = 0.25; // s — spans closer than this merge into one event
const MIN_REPORT = 0.25; // s — crosstalk / energy-only floor: shorter spans are noise-grade
// Lower floor for the continuer path only. A backchannel's BOTH-VOICED overlap
// footprint is shorter than the interloper's own burst — the old batch
// remove-continuers accepted 0.05–0.8s bursts measured on the interloper's own
// track, but the both-voiced intersection (both above the loud floor at once) runs
// p50 0.10 / p90 0.20s on a real episode. So 0.10, not 0.05: a span in [0.10, 0.25) surfaces
// only as a continuer, and only when the interloper actually says a guarded word
// (a real "yeah", not a bleed flicker).
const CONTINUER_MIN_REPORT = 0.1;
const FLOOR_MARGIN = 1.0; // s — window each side used to decide who holds the floor

const mss = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;

/**
 * Two-floor admission: does a both-voiced span surface as a row at all? At or above
 * MIN_REPORT, always. Between CONTINUER_MIN_REPORT and MIN_REPORT, only when the
 * interloper says at least one guarded word INSIDE the footprint (a real utterance, not
 * a bleed flicker). Below CONTINUER_MIN_REPORT, never. Which row class an admitted span
 * becomes is the turn's call (classifyTurn → turnRowClass), not the word count's.
 */
export function admitSpan(footprintWords: number, durationS: number): boolean {
  if (durationS < CONTINUER_MIN_REPORT) return false;
  return durationS >= MIN_REPORT || footprintWords >= 1;
}

// ── Turn shape (crosstalk-classes.md: thresholds read off one interview's iExt × H-pause
//    cross-tab, where the 432 rows bunch into three corners) ──
/** s — interloper words this close continue the same turn (chains "Yeah … so the paper has"). */
export const TURN_CHAIN_GAP = 0.7;
/** s — words within this gap belong to the same spoken utterance (the run `lead` is measured
 *  from; tighter than TURN_CHAIN_GAP, so "…right." 0.6s before a "yeah" is not its run). */
export const RUN_GAP = 0.3;
/** s — the first stretch past the overlap end is left out of the holder's
 *  voiced-during-extension measure: it is the holder's overlapped word ringing out, not
 *  them carrying on. classifyTurn shortens the extension by the same amount. */
const EXT_SETTLE = 0.2;
/** s — interloper speech this far past the overlap end ⇒ they kept the floor. */
export const TAKEOVER_EXT = 0.7;
/** s — interloper run started this long before the overlap ⇒ they're the outgoing speaker. */
export const FINISHING_LEAD = 1.0;
/** s — a holder silence this long = space given… */
export const HOLDER_PAUSE = 0.4;
/** s — …when it starts within this long after the overlap end. */
export const YIELD_WITHIN = 0.6;
/** s — how far past the overlap the holder-pause search looks. */
const PAUSE_SEARCH = 6;
/** s — a word on both tracks this close together is the same word said twice (or bleed). */
const ECHO_WINDOW = 0.35;
/** s — slack on the holder-word prefilter for the echo test (holder source clock): the
 *  overlap is widened by this plus ~1s per interloper run word (how far the run can reach
 *  past the overlap), so cuts between sequence and source can't push a matching holder word
 *  out of the candidate set. The exact ±ECHO_WINDOW test then runs on the sequence clock. */
const ECHO_SLACK = 4;
/** Holder voiced for less than this fraction of the interloper's extension ⇒ the holder gave way. */
const GIVE_WAY_FRAC = 0.4;

export type Turn = "floor-switch" | "yield" | "interjection";
/** Floor-switch subtypes. takeover: the interloper takes the floor and the holder gives
 *  way. both-continue: both keep talking (contested). finishing-speaker: the "interloper"
 *  had the floor and is finishing while the other came in early — the rule's
 *  holder/interloper labels read BACKWARDS for these (the incoming speaker has more
 *  word-mass in the window). */
export type TurnSub = "takeover" | "both-continue" | "finishing-speaker";

export interface TurnFeatures {
  /** s0 minus the start of the interloper's utterance run (s). */
  lead: number;
  /** How far the interloper's speech continues past the overlap end, chaining words
   *  across gaps ≤ TURN_CHAIN_GAP (s; negative when their run ended inside the overlap). */
  iExt: number;
  /** Time from the overlap end to the holder's first ≥HOLDER_PAUSE unvoiced stretch;
   *  null when there's none within PAUSE_SEARCH. */
  holderPause: number | null;
  /** Seconds the holder is voiced during [s1+EXT_SETTLE, s1+iExt] — the both-continue signal. */
  holderVoicedDuringExt: number;
}

/**
 * The turn category of one overlap, from its four features. Pure — the thresholds
 * are testable without audio. Order matters (crosstalk-classes.md § Categories):
 * a long interloper extension is a floor switch whatever the holder does; a long lead
 * is the outgoing speaker finishing; otherwise the holder's next pause decides between
 * space given (yield) and talked straight on (interjection).
 */
export function classifyTurn(f: TurnFeatures): { turn: Turn; sub?: TurnSub } {
  const holderQuiet = f.holderPause != null && f.holderPause < YIELD_WITHIN;
  if (f.iExt >= TAKEOVER_EXT) {
    const span = Math.max(f.iExt - EXT_SETTLE, 0.01);
    if (holderQuiet || f.holderVoicedDuringExt < GIVE_WAY_FRAC * span) return { turn: "floor-switch", sub: "takeover" };
    return { turn: "floor-switch", sub: "both-continue" };
  }
  if (f.lead >= FINISHING_LEAD) return { turn: "floor-switch", sub: "finishing-speaker" };
  if (holderQuiet) return { turn: "yield" };
  return { turn: "interjection" };
}

/** The row class a turn maps to: two real turns colliding (floor switch) or space given
 *  (yield) are crosstalk — spreadable; an interjection the holder talked straight over
 *  is a continuer, whatever its words. */
export function turnRowClass(turn: Turn): "crosstalk" | "continuer" {
  return turn === "interjection" ? "continuer" : "crosstalk";
}

/** The spread direction the turn implies: the speaker who holds / finishes the floor
 *  plays first, the one coming in moves after. For takeover, both-continue and yield
 *  that's first = holder, second = interloper; for finishing-speaker the rule's
 *  "interloper" is the outgoing speaker, so it reverses (the early starter waits). */
export function turnDirection(sub: TurnSub | undefined, holder: string, interloper: string): { first: string; second: string } {
  return sub === "finishing-speaker" ? { first: interloper, second: holder } : { first: holder, second: interloper };
}

/** Count a track's words overlapping [s0,s1] (source time) that clear the bleed
 *  guard: the word's own-track RMS must exceed the track's noise floor, so a
 *  hallucinated word sitting on the OTHER speaker's bleed (quiet on this track)
 *  does not count. Words are sorted by start, so we break past the window. */
export function guardedWordCount(tr: TrackEnergy, s0: TrackT, s1: TrackT): number {
  let n = 0;
  for (const w of tr.words) {
    if (w.t >= s1) break;
    if (w.e > s0 && clearsGuard(tr, w.t, w.e)) n++;
  }
  return n;
}

/** Same bleed guard, but summing each guarded word's overlap with [s0,s1] — the
 *  "how much is this speaker actually talking here" mass used to pick the floor
 *  holder (more mass = holds the floor; the other is the interloper). */
export function guardedWordMass(tr: TrackEnergy, s0: TrackT, s1: TrackT): number {
  let m = 0;
  for (const w of tr.words) {
    if (w.t >= s1) break;
    if (w.e > s0 && clearsGuard(tr, w.t, w.e)) m += Math.min(w.e, s1) - Math.max(w.t, s0);
  }
  return m;
}

/** The guarded words a track speaks inside [s0,s1], as text (for the row label). */
function guardedWordText(tr: TrackEnergy, s0: TrackT, s1: TrackT): string {
  return guardedRun(tr, s0, s1).words.map((w) => w.w).join(" ").trim();
}

const TAIL_STEP = 0.05; // s — granularity of the redact energy-tail extension
const TAIL_MAX = 0.4; // s — how far a redact end may chase trailing energy past the last word

/** The bleed guard: a word counts as this track's own speech only when its own-track RMS
 *  clears the track's noise floor (`threshold`), so a hallucinated word riding on the
 *  OTHER speaker's bleed is rejected. Shared with remove-continuers. */
export function clearsGuard(tr: { rms: Float64Array; hz: number; threshold: number }, t0: TrackT, t1: TrackT): boolean {
  return meanAmp(tr, t0, t1) > tr.threshold;
}

const guardedCache = new WeakMap<TrackEnergy, TrackEnergy["words"]>();
/** A track's bleed-guarded words (clearsGuard), memoized per track. */
function guardedWords(tr: TrackEnergy): TrackEnergy["words"] {
  let gw = guardedCache.get(tr);
  if (!gw) {
    gw = tr.words.filter((w) => clearsGuard(tr, w.t, w.e));
    guardedCache.set(tr, gw);
  }
  return gw;
}

/** Index range [lo, hi] of the utterance run in sorted words `ws`: seeded by every word
 *  intersecting [s0,s1], extended both ways across gaps ≤ RUN_GAP. Null when no word
 *  seeds it. Pure — shared with remove-continuers' isTurnBurst. */
export function runBounds(ws: readonly { t: number; e: number }[], s0: number, s1: number): [number, number] | null {
  let lo = -1, hi = -1;
  for (let i = 0; i < ws.length; i++) {
    if (ws[i].t >= s1) break;
    if (ws[i].e > s0) { if (lo < 0) lo = i; hi = i; }
  }
  if (lo < 0) return null;
  while (lo > 0 && ws[lo].t - ws[lo - 1].e <= RUN_GAP) lo--;
  while (hi < ws.length - 1 && ws[hi + 1].t - ws[hi].e <= RUN_GAP) hi++;
  return [lo, hi];
}

/**
 * The reach of one speaker's turn around [s0,s1] (source clock) — the `lead` and `iExt`
 * inputs to classifyTurn. `start` is the start of their utterance run (runBounds); `end`
 * is how far they carry on past it, chaining words across gaps ≤ TURN_CHAIN_GAP. `ws` must
 * already be bleed-guarded and sorted. `map` puts word times on the clock the gaps are
 * measured on (the sequence clock in the lint; identity elsewhere) — a word it maps to null
 * (cut) is skipped; `clk` is [s0,s1] on that clock, the defaults when there is no run.
 * Pure — the lint and remove-continuers' isTurnBurst both measure turns with it.
 */
export function turnReach<W extends number, O extends number = W>(
  ws: readonly { t: W; e: W }[],
  s0: W,
  s1: W,
  map: (t: W) => O | null = (t) => t as unknown as O, // no map: measured on the words' own clock
  clk: { s0: O; s1: O } = { s0, s1 } as unknown as { s0: O; s1: O },
): { start: O; end: O } {
  const b = runBounds(ws, s0, s1);
  const start = b ? (map(ws[b[0]].t) ?? clk.s0) : clk.s0;
  const re = b ? (map(ws[b[1]].e) ?? clk.s1) : clk.s1;
  const srcFrom = b ? ws[b[1]].e : s1;
  let end = re;
  for (const w of ws) {
    if (w.t < srcFrom - 1e-6) continue;
    const t = map(w.t);
    const e = map(w.e);
    if (t == null || e == null || t < re - 1e-6) continue;
    if (t - end > TURN_CHAIN_GAP) break;
    end = (e > end ? e : end);
  }
  return { start, end };
}

/**
 * The interloper's UTTERANCE around a both-voiced footprint: the contiguous run of
 * guarded words seeded by any guarded word intersecting [s0,s1] and extended out
 * both ways across gaps ≤ RUN_GAP. This is the fix for footprint-only undercounting
 * — "A" inside the overlap is really "And…", "Different stuff" is the visible head
 * of a longer clause. Guarded throughout (bleed words never seed or extend a run),
 * so the count reflects real speech, not the other speaker's spill.
 */
function guardedRun(tr: TrackEnergy, s0: TrackT, s1: TrackT): { words: TrackEnergy["words"] } {
  const gw = guardedWords(tr);
  const b = runBounds(gw, s0, s1);
  return { words: b ? gw.slice(b[0], b[1] + 1) : [] };
}

/** Count of guarded words in the interloper's contiguous utterance run (see
 *  guardedRun) — the row's word evidence (`runWords`) and the batch's no-words guard. */
export function guardedRunCount(tr: TrackEnergy, s0: TrackT, s1: TrackT): number {
  return guardedRun(tr, s0, s1).words.length;
}

/**
 * The redact span for one track over a both-voiced footprint [st0,st1] (this track's
 * source clock). Always widened to the boundaries of every word overlapping the
 * footprint (a bare-span redact would chop mid-word). With `fullRun` — the
 * INTERLOPER's mute — widened further to their whole utterance run: the phrase being
 * knocked out, not just its slice inside the footprint, since a footprint-sized mute
 * leaves the rest of the phrase behind. Both ends then chase remaining energy in
 * TAIL_STEP hops (STT word times undershoot breath/decay tails, which otherwise
 * survive the redact as an audible blip); the chase stops at silence, so it cannot
 * eat the next utterance.
 */
export function muteSpan(
  tr: TrackEnergy,
  st0: TrackT,
  st1: TrackT,
  fullRun: boolean,
): { s0: TrackT; s1: TrackT } {
  let m0 = st0,
    m1 = st1;
  for (const w of tr.words) {
    if (w.t >= st1) break;
    if (w.e > st0) {
      m0 = earlier(m0, w.t);
      m1 = later(m1, w.e);
    }
  }
  if (fullRun) {
    for (const w of guardedRun(tr, st0, st1).words) {
      m0 = earlier(m0, w.t);
      m1 = later(m1, w.e);
    }
  }
  let ext = 0;
  while (ext < TAIL_MAX && meanAmp(tr, plus(m1, ext), plus(m1, ext + TAIL_STEP)) > tr.threshold) ext += TAIL_STEP;
  m1 = plus(m1, ext);
  ext = 0;
  while (ext < TAIL_MAX && meanAmp(tr, plus(m0, -ext - TAIL_STEP), plus(m0, -ext)) > tr.threshold) ext += TAIL_STEP;
  m0 = plus(m0, -ext);
  return { s0: m0, s1: m1 };
}

/** What both crosstalk rows carry: the overlap span (sequence clock), who holds the floor,
 *  the turn call, and the toolkit (per-speaker mutes on each track's own clock + spreads). */
type CrosstalkRowPayload = {
  compName: string;
  compTime: number;
  compTimeEnd: number;
  interloper: string;
  holder: string;
  text: string;
  runWords: number;
  db: number;
  turn: Turn;
  turnSub?: TurnSub;
  doubled?: boolean;
  turnFeatures: { lead: number; iExt: number; holderPause: number | null; holderVoicedDuringExt: number };
  mutes: { speaker: string; s0: TrackT; s1: TrackT }[];
  spreads: { first: string; second: string; d: number }[];
} & SeqSpan;
export type TauCrosstalkPayload = CrosstalkRowPayload & { speaker: "both" };
/** A continuer names the interloper as its speaker. */
export type TauContinuerPayload = CrosstalkRowPayload & { speaker: string };

interface Detection {
  crosstalk: Issue<"tau-crosstalk">[];
  continuers: Issue<"tau-continuer">[];
}

// One detection pass feeds both rules. runLint calls each rule's check() with the
// same doc+tracks references in one pass, so memoize on those to avoid scanning
// the whole project twice. The sequence scope is part of the key: over sequence twins
// the same doc is checked once per twin (lint/inputs.ts lintPlan), each with its own tracks.
const memo = new WeakMap<object, { tracks: unknown; scope: unknown; det: Detection }>();

type DetectInputs = LintInputs<"tracks" | "project" | "clocks">;

function detect(inp: DetectInputs): Detection {
  const cached = memo.get(inp.doc);
  const scope = inp.project.scope;
  if (cached && cached.tracks === inp.tracks && cached.scope === scope) return cached.det;
  const det = computeDetection(inp);
  memo.set(inp.doc, { tracks: inp.tracks, scope, det });
  return det;
}

function computeDetection(inp: DetectInputs): Detection {
  const { doc, tracks } = inp;
  const crosstalk: Issue<"tau-crosstalk">[] = [];
  const continuers: Issue<"tau-continuer">[] = [];
  if (tracks.length < 2) return { crosstalk, continuers };
  const comps: Composition[] = doc.compositions ?? [];

  // Comp clip offsets are SEQUENCE-timeline times, not raw source times — a
  // redact spacer is silent and an edit can SHIFT a clip, so the two clocks
  // diverge (see lib/audio/track-clock.ts). Translate every read through the
  // track's scene; per-track reads happen at the mapped source time.
  const { project, clocks } = inp;
  const seqIds = new Set<string>(project.sequences.map((s) => s.mediaRef.id));
  const planner = spreadPlanner(project);
  // A clip is scanned only against the tracks of the sequence it plays from: each sequence
  // has its own clock, so another sequence's track read at the same seconds is unrelated
  // audio. On a real episode (interview host+guest + solo narration) "every track voiced" over
  // all three suppressed every real interview crosstalk, and every row it did produce paired
  // an interview speaker with the narrator. Unknown ref → all tracks (the old behaviour);
  // single-sequence projects map every ref to the same tracks: no change.
  const namesByRef = trackNamesByRef(project);
  const tracksByRef = new Map<string, TrackEnergy[]>();
  const tracksFor = (refId: string): TrackEnergy[] => {
    let ts = tracksByRef.get(refId);
    if (!ts) {
      const names = namesByRef.get(refId);
      ts = names ? tracks.filter((tr) => names.has(tr.name)) : tracks;
      tracksByRef.set(refId, ts);
    }
    return ts;
  };

  // Window-mapped, not point-mapped: the whole ±WIN read must come from PLAYED
  // material (a point map leaks into a redact gap's silenced-but-raw-loud span).
  // One window index per track clock: the scan below asks for millions of windows.
  const windowIndex = new Map<TrackEnergy["name"], ReturnType<typeof seqWindowToSrcIndex>>();
  const windowOf = (name: TrackEnergy["name"]) => {
    let f = windowIndex.get(name);
    if (!f) windowIndex.set(name, (f = seqWindowToSrcIndex(requireClock(clocks, name, "tau-crosstalk"))));
    return f;
  };
  const voicedAt = (tr: TrackEnergy, t: number, seqClock: boolean) => {
    const w = seqClock
      ? windowOf(tr.name)(asSeq(t - WIN), asSeq(t + WIN))
      : { s0: asTrack(t - WIN), s1: asTrack(t + WIN) }; // the clip cites a track ref directly: its offsets are track time
    return w != null && meanDb(tr, w.s0, w.s1) > NOTCH_LOUD_DB;
  };

  // Per-speaker redact span on the track's OWN source clock; widening semantics
  // (whole words, interloper's full run, energy tails) live in muteSpan. Whole-word
  // redaction drops the words from formattedWords, so re-lint clears the finding.
  const buildMute = (tr: TrackEnergy, seqClock: boolean, s: number, e: number, fullRun: boolean) => {
    const segs = seqClock ? requireClock(clocks, tr.name, "tau-crosstalk mutes") : DIRECT_CLOCK;
    const { t0: st0, t1: st1 } = requireSeqSpanToTrack(segs, asSeq(s), asSeq(e), `tau-crosstalk mutes (${tr.name})`);
    return { speaker: tr.name, ...muteSpan(tr, st0, st1, fullRun) };
  };

  const spreadOffers = (spanTracks: TrackEnergy[], seqClock: boolean, s0: number, s1: number) => {
    const spreads: { first: string; second: string; d: number }[] = [];
    if (seqClock && spanTracks.length === 2) {
      const names = spanTracks.map((tr) => tr.name);
      for (const [first, second] of [names, [...names].reverse()]) {
        try {
          const plan = planner.plan({ first, second, s0: asSeq(s0), s1: asSeq(s1) }); // seqClock (checked above): the span is a sequence time
          spreads.push({ first, second, d: plan.d });
        } catch {
          // no viable plan in this direction — offer only the other
        }
      }
    }
    return spreads;
  };

  // The four turn features for one span, all on the SEQUENCE clock (what the listener
  // hears): interloper words map trackToSeq one by one (a cut word maps to null and is
  // skipped); holder voicing reads through voicedAt (window-mapped, so a redact gap in
  // the holder's following speech reads as the pause it now is).
  const turnFeatures = (inter: TrackEnergy, holder: TrackEnergy, seqClock: boolean, s0: number, s1: number): TurnFeatures => {
    const iSegs = seqClock ? requireClock(clocks, inter.name, "tau-crosstalk turn") : DIRECT_CLOCK;
    const toSeq = (t: TrackT) => trackToSeq(iSegs, t);
    const { t0: st0, t1: st1 } = requireSeqSpanToTrack(iSegs, asSeq(s0), asSeq(s1), `tau-crosstalk turn (${inter.name})`);
    const { start: rs, end: ext } = turnReach(guardedWords(inter), st0, st1, toSeq, { s0: asSeq(s0), s1: asSeq(s1) });
    // holder: first unvoiced stretch ≥ HOLDER_PAUSE at/after s1; voiced time during the extension
    let holderPause: number | null = null;
    let quietFrom: number | null = null;
    for (let t = s1; t < s1 + PAUSE_SEARCH; t += STEP) {
      if (!voicedAt(holder, t, seqClock)) {
        if (quietFrom == null) quietFrom = t;
        if (t - quietFrom + STEP >= HOLDER_PAUSE) {
          holderPause = quietFrom - s1;
          break;
        }
      } else quietFrom = null;
    }
    let holderVoicedDuringExt = 0;
    for (let t = s1 + EXT_SETTLE; t < ext; t += STEP) if (voicedAt(holder, t, seqClock)) holderVoicedDuringExt += STEP;
    return { lead: s0 - rs, iExt: ext - s1, holderPause, holderVoicedDuringExt };
  };

  // DOUBLED WORDS: the interloper's run says the holder's words at the same moment
  // (±ECHO_WINDOW) — the two of them saying it together, or bleed that got past the
  // guard ("Pick it up" 0:38, "all this stuff" 154:05 on a real episode). Holder vs interloper is
  // arbitrary there and a spread would play the same words twice; flagged so the batch
  // leaves it for an ear. Doubled = ≥2 run words echoed AND at least half the run.
  const norm = (w: string) => w.toLowerCase().replace(/[^a-z']/g, "");
  const echoWords = (inter: TrackEnergy, holder: TrackEnergy, seqClock: boolean, s0: number, s1: number) => {
    const iSegs = seqClock ? requireClock(clocks, inter.name, "tau-crosstalk echo") : DIRECT_CLOCK;
    const hSegs = seqClock ? requireClock(clocks, holder.name, "tau-crosstalk echo") : DIRECT_CLOCK;
    const iSpan = requireSeqSpanToTrack(iSegs, asSeq(s0), asSeq(s1), `tau-crosstalk echo (${inter.name})`);
    const run = guardedRun(inter, iSpan.t0, iSpan.t1).words;
    if (run.length < 2) return { doubled: false, n: 0 };
    const hSpan = requireSeqSpanToTrack(hSegs, asSeq(s0), asSeq(s1), `tau-crosstalk echo (${holder.name})`);
    const ha = hSpan.t0 - ECHO_SLACK - run.length;
    const hb = hSpan.t1 + ECHO_SLACK + run.length;
    const hw = guardedWords(holder)
      .filter((w) => w.e > ha && w.t < hb)
      .map((w) => ({ k: norm(w.w), t: trackToSeq(hSegs, w.t) }))
      .filter((w) => w.k && w.t != null) as { k: string; t: number }[];
    let n = 0;
    for (const w of run) {
      const t = trackToSeq(iSegs, w.t);
      const k = norm(w.w);
      if (t != null && k && hw.some((h) => h.k === k && Math.abs(h.t - t) <= ECHO_WINDOW)) n++;
    }
    return { doubled: n >= 2 && n * 2 >= run.length, n };
  };

  type Span = { s: number; e: number; tau: number; seqClock: boolean; tracks: TrackEnergy[] };

  for (const comp of comps) {
    const taus: Tau[] = comp.timeline?.superTau?.taus ?? [];
    // A sequence's own full-length composition is one clip over the whole sequence: not a seed
    // comp, and where crosstalk is looked for before any draft exists. Scan it.
    const wholeSequence = taus.some((t) => !!t.audioSegment?.mediaRefId && seqIds.has(t.audioSegment.mediaRefId) && (t.audioSegment.duration ?? 0) >= WHOLE_SEQUENCE_MIN);
    if (!wholeSequence && taus.filter((t) => t.audioSegment?.mediaRefId).length < MIN_AUDIO_TAUS) continue;
    const compName = comp.name ?? "?";
    const starts = tauCompStarts(taus);

    // ── Detection: RMS both-voiced spans (UNCHANGED) ──
    const spans: Span[] = [];
    taus.forEach((tau, i) => {
      const a = tau.audioSegment;
      if (!a?.mediaRefId || a.offset == null || a.duration == null) return;
      const seqClock = seqIds.has(a.mediaRefId);
      const clipTracks = tracksFor(a.mediaRefId);
      if (clipTracks.length < 2) return; // a solo sequence (narration) can't talk over itself
      let cur: Span | null = null;
      const end = a.offset + a.duration;
      const k1 = Math.floor(end / STEP + 1e-6);
      for (let k = Math.ceil(a.offset / STEP - 1e-6); k <= k1; k++) {
        const t = k * STEP;
        if (clipTracks.every((tr) => voicedAt(tr, t, seqClock))) {
          if (cur) cur.e = t;
          else cur = { s: t, e: t, tau: i, seqClock, tracks: clipTracks };
        } else if (cur && t - cur.e > HOLE + 1e-6) {
          spans.push(cur);
          cur = null;
        }
      }
      if (cur) spans.push(cur);
    });

    // One overlap, not two, where it runs across a clip boundary with nothing cut out
    // (the next clip starts where this one ends, same source): each half alone can fall
    // under the report floor and the overlap is never seen. Same HOLE rule as inside a clip.
    for (let i = spans.length - 1; i > 0; i--) {
      const p = spans[i - 1];
      const q = spans[i];
      if (q.tau !== p.tau + 1 || q.seqClock !== p.seqClock) continue;
      const pa = taus[p.tau].audioSegment!;
      const qa = taus[q.tau].audioSegment!;
      if (pa.mediaRefId !== qa.mediaRefId || Math.abs((pa.offset ?? 0) + (pa.duration ?? 0) - (qa.offset ?? 0)) > 1e-3) continue;
      if (q.s - p.e > HOLE + 1e-6) continue;
      p.e = q.e;
      spans.splice(i, 1);
    }

    // ── Classification: turn-based crosstalk vs continuer, per span ──
    type Found = {
      dur: number;
      ct0: number;
      ct1: number;
      s0: number;
      s1: number;
      seqClock: boolean;
      tracks: TrackEnergy[]; // the span's own sequence's tracks
      interTr: TrackEnergy;
      holderName: string;
      text: string; // interloper's utterance-run text
      runWords: number;
      db: number;
      turn: Turn;
      turnSub?: TurnSub;
      feats: TurnFeatures;
      doubled: boolean;
    };
    const crossFound: Found[] = [];
    const contFound: Found[] = [];

    for (const sp of spans) {
      // whole scan steps: `e - s` in floats lands a hair under or over 0.10 depending on where
      // on the clock the span sits, which made a span exactly at a floor come and go
      const dur = Math.round((sp.e - sp.s) / STEP) * STEP;
      const a = taus[sp.tau].audioSegment!;
      const speed = a.speed || 1;
      const ct0 = starts[sp.tau] + (sp.s - a.offset) / speed;
      const ct1 = starts[sp.tau] + (sp.e - a.offset) / speed;

      // Per-track source range for this span; floor-holder = most guarded word-mass
      // in a WIDE window; the interloper is the other speaker.
      const src = sp.tracks.map((tr) => {
        const segs = sp.seqClock ? requireClock(clocks, tr.name, "tau-crosstalk span") : DIRECT_CLOCK;
        const { t0: st0, t1: st1 } = requireSeqSpanToTrack(segs, asSeq(sp.s), asSeq(sp.e), `tau-crosstalk span (${tr.name})`);
        return { tr, st0, st1 };
      });
      let holderIdx = 0;
      let holderMass = -1;
      src.forEach(({ tr, st0, st1 }, k) => {
        const m = guardedWordMass(tr, plus(st0, -FLOOR_MARGIN), plus(st1, FLOOR_MARGIN));
        if (m > holderMass) {
          holderMass = m;
          holderIdx = k;
        }
      });
      // interloper = the non-holder with the most in-span words (the other, for 2 tracks)
      let interIdx = -1;
      let interWords = -1;
      src.forEach(({ tr, st0, st1 }, k) => {
        if (k === holderIdx) return;
        const c = guardedWordCount(tr, st0, st1);
        if (c > interWords) {
          interWords = c;
          interIdx = k;
        }
      });
      // two-floor gate (in-footprint guarded words): drops noise-grade / wordless flickers
      if (!admitSpan(Math.max(0, interWords), dur)) continue;
      const inter = interIdx >= 0 ? src[interIdx] : src[holderIdx === 0 ? Math.min(1, src.length - 1) : 0];
      // the interloper's whole UTTERANCE run, not just the footprint ("A" is really "And…")
      const runWords = guardedRunCount(inter.tr, inter.st0, inter.st1);
      // The class itself is turn-based (classifyTurn): a floor switch or a yield is
      // crosstalk, an interjection the holder talks straight over is a continuer.
      const holder = src[holderIdx];
      const feats = turnFeatures(inter.tr, holder.tr, sp.seqClock, sp.s, sp.e);
      const { turn, sub } = classifyTurn(feats);
      const echo = echoWords(inter.tr, holder.tr, sp.seqClock, sp.s, sp.e);
      const found: Found = {
        dur,
        ct0,
        ct1,
        s0: sp.s,
        s1: sp.e,
        seqClock: sp.seqClock,
        tracks: sp.tracks,
        interTr: inter.tr,
        holderName: src[holderIdx].tr.name,
        text: guardedWordText(inter.tr, inter.st0, inter.st1),
        runWords,
        db: meanDb(inter.tr, inter.st0, inter.st1),
        turn,
        ...(sub ? { turnSub: sub } : {}),
        feats,
        doubled: echo.doubled,
      };
      (turnRowClass(turn) === "crosstalk" ? crossFound : contFound).push(found);
    }

    // Both classes carry the SAME actions — per-speaker redacts (both tracks) AND
    // de-overlap spreads. Classification is never perfect, so a continuer that turns
    // out crosstalk-ish still has the spread button; the class only drives the chip
    // and ordering. Each row also carries its run-word evidence (interloper + count).
    const actions = (f: Found) => ({
      mutes: f.tracks.map((tr) => buildMute(tr, f.seqClock, f.s0, f.s1, tr === f.interTr)),
      spreads: spreadOffers(f.tracks, f.seqClock, f.s0, f.s1),
    });

    const turnLabel = (f: Found) => (f.turnSub ? `${f.turn}: ${f.turnSub}` : f.turn) + (f.doubled ? " · same words both tracks" : "");
    // `turn` + `turnSub` + the features that decided them (rounded — evidence for the row).
    const turnData = (f: Found) => ({
      turn: f.turn,
      ...(f.turnSub ? { turnSub: f.turnSub } : {}),
      ...(f.doubled ? { doubled: true } : {}),
      turnFeatures: {
        lead: +f.feats.lead.toFixed(2),
        iExt: +f.feats.iExt.toFixed(2),
        holderPause: f.feats.holderPause == null ? null : +f.feats.holderPause.toFixed(2),
        holderVoicedDuringExt: +f.feats.holderVoicedDuringExt.toFixed(2),
      },
    });

    // Crosstalk rows: longest first (stable order); uncapped — every span surfaces.
    for (const f of crossFound.sort((x, y) => y.dur - x.dur)) {
      crosstalk.push({
        rule: "tau-crosstalk",
        severity: "warn",
        message: `${mss(f.ct0)}: crosstalk [${turnLabel(f)}] — ${f.dur.toFixed(2)}s both voiced; ${f.interTr.name} ${f.runWords}w${f.text ? ` "${f.text}"` : ""} under ${f.holderName}${f.turnSub === "finishing-speaker" ? ` (${f.interTr.name} finishing, ${f.holderName} came in early)` : ""}`,
        location: `composition "${compName}"`,
        fixable: false,
        data: {
          compName,
          compTime: f.ct0,
          compTimeEnd: f.ct1,
          ...seqSpan(asSeq(f.s0), asSeq(f.s1)), // overlap span on the clips' ref clock
          speaker: "both",
          interloper: f.interTr.name,
          holder: f.holderName,
          text: f.text,
          runWords: f.runWords,
          db: f.db,
          ...turnData(f),
          ...actions(f),
        },
      });
    }

    // Continuers: earliest first, uncapped. Interloper named for the redact chip, but
    // the full crosstalk toolkit (both mutes + spreads) rides along as insurance.
    for (const f of contFound.sort((x, y) => x.ct0 - y.ct0)) {
      const label = f.text ? `"${f.text}"` : "backchannel";
      continuers.push({
        rule: "tau-continuer",
        severity: "warn",
        message: `${mss(f.ct0)}: continuer [${turnLabel(f)}] — ${label} (${f.interTr.name}, ${f.runWords}w) under ${f.holderName} · ${f.db.toFixed(0)}dB`,
        location: `composition "${compName}"`,
        fixable: false,
        data: {
          compName,
          compTime: f.ct0,
          compTimeEnd: f.ct1,
          ...seqSpan(asSeq(f.s0), asSeq(f.s1)), // overlap span on the clips' ref clock
          speaker: f.interTr.name,
          interloper: f.interTr.name,
          holder: f.holderName,
          text: f.text,
          runWords: f.runWords,
          db: f.db,
          ...turnData(f),
          ...actions(f),
        },
      });
    }
  }

  return { crosstalk, continuers };
}

export const tauCrosstalkRule = defineRule({
  name: "tau-crosstalk",
  description:
    "Both speakers voiced at once inside kept audio where the floor changes hands: a floor switch (takeover / both-continue / finishing-speaker) or a yield (the holder pauses right after). Per-speaker redact + de-overlap spread; the spread-crosstalk batch takes the turn-consistent direction. Listen first.",
  class: "suspicion",
  docReads: "per-composition", // each composition on its own (lint/reuse.ts)
  needs: ["tracks", "project", "clocks"],
  check: (inp) => detect(inp).crosstalk, // under two tracks: no overlap possible, none reported
});

export const tauContinuerRule = defineRule({
  name: "tau-continuer",
  description:
    "An interjection: the non-floor-holder speaks under the other, stops, and the holder talks straight on — a reaction, laugh or aborted fragment, whatever its words. Never a floor switch. Redact-the-interloper, with the crosstalk toolkit (both mutes + spread) for the listen-through. Listen first; never auto-fix.",
  class: "suspicion",
  docReads: "per-composition", // each composition on its own (lint/reuse.ts)
  needs: ["tracks", "project", "clocks"],
  check: (inp) => detect(inp).continuers,
});
