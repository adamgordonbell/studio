/**
 * Rule: tau-energy-cut (suspicion; needs per-track audio)
 *
 * RMS BY DESIGN — an independent safety net on the labels, NOT pending conversion.
 * This rule reads raw per-track RMS and deliberately does NOT consult the labeling
 * file (.labels/). The labels are the producer's *claim* about where speech and
 * silence are; this lint checks the AUDIO directly, so it still fires when a label
 * is wrong — a boundary the tiler marked "clean" that is actually loud. Reading the
 * labels here would blind it to exactly those label errors it exists to catch. It
 * is the audit half of the "label + RMS" pair: build trusts the labels, this checks the result against the signal.
 *
 * The unified "audible cut" signal. A cut clicks when the clip itself STARTS or
 * ENDS at high RMS — an abrupt onset with no attack, or an abrupt cutoff with no
 * decay. So at every real cut, on BOTH speaker tracks, we measure the level the
 * clip's OWN kept edge sits at — a start by its opening window [t, t+WIN], an end
 * by its closing window [t-WIN, t] — taking the MIN (the trough at the very edge)
 * so a natural attack/decay that eases from/to silence reads quiet. We flag the
 * face when that edge level sits in the TOP THIRD of the word's energy range:
 *
 *     topThird = peakDb - (peakDb - floorDb) / 3      // relative to THAT word
 *
 * An edge at the word's quiet onset/decay (or a between-word gap) eases in/out and
 * never flags; an edge marooned in the loud core of a word — a vowel, a stressed
 * syllable, no trough at the boundary — is the click/chop you hear, and it flags.
 * The bar is relative to each word's own range (stricter than an absolute floor)
 * with a mild absolute gate so quiet/noise "words" don't trip it. NB: we measure
 * only the KEPT side — the removed material is gone and can't be heard. (An older
 * symmetric ±WIN mean smeared across the natural attack and false-flagged clean
 * onset/offset cuts; the kept-edge MIN is the actual "does the edge sit loud" test.)
 *
 * Redact and loud-cut are ONE measurement seen from two sides. PER FACE, PER TRACK,
 * each track's edge (min over the kept-side window) is either clean (a trough — the
 * snap landed on this track's word boundary) or dirty (loud — we sliced it mid-word).
 * The kept speaker at a cut is whichever track is clean-edged AND voiced just inside
 * the clip (forward of a start, backward of an end): the snap respected their
 * boundary and they carry the content. A dirty track is then one of two things:
 *
 *   - it bleeds over a DIFFERENT kept speaker (the other track cuts clean here) →
 *     redacting the dirty track leaves that clean cut standing → redact-other. Covers
 *     both a fading tail at a clip start and an early start at a clip end — the
 *     mirror images of one bleed.
 *   - it IS the only voiced speaker → the kept word itself, cut mid-word; a redact
 *     would delete speech, so it stays a loud-cut for snap / hand-fix.
 *
 * "Who owns the clip" is never asked — a clip can be one speaker's onset over
 * another's tail at the start and the reverse at the end; each face decides locally.
 *
 * Each flag carries a category:
 *
 *   - within-reach: a real dip sits ≤0.3s away (our snap radius) — likely a
 *     build miss worth checking.
 *   - phrase-reach: nearest dip 0.3–0.8s out, past the word — only a coarse
 *     phrase-reach could take it, usually by replaying removed words; stays manual.
 *   - flat-loud: no dip within 0.8s — irreducible; audition / hand-fix.
 *   - redact-other: a loud track bleeding over the other track's clean cut — redacting it
 *     (named in the message) cleans the seam. Per-face: the same clip can carry a
 *     redact-other at its start and a different one at its end.
 *
 * A suspicion: an audible cut is sometimes a fine hard edit. Listen first; never
 * auto-fix. Needs per-track source energy (resolved once and passed as `tracks`).
 */

