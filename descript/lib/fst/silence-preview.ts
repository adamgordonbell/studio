/**
 * fst/silence-preview.ts — what a track silence gesture will ACTUALLY silence, for the editor
 * to draw while the user drags.
 *
 * A silence on a track does not always cut exactly the span asked for: a kept sliver under a
 * frame folds into the silence, the span is clamped to the clip it starts in, and a span that
 * abuts an existing spacer joins it. So the preview does not guess: it runs the
 * same builder the edit runs (`trackSilenceEdits`, used by the client's optimistic apply too,
 * and by the server through the same lib builders) and reads where the batch puts its new
 * gain:0 spacers. What the lane draws is what the edit applies, by construction.
 */

import type { ResolvedProject } from "../types.js";
import type { Edit } from "../store/types.js";
import { asSeq, type SeqT } from "../clock-types.js";
import { renderedDuration } from "../coordinate-clock.js";
import type { TrackRefId } from "../id-types.js";
import { buildFstEdits, buildTrackRedactRangeEdits } from "./edits.js";

/** The two track silence gestures: the lane marquee (`silence-range`, may cross clips) and the
 *  cut-line drag (`redact`, one clip, sequence coordinates). */
export interface TrackSilenceGesture {
  op: "silence-range" | "redact";
  trackMediaRefId?: TrackRefId;
  speaker?: string;
  /** sequence time */
  s0: number;
  s1: number;
}

/** The edits a gesture makes — the one builder call the client's optimistic apply, and this
 *  preview, both make. Throws what the builder throws. */
export function trackSilenceEdits(project: ResolvedProject, g: TrackSilenceGesture): Edit[] {
  if (g.op === "silence-range") {
    return buildTrackRedactRangeEdits(project, { trackMediaRefId: g.trackMediaRefId, speaker: g.speaker, s0: asSeq(g.s0), s1: asSeq(g.s1) }).edits;
  }
  return buildFstEdits(project, { op: "redact", trackMediaRefId: g.trackMediaRefId, speaker: g.speaker, s0: asSeq(g.s0), s1: asSeq(g.s1), seqCoord: true });
}

export interface SilencedSpan {
  trackMediaRefId: string;
  s0: SeqT;
  s1: SeqT;
}

/** Where a batch of track edits puts NEW silence, in sequence time: the track scenes laid out
 *  as the batch leaves them (each `replaceTau` swapped for its specs, in order), and the gain:0
 *  spacer coverage there minus the coverage already there before. Read off the layout rather
 *  than off the replaced clip alone because a builder may also fold a neighbouring spacer into
 *  its own (the cut-line drag at a clip edge does), which moves where the new spacer starts. */
export function silencedSpans(project: ResolvedProject, edits: Edit[]): SilencedSpan[] {
  const replaces = edits.filter((e): e is Extract<Edit, { type: "replaceTau" }> => e.type === "replaceTau");
  const out: SilencedSpan[] = [];
  for (const track of project.tracks) {
    type Piece = { id: string | null; d: number; quiet: boolean };
    const before: Piece[] = track.scene.timeline.superTau.taus.map((t) => {
      const a = t.audioSegment;
      return { id: t.id, d: renderedDuration(a), quiet: !a?.mediaRefId };
    });
    const mine = replaces.filter((e) => before.some((p) => p.id === e.tauId));
    if (mine.length === 0) continue;
    let after = before;
    for (const e of mine) {
      const i = after.findIndex((p) => p.id === e.tauId);
      if (i < 0) continue;
      const pieces = e.newTaus.map((n) => ({ id: null, d: renderedDuration(n), quiet: !n.mediaRefId }));
      after = [...after.slice(0, i), ...pieces, ...after.slice(i + 1)];
    }
    for (const [s0, s1] of subtract(quietSpans(after), quietSpans(before))) {
      out.push({ trackMediaRefId: track.mediaRef.id, s0: asSeq(s0), s1: asSeq(s1) });
    }
  }
  return out;
}

/** The spacer coverage of a laid-out scene, touching spacers as one span. */
function quietSpans(pieces: { d: number; quiet: boolean }[]): [number, number][] {
  const out: [number, number][] = [];
  let pos = 0;
  for (const p of pieces) {
    if (p.quiet && p.d > 0) {
      const last = out[out.length - 1];
      if (last && Math.abs(last[1] - pos) < 1e-9) last[1] = pos + p.d;
      else out.push([pos, pos + p.d]);
    }
    pos += p.d;
  }
  return out;
}

/** a − b for sorted, disjoint interval lists; float-noise slivers dropped. */
function subtract(a: [number, number][], b: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  for (const [x0, x1] of a) {
    let lo = x0;
    for (const [y0, y1] of b) {
      if (y1 <= lo + 1e-9 || y0 >= x1 - 1e-9) continue;
      if (y0 > lo + 1e-9) out.push([lo, y0]);
      lo = Math.max(lo, y1);
    }
    if (x1 > lo + 1e-9) out.push([lo, x1]);
  }
  return out.filter(([p, q]) => q - p > 1e-6);
}

/** What the gesture would silence if released now, or null when the edit would refuse (too
 *  small, no audio under it): the lane then draws the plain gesture. */
export function previewTrackSilence(project: ResolvedProject, g: TrackSilenceGesture): SilencedSpan[] | null {
  try {
    const spans = silencedSpans(project, trackSilenceEdits(project, g));
    return spans.length > 0 ? spans : null;
  } catch {
    return null;
  }
}
