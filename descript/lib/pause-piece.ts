/**
 * pause-piece.ts — is this wordless composition clip a piece of a pause?
 *
 * A composition clip with no words is either a piece of a pause the edit left between two cuts
 * (harmless: silence joined to silence) or something to listen to (a stub a UI drag left, a
 * breath or laugh, the start of a word the composition cut). The silence trim leaves the first
 * kind wherever a silence holds a sound it keeps; the sliver lint used to raise every one of
 * them as a concern. A clip is a PAUSE PIECE when all three hold:
 *
 *   1. ORDER. Its source runs forward from the clip before it and on into the clip after it
 *      (same recording, no step back), or it is the composition's first or last clip. A step
 *      back means the clip came from somewhere else: a retake, a stray drag.
 *   2. SILENCE. The tiler's labels call its whole span silence on every track of the sequence
 *      it plays (a track playing nothing there adds nothing) — except that on the track of a
 *      speaker who ADJOINS the pause (the last word of the clip before it, the first word of
 *      the clip after it) a `noise` tile counts as part of it: that is their breath in or out,
 *      and it is exactly the sound the silence trim keeps (an RMS cut stops at it), so every
 *      piece the trim leaves would fail otherwise. Noise on anyone else's track is their own
 *      event — at draft7 35:43 a laugh on the other mic — and fails.
 *   3. NO WORD. No word on any track's transcript overlaps it, including words the composition
 *      cut: track words, not the sequence's. At draft7 60:11 a 0.15 s piece held the start of
 *      the cut word "And" on one track; it sounded wrong and the owner deleted it.
 *
 * Without the means to judge — no labels for a track, labels short of the track's length, a
 * clip on a recording no track names, no project id for the labels folder — there is no
 * verdict (`undefined`), and callers keep what they did before.
 *
 * Pure apart from the labels it is handed; the lint rule (tau-suspect-sliver) builds one per
 * run from its inputs, resolve-slivers from the files it already reads.
 */

import type { ResolvedProject, Tau } from "./types.js";
import type { TileLabel } from "./labels.js";
import { labelCoverage } from "./labels.js";
import type { TrackName } from "./id-types.js";
import type { Seg } from "./coordinate-clock.js";
import { asSeq } from "./clock-types.js";
import { trackMeta } from "./audio/resolve-energy.js";
import { seqSpanToTrack } from "./audio/track-clock.js";

export type PauseVerdict = { pause: true } | { pause: false; why: string };

/** Source gap under which the clip before or after counts as meeting this one (floats from
 *  different producers; well under a frame). */
const ORDER_TOL = 0.02;
/** A word must reach this far into the clip to count: alignment edges are not exact, and a
 *  word that merely touches the edge is the neighbour's. */
const WORD_EPS = 0.01;
/** Label-edge tolerance for "covered by silence" (as absorb's isSilentSpan). */
const EPS = 1e-3;

interface TrackInfo {
  name: TrackName;
  speakerId: string;
  labels: TileLabel[] | null | undefined;
  words: { t: number; e: number; w: string }[];
}

/** First index whose `end` is past `t` (labels and words are sorted by start, non-overlapping
 *  for labels; for words the scan below goes on from there). */
function firstEndingAfter<T>(xs: readonly T[], t: number, end: (x: T) => number): number {
  let lo = 0;
  let hi = xs.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (end(xs[m]) <= t) lo = m + 1;
    else hi = m;
  }
  return lo;
}

/** The first tile in [t0,t1] that is not silence (nor, with `noiseOk`, noise), or a hole in
 *  the labeling; null when the whole span is covered. */
function notSilence(labels: readonly TileLabel[], t0: number, t1: number, noiseOk: boolean): string | null {
  let at = t0;
  for (let k = firstEndingAfter(labels, t0 + EPS, (l) => l.end); k < labels.length; k++) {
    const l = labels[k];
    if (l.start > at + EPS) return "no label";
    if (l.kind !== "silence" && !(noiseOk && l.kind === "noise")) return l.kind === "word" ? `the word "${l.w}"` : l.kind;
    at = l.end;
    if (at >= t1 - EPS) return null;
  }
  return "no label";
}

export interface PauseJudge {
  /** The verdict for the clip at `idx`, or undefined when it cannot be judged. */
  judge(taus: readonly Tau[], idx: number): PauseVerdict | undefined;
}

/**
 * A judge for one project. `labelsFor` reads a track's labeling (null when it has none);
 * `clocks` are the tracks' scene clocks (sequence time ↔ track time).
 */