import { trackSpanOpt, type NoSpan, type TrackSpan } from "../finding-span.js";
import { asSeq, asTrack, plus, type TrackT } from "../../clock-types.js";
import { defineRule, type Issue } from "../types.js";
import type { Composition, Tau } from "../../types.js";
import { tauCompStarts } from "../../coordinate-clock.js";
import { meanDb, dbFromAmp } from "../../energy-db.js";
import { seqToTrack, trackToSeq, requireClock, trackNamesByRef } from "../../audio/track-clock.js";
import type { TrackEnergy } from "../../audio/resolve-energy.js";
import { spreadPlanner } from "../../spread-edits.js";

const MIN_AUDIO_TAUS = 4; // skip seed/import comps
// Output cap, applied AFTER sorting loudest-first — a safety valve against a pathological
// comp flooding the panel, not a filter. It truncates SILENTLY: at the old value of 25 a
// draft1 with 293 real findings looked like a list of 25 that never got shorter, because
// every fix promoted the next-loudest in. Raised 2026-07-31 to sit above any real episode.
const TOP_N_PER_COMP = 500;
// A loud cut sitting on a seam this narrow is CLOSABLE: dragging the flagged face out to
// meet its neighbour makes the two clips contiguous, and the cut stops existing rather than
// merely sounding better. 0.5s is the conservative line — beyond it you are replaying real
// removed speech, which is an editorial decision, not a repair. Measured on a real episode:
// 110 of 293 loud cuts sit on a seam this narrow.
const CLOSE_MAX = 0.5;
const CONTIG = 0.02; // s — edge this close to its neighbour = continuous (no cut)
const BOUNDARY_EPS = 1e-4; // s — a cut this close to a word's start or end is ON the boundary, not in the word
const WIN = 0.015; // s — half-window for the windowed level at the cut
const TOP_FRAC = 1 / 3; // a cut in the loudest third of a word's range is audible
const LOUD_FLOOR = -40; // dB — the word's peak must clear this for the cut to matter
/** dB — the lowest a word's floor may count as. A gated track is digital zero between words, and
 *  a word span that reaches into it measured its floor at dbFromAmp(0) = −240 dB (the 1e-12
 *  guard, not a level), which dropped the "top third" bar to ~−90 dB: a cut sitting in
 *  near-silence (−85 dB) was flagged loud — against the rule's own spec
 *  (2026-06-25: a −83 dB edge is clean against a ~−45 dB bar). −80 dB sits below any real
 *  room floor, so only the digital-zero case changes; ungated words keep their measured range. */
const FLOOR_CLAMP = -80;
const NEAR = 0.3; // s — snap search radius (within-reach)
const FAR = 0.8; // s — beyond this = flat-loud
const BODY0 = 0.06; // s — start of the "just inside the clip" body window (skip the edge itself)
const BODY1 = 0.25; // s — end of the body window
const VOICE_FLOOR = -40; // dB — body mean above this = the track is voiced inside the clip (a real kept speaker, not a silent track)
// A start-face cut's comp time equals the PREVIOUS clip's end (cuts are seams;
// output time is continuous), so a jump to that exact instant resolves to the
// previous clip ("end of last") instead of the current one. Nudge the reported
// time into the flagged clip's interior — forward at a start, back at an end —
// so it lands unambiguously inside the clip whose face we flagged. Sub-frame, so
// the displayed m:ss is unchanged.
const SEAM_EPS = 0.02;
const mss = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;

/** The word whose span holds time t, on a list sorted by start; null when t is between words.
 *  INSIDE means strictly inside. A snapped cut sits exactly on a word's start or end, and the
 *  face's time reaches the rule through clock arithmetic that leaves it a few 1e-13 s either
 *  side of that boundary: read as "≥ start" it made the cut a slice of the word on one
 *  document state and a clean boundary on the next (a spread upstream moved rows in and out
 *  of the list with the audio at the cut unchanged). A cut on the boundary is between words. */
export function wordContaining<W extends { t: number; e: number }>(words: readonly W[], t: number): W | null {
  for (const w of words) {
    if (w.t > t - BOUNDARY_EPS) break; // sorted by start — no later word can contain t
    if (w.e > t + BOUNDARY_EPS) return w;
  }
  return null;
}

// Lowest RMS in [t0,t1] — the trough at a clip edge. A natural attack/decay dips
// to silence at the very boundary, so its min is the floor (reads quiet); a clip
// marooned in a word's loud body has no trough, so its min stays loud (flags).
/** The sample a time falls on. Times reach here through clock arithmetic, so the same instant
 *  comes out a few 1e-13 s apart from one document state to the next (a spread upstream is
 *  enough); on a half-sample boundary a bare round then picks a different sample and a
 *  borderline cut flips. Rounding to the microsecond first makes the answer the instant's. */
export const sampleAt = (t: number, hz: number): number => Math.round(Math.round(t * 1e6) * (hz / 1e6));
function minDb(rms: Float64Array, hz: number, t0: number, t1: number): number {
  const lo = Math.max(0, sampleAt(t0, hz));
  const hi = Math.min(rms.length - 1, sampleAt(t1, hz));
  let m = Infinity;
  for (let i = lo; i <= hi; i++) if (rms[i] < m) m = rms[i];
  return dbFromAmp(m === Infinity ? 0 : m);
}

export type TauEnergyCutPayload = {
  compName: string;
  compTime: number;
  kind: "start" | "end";
  speaker: string;
  cutDb: number;
  category: string;
  dipS: number | undefined;
  redact: boolean;
  tauId: string;
  /** A bleed at a clip's START that a spread clears: the bleeding speaker goes first, the
   *  clip's speaker moves `d` later, and the clip's start then moves on by `d` (the spread alone
   *  stretches the clip over the new gap). s0/s1/overlap are what /edit/spread takes. */
  bleedSpread?: { first: string; second: string; s0: number; s1: number; overlap: number; d: number };
  /** A loud cut with a dip in reach: moving the edge OUT to the dip (a plain trim that plays
   *  `by` seconds more) lets the word finish or start whole. What /edit/trim takes. Absent on a
   *  bleed, with no dip in reach, or when the neighbouring clip is nearer than the dip. */
  moveEdge?: { tauId: string; edge: "start" | "end"; toSrcTime: number; by: number; why: string };
  /** Present only when the seam is closable. */
  seamGap: number | undefined;
  seamEdge: "start" | "end" | undefined;
  seamFrom: number | undefined;
  seamTo: number | undefined;
} & (TrackSpan | NoSpan);

/** A word as compared with a clip's text: lower-case, letters and digits only. */
const plainWord = (w: string): string => w.toLowerCase().replace(/[^a-z0-9]+/g, "");
/** The first and last word of a clip's text. */
function edgeWords(tau: Tau): { first: string | undefined; last: string | undefined } {
  const ws = (tau.text?.string ?? "").split(/\s+/).map(plainWord).filter(Boolean);
  return { first: ws[0], last: ws[ws.length - 1] };
}