export function pauseJudge(project: ResolvedProject, clocks: Map<TrackName, Seg[]>, labelsFor: (name: TrackName) => TileLabel[] | null): PauseJudge {
  // Each track by name, once; its labels read on first use.
  const tracks = new Map<string, TrackInfo>(); // track mediaRef id → info
  const byRef = new Map<string, TrackInfo[]>(); // sequence or track ref → the tracks it plays
  const seqRefs = new Set<string>();
  project.tracks.forEach((t, idx) => {
    const meta = trackMeta(project, t, idx);
    if (!meta) return;
    let labels: TileLabel[] | null | undefined;
    const info: TrackInfo = {
      name: meta.name,
      speakerId: meta.speakerId,
      get labels() {
        if (labels === undefined) {
          const l = labelsFor(meta.name);
          // labels short of the recording describe only part of it: no verdict
          labels = !l || l.length === 0 || labelCoverage(l, t.mediaRef.audio?.duration)?.short ? null : l;
        }
        return labels;
      },
      get words() {
        return meta.words;
      },
    };
    tracks.set(t.mediaRef.id, info);
    byRef.set(t.mediaRef.id, [info]);
  });
  for (const sq of project.sequences) {
    seqRefs.add(sq.mediaRef.id);
    byRef.set(
      sq.mediaRef.id,
      sq.tracks.flatMap((t) => tracks.get(t.mediaRef.id) ?? []),
    );
  }

  return {
    judge(taus, idx) {
      const seg = taus[idx]?.audioSegment;
      const ref = seg?.mediaRefId;
      if (!seg || !ref || seg.duration == null) return undefined;
      const s0 = seg.offset;
      const s1 = seg.offset + seg.duration;
      const infos = byRef.get(ref);
      if (!infos || infos.length === 0 || infos.some((i) => !i.labels)) return undefined;
      const onSeq = seqRefs.has(ref);

      // 1. order: the nearest clips with audio either side, on the same recording, meeting it in source order
      const near = (step: -1 | 1) => {
        for (let j = idx + step; j >= 0 && j < taus.length; j += step) if (taus[j].audioSegment?.mediaRefId) return taus[j].audioSegment!;
        return undefined;
      };
      const prev = near(-1);
      const next = near(1);
      if (prev && !(prev.mediaRefId === ref && prev.offset + (prev.duration ?? 0) <= s0 + ORDER_TOL))
        return { pause: false, why: "its source does not follow on from the clip before" };
      if (next && !(next.mediaRefId === ref && s1 <= next.offset + ORDER_TOL))
        return { pause: false, why: "its source does not run on into the clip after" };

      // who adjoins the pause: the speaker of the last word before it and of the first after it
      const words = project.sequenceWordsById.get(ref) ?? [];
      const adjoining = new Set<string>();
      if (prev) {
        const pe = prev.offset + (prev.duration ?? 0);
        const k = firstEndingAfter(words, pe + ORDER_TOL, (w) => w.endTime) - 1;
        const w = words[k];
        if (w && w.startTime >= prev.offset - ORDER_TOL && w.speaker?.speakerId) adjoining.add(w.speaker.speakerId);
      }
      if (next) {
        const k = firstEndingAfter(words, next.offset + ORDER_TOL, (w) => w.endTime);
        const w = words[k];
        if (w && w.startTime < next.offset + (next.duration ?? 0) && w.speaker?.speakerId) adjoining.add(w.speaker.speakerId);
      }
      // a clip that cites one track directly is that speaker's own recording
      if (!onSeq) for (const i of infos) adjoining.add(i.speakerId);

      for (const tr of infos) {
        // the span on this track's own clock; a clip citing the track directly is already there
        let t0 = s0;
        let t1 = s1;
        if (onSeq) {
          const clock = clocks.get(tr.name);
          if (!clock) return undefined;
          const span = seqSpanToTrack(clock, asSeq(s0), asSeq(s1));
          if (!span) continue; // this track plays nothing here
          t0 = span.t0;
          t1 = span.t1;
        }
        // 2. silence on every track
        const what = notSilence(tr.labels!, t0, t1, adjoining.has(tr.speakerId));
        if (what) return { pause: false, why: `${what} on ${tr.name}'s track` };
        // 3. no word on the track, cut or kept
        const ws = tr.words;
        const k = firstEndingAfter(ws, t0 + WORD_EPS, (w) => w.e);
        if (k < ws.length && ws[k].t < t1 - WORD_EPS) return { pause: false, why: `${tr.name}'s word "${ws[k].w}" is in it` };
      }
      return { pause: true };
    },
  };
}