export const tauEnergyCutRule = defineRule({
  name: "tau-energy-cut",
  description:
    "Clip edge that slices a word in the top third of its energy (audible chop/click), judged per-track on both faces of the cut. Subsumes loud→loud seams and crosstalk cuts. Needs per-track source audio. Listen first; never auto-fix.",
  class: "suspicion",

  needs: ["tracks", "project", "clocks"],
  check({ doc, tracks, project, clocks }) {
    const issues: Issue<"tau-energy-cut">[] = [];
    const comps: Composition[] = doc.compositions ?? [];

    // Comp clip offsets are SEQUENCE times; RMS/words live on each track's raw
    // source clock (see lib/audio/track-clock.ts). Every face gets translated
    // per track before any read — a face where a track's scene is silent
    // (spacer / cut / gain 0) reads as silence on that track.
    const seqIds = new Set<string>(project.sequences.map((s) => s.mediaRef.id));
    // A clip is only ever judged against the tracks of the sequence it plays from: each
    // sequence has its own clock, so another sequence's track read at the same seconds is
    // unrelated audio (e.g. interview energy flagged the narrator's own words as
    // "bleed" on the solo narration track, and narration energy could pose as the interview's
    // "other track"). Unknown ref → all tracks (the old behaviour).
    const namesByRef = trackNamesByRef(project);
    const tracksFor = (refId: string): TrackEnergy[] => {
      const names = namesByRef.get(refId);
      return names ? tracks.filter((tr) => names.has(tr.name)) : tracks;
    };

    // Word on `tr` containing source time t (t inside [w.t,w.e)); null if the
    // cut sits between words on this track (a clean, inaudible boundary).
    const wordAt = (tr: TrackEnergy, t: number) => wordContaining(tr.words, t);
    // Peak / floor dB across a word's span — the range the top-third test is
    // relative to.
    const wordRange = (tr: TrackEnergy, w: { t: number; e: number }) => {
      const lo = Math.max(0, Math.round(w.t * tr.hz));
      const hi = Math.min(tr.rms.length - 1, Math.round(w.e * tr.hz));
      let mn = Infinity,
        mx = 0;
      for (let i = lo; i <= hi; i++) {
        const v = tr.rms[i];
        if (v < mn) mn = v;
        if (v > mx) mx = v;
      }
      return { floorDb: Math.max(FLOOR_CLAMP, dbFromAmp(mn === Infinity ? 0 : mn)), peakDb: dbFromAmp(mx) };
    };
    // Distance (s) to the first sub-threshold dip on `tr`: END scans forward
    // (trailing pause), START scans back (onset silence). -1 = none within FAR.
    const dipDist = (tr: TrackEnergy, t: number, dir: 1 | -1): number => {
      const i0 = sampleAt(t, tr.hz);
      for (let d = 1; d <= Math.round(FAR * tr.hz); d++) {
        const i = i0 + dir * d;
        if (i < 0 || i >= tr.rms.length) break;
        if (tr.rms[i] < tr.threshold) return d / tr.hz;
      }
      return -1;
    };
    const classify = (dist: number): string =>
      dist < 0 ? "flat-loud" : dist <= NEAR ? "within-reach" : "phrase-reach";

    // Body level just inside the clip — forward of a start, backward of an end,
    // skipping the edge itself. Tells whether a clean-edged track is a real kept
    // speaker (voiced here) or just a silent track that's trivially "clean".
    const bodyDb = (tr: TrackEnergy, t: TrackT, dir: 1 | -1): number =>
      dir === -1 ? meanDb(tr, plus(t, BODY0), plus(t, BODY1)) : meanDb(tr, plus(t, -BODY1), plus(t, -BODY0));

    // Every sequence clip the composition being judged plays, with the words of its text. A
    // redact silences a word on its TRACK — in every clip that plays it — so a word some clip
    // of this edit plays whole and names in its text is one the edit keeps, wherever else it
    // gets sliced (observed: "everything" was sliced by the clip before a cut and played
    // in full a minute later; the redact took it out of both). Per composition: the
    // sequence's own full-span composition plays every word.
    type Played = { ref: string; s0: number; s1: number; words: Set<string> };
    let played: Played[] = [];
    const playedBy = (c: Composition): Played[] =>
      (c.timeline?.superTau?.taus ?? []).flatMap((tau) => {
        const a = tau.audioSegment;
        if (!a?.mediaRefId || !seqIds.has(a.mediaRefId) || tau.isBlocked) return [];
        const words = new Set((tau.text?.string ?? "").split(/\s+/).map(plainWord).filter(Boolean));
        return [{ ref: a.mediaRefId, s0: a.offset, s1: a.offset + a.duration, words }];
      });
    const keptElsewhere = (tr: TrackEnergy, w: { t: TrackT; e: TrackT; w: string }, refId: string): boolean => {
      const clock = requireClock(clocks, tr.name, "tau-energy-cut");
      const q0 = trackToSeq(clock, w.t);
      const q1 = trackToSeq(clock, plus(w.e, -0.001));
      if (q0 == null || q1 == null) return false;
      const word = plainWord(w.w);
      return played.some((p) => p.ref === refId && p.s0 <= q0 + 0.02 && q1 <= p.s1 + 0.02 && p.words.has(word));
    };

    // A word the sequence's own text carries, as this track's speaker's word, is speech: the
    // sequence's full-span composition plays it, and a redact (track-wide) would take it out of
    // the sequence. Energy alone cannot tell it from a bleed at a cut face: a cut that ends on
    // the next speaker's first word, or one that stops a speaker before their next word while
    // their voice on the other microphone reads as a "voiced" kept track, both look like a
    // dirty track over a clean one (observed: an automatic run took the first word of one
    // speaker's sentence and a word from the middle of the other's). Unless another track has
    // the same word at the same time: then this copy is a duplicate the sequence can keep from
    // there, and a redact is what it needs.
    const seqWordsCache = new Map<string, { startTime: number; bare?: string; speaker?: { speakerId?: string } }[]>();
    const sequenceWords = (refId: string) => {
      let ws = seqWordsCache.get(refId);
      if (!ws) seqWordsCache.set(refId, (ws = project.sequences.find((s) => s.mediaRef.id === refId)?.formattedWords ?? []));
      return ws;
    };
    const CARRIED_S = 0.05; // the same word: start times this close on the sequence clock
    const TWIN_S = 0.3; // a duplicate on another microphone: the same word this close
    const carriedBySequence = (tr: TrackEnergy, w: { t: TrackT; w: string }, refId: string): boolean => {
      const q = trackToSeq(requireClock(clocks, tr.name, "tau-energy-cut"), w.t);
      const word = plainWord(w.w);
      if (q == null || !word) return false;
      const carried = sequenceWords(refId).some(
        (x) => x.speaker?.speakerId === tr.speakerId && Math.abs(x.startTime - q) < CARRIED_S && plainWord(x.bare ?? "") === word,
      );
      if (!carried) return false;
      const twin = tracksFor(refId).some((o) => {
        if (o === tr) return false;
        const clock = requireClock(clocks, o.name, "tau-energy-cut");
        return o.words.some((x) => {
          if (plainWord(x.w) !== word) return false;
          const qx = trackToSeq(clock, x.t);
          return qx != null && Math.abs(qx - q) < TWIN_S;
        });
      });
      return !twin;
    };

    // Evaluate one cut face at source time `t`. PER TRACK: the edge (min over the
    // kept-side window) is clean (a trough — the snap landed on this track's word
    // boundary) or dirty (loud — sliced mid-word). The loudest dirty track is the
    // offender. If a DIFFERENT track is clean-edged AND voiced inside the clip, the
    // snap cut cleanly on that kept speaker and the offender is bleeding over it →
    // redact-other (redacting it leaves the clean cut standing). If the offender is the
    // only voiced speaker, it IS the kept word cut mid-word → loud-cut (a redact would
    // delete speech). null when no track is dirty.
    const evalFace = (t: number, dir: 1 | -1, seqClock: boolean, refId: string, edgeWord: string | undefined) => {
      const info = tracksFor(refId).map((tr) => {
        // The face's instant on THIS track's raw clock; null = its scene plays
        // nothing here (redacted / cut / shifted away) → the track is silent at
        // this face and can be neither dirty nor voiced.
        const st = seqClock ? seqToTrack(requireClock(clocks, tr.name, "tau-energy-cut"), asSeq(t)) : asTrack(t); // track ref cited directly: offsets are track time
        if (st == null) return { tr, st, edgeDb: -Infinity, dirty: false, voiced: false, w: null };
        const edgeDb = dir === -1 ? minDb(tr.rms, tr.hz, st, st + WIN) : minDb(tr.rms, tr.hz, st - WIN, st);
        const w = wordAt(tr, st);
        let dirty = false;
        if (w) {
          const { floorDb, peakDb } = wordRange(tr, w);
          if (peakDb >= LOUD_FLOOR) dirty = edgeDb >= peakDb - (peakDb - floorDb) * TOP_FRAC;
        }
        return { tr, st, edgeDb, dirty, voiced: bodyDb(tr, st, dir) >= VOICE_FLOOR, w };
      });
      const dirtyTracks = info.filter((x) => x.dirty).sort((a, b) => b.edgeDb - a.edgeDb);
      if (dirtyTracks.length === 0) return null;
      const worst = dirtyTracks[0];
      // The bleeding word's full source span — the redact target. Silencing the WHOLE word
      // (not just its in-clip part) drops it from the track's formattedWords, so this
      // face's wordAt() goes null on re-lint and the redact-other row clears. (Reporting
      // only — does not change the dirty/redact decision; this rule stays RMS BY DESIGN.)
      const wStart = worst.w?.t;
      const wEnd = worst.w?.e;
      // A kept speaker the offender bleeds over: a different track, clean here, voiced inside.
      const kept = info.find((x) => x.tr !== worst.tr && !x.dirty && x.voiced);
      // Unless the sliced word is the clip's OWN word at this edge — the text says the edit
      // keeps it. Energy alone reads a kept word cut mid-way, with the other speaker talking
      // cleanly under it, as that speaker's clip with a bleed on top; redacting it silences a
      // word the draft has (observed: "everything", "obviously"). It is a loud cut.
      const ownWord =
        !!worst.w &&
        ((edgeWord !== undefined && plainWord(worst.w.w) === edgeWord) || (seqClock && keptElsewhere(worst.tr, worst.w, refId)));
      if (kept && !ownWord && !(seqClock && worst.w && carriedBySequence(worst.tr, worst.w, refId))) return { tr: worst.tr, cutDb: worst.edgeDb, cls: "redact-other", isRedact: true, wStart, wEnd, dipS: undefined };
      const dist = dipDist(worst.tr, worst.st!, dir);
      return { tr: worst.tr, cutDb: worst.edgeDb, cls: classify(dist), isRedact: false, wStart, wEnd, dipS: dist < 0 ? undefined : dist };
    };

    // The spread that clears a bleed at a clip's start (see the payload). Offered only in that
    // shape: two tracks, the clip's start between the spread's two insertion points, a move of
    // a second or less, and a clip long enough to lose that much from its head.
    let planner: ReturnType<typeof spreadPlanner> | undefined;
    const bleedSpreadFor = (tr: TrackEnergy, wStart: TrackT | undefined, wEnd: TrackT | undefined, refId: string, clipStart: number, clipDur: number) => {
      const two = tracksFor(refId);
      const other = two.find((o) => o !== tr);
      if (two.length !== 2 || !other || wStart == null || wEnd == null) return undefined;
      const clock = requireClock(clocks, tr.name, "tau-energy-cut");
      const q0 = trackToSeq(clock, wStart);
      const q1 = trackToSeq(clock, plus(wEnd, -0.001));
      if (q0 == null || q1 == null) return undefined;
      const spec = { first: tr.name, second: other.name, s0: q0, s1: plus(q1, 0.05), overlap: q1 - q0 };
      try {
        planner ??= spreadPlanner(project);
        const plan = planner.plan(spec);
        if (!(plan.pSecond <= clipStart && clipStart <= plan.pFirst) || plan.d > 1 || clipDur < plan.d + 0.2) return undefined;
        return { ...spec, d: plan.d };
      } catch {
        return undefined; // no spread can be placed here
      }
    };

    for (const comp of comps) {
      const taus: Tau[] = comp.timeline?.superTau?.taus ?? [];
      const audioTaus = taus.filter((t) => t.audioSegment?.mediaRefId);
      if (audioTaus.length < MIN_AUDIO_TAUS) continue;
      const compName = comp.name ?? "?";
      played = playedBy(comp);

      // ct = true face comp time (for the displayed m:ss); jt = jump target,
      // nudged into the clip interior so it doesn't resolve to the neighbour.
      type Found = {
        kind: "start" | "end";
        ct: number;
        jt: number;
        tr: TrackEnergy;
        cutDb: number;
        cls: string;
        isRedact: boolean;
        wStart?: TrackT; // bleeding word's span on its own track (the redact target)
        wEnd?: TrackT;
        tauId: string; // the clip carrying the flagged face — the trim/jump anchor
        dipS?: number; // how far OUTWARD the nearest dip is on `tr` (what `cls` was sorted by)
        // The seam this face sits on, when it is closable: drag `seamFrom` out to `seamTo`
        // (a plain trim) and the clips meet. null when the neighbour is a different ref, a
        // backward jump, or simply too far.
        seamGap?: number;
        seamFrom?: number;
        seamTo?: number;
        bleedSpread?: { first: string; second: string; s0: number; s1: number; overlap: number; d: number };
        edgeSrc?: number; // the face on the clip's own ref clock (what a trim of it is measured from)
      };
      const found: Found[] = [];
      const starts = tauCompStarts(taus);

      taus.forEach((tau, i) => {
        const a = tau.audioSegment;
        if (!a?.mediaRefId || a.offset == null || a.duration == null) return;
        // Sequence-referenced clips carry sequence-clock offsets (the normal
        // case); a per-track-referenced clip (duplicate-audio exception) is
        // already on that track's source clock.
        const seqClock = seqIds.has(a.mediaRefId);
        const srcStart = a.offset,
          srcEnd = a.offset + a.duration;
        const compStart = starts[i],
          compEnd = compStart + a.duration / (a.speed || 1);
        const prev = i > 0 ? taus[i - 1].audioSegment : null;
        const next = i < taus.length - 1 ? taus[i + 1].audioSegment : null;

        const prevEnd = prev ? prev.offset + (prev.duration ?? 0) : null;
        const startContig =
          !!prev && prev.mediaRefId === a.mediaRefId && prevEnd != null && Math.abs(prevEnd - srcStart) <= CONTIG;
        if (!startContig) {
          const f = evalFace(srcStart, -1, seqClock, a.mediaRefId, edgeWords(tau).first);
          // Closable only across a FORWARD-ordered same-ref neighbour: prevEnd <= srcStart
          // means the material between them is removed and can be handed back. A backward
          // jump (prevEnd > srcStart) is a reorder, not a gap.
          const gap =
            prev && prev.mediaRefId === a.mediaRefId && prevEnd != null && prevEnd <= srcStart
              ? srcStart - prevEnd
              : null;
          if (f)
            found.push({
              ...(f.isRedact && seqClock ? { bleedSpread: bleedSpreadFor(f.tr, f.wStart, f.wEnd, a.mediaRefId, srcStart, a.duration) } : {}),
              kind: "start",
              edgeSrc: srcStart,
              ct: compStart,
              jt: compStart + SEAM_EPS,
              tr: f.tr,
              cutDb: f.cutDb,
              cls: f.cls,
              isRedact: f.isRedact,
              wStart: f.wStart,
              wEnd: f.wEnd,
              tauId: tau.id,
              dipS: f.dipS,
              ...(gap != null && gap <= CLOSE_MAX ? { seamGap: gap, seamFrom: srcStart, seamTo: prevEnd! } : {}),
            });
        }
        const nextStart = next ? next.offset : null;
        const endContig =
          !!next && next.mediaRefId === a.mediaRefId && nextStart != null && Math.abs(nextStart - srcEnd) <= CONTIG;
        if (!endContig) {
          const f = evalFace(srcEnd, 1, seqClock, a.mediaRefId, edgeWords(tau).last);
          const gap =
            next && next.mediaRefId === a.mediaRefId && nextStart != null && nextStart >= srcEnd
              ? nextStart - srcEnd
              : null;
          if (f)
            found.push({
              kind: "end",
              edgeSrc: srcEnd,
              ct: compEnd,
              jt: Math.max(0, compEnd - SEAM_EPS),
              tr: f.tr,
              cutDb: f.cutDb,
              cls: f.cls,
              isRedact: f.isRedact,
              wStart: f.wStart,
              wEnd: f.wEnd,
              tauId: tau.id,
              dipS: f.dipS,
              ...(gap != null && gap <= CLOSE_MAX ? { seamGap: gap, seamFrom: srcEnd, seamTo: nextStart! } : {}),
            });
        }
      });

      for (const f of found.sort((a, b) => b.cutDb - a.cutDb).slice(0, TOP_N_PER_COMP)) {
        // A closable seam is the headline: it is a repair, not a judgement call, so it is
        // named ahead of the reach category (which describes how far a SNAP would have to go).
        const closable = f.seamGap != null ? ` — seam closable (${f.seamGap.toFixed(2)}s)` : "";
        const message = f.isRedact
          ? `${mss(f.ct)}: ${f.kind} bleed — redact ${f.tr.name} (${f.cutDb.toFixed(0)}dB) — the other track cuts clean here${closable}`
          : `${mss(f.ct)}: loud ${f.kind} cut on ${f.tr.name} (${f.cutDb.toFixed(0)}dB, top⅓ of word) — ${f.cls}${closable}`;
        issues.push({
          rule: "tau-energy-cut",
          severity: "warn",
          message,
          location: `composition "${compName}"`,
          fixable: false,
          data: {
            compName,
            compTime: f.jt,
            kind: f.kind,
            speaker: f.tr.name,
            cutDb: f.cutDb,
            category: f.cls,
            // Seconds from the cut OUTWARD (back from a start, on from an end) to where the
            // flagged track first drops under its floor — the distance `category` is sorted
            // by. Absent on a bleed and when there is no dip within reach (flat-loud).
            dipS: f.dipS,
            redact: f.isRedact,
            // The bleeding word's source span — the "redact {track} over this" target the
            // Problems panel hands to /edit/redact.
            ...trackSpanOpt(f.wStart, f.wEnd), // on f.tr's own track
            // The clip carrying the flagged face. Also the live-position anchor:
            // comp times go stale as edits ripple, tau ids do not.
            tauId: f.tauId,
            // Present ONLY when the seam is closable. seamFrom/seamTo are a ready-made trim:
            // move edge `kind` of tau `tauId` from seamFrom out to seamTo and the clips meet.
            seamGap: f.seamGap,
            seamEdge: f.seamGap != null ? f.kind : undefined,
            seamFrom: f.seamFrom,
            seamTo: f.seamTo,
            bleedSpread: f.bleedSpread,
            ...(!f.isRedact && f.dipS != null && f.dipS >= 0.02 && (f.seamGap == null || f.dipS < f.seamGap - 0.02) && f.edgeSrc != null
              ? { moveEdge: { tauId: f.tauId, edge: f.kind, toSrcTime: f.kind === "start" ? f.edgeSrc - f.dipS : f.edgeSrc + f.dipS, by: f.dipS, why: `out to the dip ${f.dipS.toFixed(2)} s ${f.kind === "start" ? "before" : "past"} the cut` } }
              : {}),
          },
        });
      }
    }
    return issues;
  },
});
