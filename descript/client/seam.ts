// client/seam.ts — where a cut's splice lands, in comp time, AFTER the edit.
//
// A filler cut names its target in SOURCE clock ([s0,s1] plus a tauId that is only a hint),
// because comp coordinates ripple: excise a span and everything to its right slides left.
// That is what makes an F8/x burst safe — doFillerCut says so at its own tauId lookup, and
// buildFillerCutEdit re-resolves the containing clip by span against the current head.
//
// The post-edit RESEAT did not follow the same rule. It captured the splice pre-edit as
// `clip.outStart + (s0 - clip.sourceStart)` off `V.segs`, the very segments the cut path
// declares stale mid-burst. One cut in isolation: correct, because nothing left of the cut
// moves. Mid-burst: `outStart` predates the earlier cuts, so it is too large by the sum of
// what they removed to its left, and the view reseats PAST the word — the source lane then
// frames the wrong thing and the confirmation listen plays the wrong audio. The bug is
// invisible to the cut's own correctness tests, since the document ends up right either way.
//
// So: name the splice in source clock, and read its comp time back from the post-edit
// segments. Pure and DOM-free so the burst case unit-tests (test/client-seam.test.ts)
// instead of resting on someone noticing the view drift.

/** The fields of a derived segment this needs. Structurally satisfied by store.SegLike. */
export interface SeamSeg {
  type: string;
  tauId?: string;
  sourceId?: string;
  sourceStart?: number;
  sourceEnd?: number;
  outStart?: number;
  outEnd?: number;
}

/** Source-clock equality. Segment edges are carried as floats through the derive, so the
 *  two sides of a splice agree to within rounding, not exactly. */
const NEAR = 1e-6;
const near = (a?: number, b?: number): boolean => a != null && b != null && Math.abs(a - b) < NEAR;

/**
 * Comp time of the splice left by excising [s0, s1] from a clip — resolved against the
 * segments as they are NOW, not as they were when the edit was dispatched.
 *
 * `sourceId` scopes the search to the track the cut was made on: a composition interleaves
 * both speakers, and their source clocks are independent, so an unscoped edge match can
 * find the other track's clip at a coincidentally equal time. It is the clip's stable
 * identity — unlike its comp position, it does not ripple — so it is safe to carry across
 * the edit even when it was read from stale segments.
 *
 * Returns null when neither side of the splice is present. That happens legitimately (the
 * refresh has not landed; a later edit in the burst removed the clip entirely), and the
 * caller must not reseat on a guess — leaving the view where it is beats moving it wrong.
 */
export function seamCompForCut(
  segs: readonly SeamSeg[],
  s0: number,
  s1: number,
  sourceId?: string,
): number | null {
  const ok = (s: SeamSeg): boolean => s.type === "kept" && (sourceId == null || s.sourceId === sourceId);
  // The piece LEFT of the cut now ends where the cut began — its out edge IS the splice.
  for (const s of segs) if (ok(s) && near(s.sourceEnd, s0) && s.outEnd != null) return s.outEnd;
  // The cut took the clip's head, so there is no left piece. The right piece begins where
  // the cut ended, and its out edge is the same splice.
  for (const s of segs) if (ok(s) && near(s.sourceStart, s1) && s.outStart != null) return s.outStart;
  return null;
}

/**
 * Which clip a filler row's cut [s0, s1] targets, and the ref its span lives on.
 *
 * The span is on ONE clip's clock. A comp that plays from two sequences (e.g.
 * interview + narration, each with its own clock) has clips from both covering the same
 * seconds, so "the first kept clip whose span covers it" was the wrong clip 16% of the time
 * on one such draft — and the Remove button cut narration audio for an interview filler.
 *
 * Order: the row's own clip (tauId) while it still covers the span; else a clip on the row's
 * ref (refId, or the hinted clip's ref — a split keeps the ref); else, with no ref known,
 * the old first-by-span match. On a single-sequence comp every clip shares one ref, so this
 * picks what the old lookup picked whenever the hinted clip is gone.
 */
export function fillerCutTarget<S extends SeamSeg>(
  segs: readonly S[],
  row: { tauId?: string; refId?: string },
  s0: number,
  s1: number,
): { clip: S | undefined; refId: string | undefined } {
  const covers = (s: S): boolean =>
    s.type === "kept" && s.sourceStart != null && s.sourceEnd != null && s.sourceStart - NEAR <= s0 && s.sourceEnd + NEAR >= s1;
  const own = row.tauId ? segs.find((s) => s.type === "kept" && s.tauId === row.tauId) : undefined;
  const refId = row.refId ?? own?.sourceId;
  if (own && covers(own) && (refId == null || own.sourceId === refId)) return { clip: own, refId };
  const clip = segs.find((s) => covers(s) && (refId == null || s.sourceId === refId));
  return { clip, refId };
}

/**
 * Where a clip's edge goes to close the seam on that side: onto the nearest kept clip of the same
 * source. Read from the segments as they are now, because a row's own numbers do not survive the
 * seam's other face being closed: closing the end of A moves it to B's start, and the row for B's
 * start still names A's old end. A string when there is nothing to close, saying why.
 */
export function closeSeamMove(
  segs: readonly SeamSeg[],
  tauId: string,
  edge: "start" | "end",
): { orig: number; target: number; gap: number } | "clip gone" | "no neighbour" {
  const k = segs.findIndex((s) => s.type === "kept" && s.tauId === tauId);
  const me = segs[k];
  if (me?.sourceStart == null || me.sourceEnd == null) return "clip gone";
  const step = edge === "start" ? -1 : 1;
  for (let j = k + step; j >= 0 && j < segs.length; j += step) {
    const n = segs[j];
    if (n.type !== "kept" || n.sourceId !== me.sourceId || n.sourceStart == null || n.sourceEnd == null) continue;
    const orig = edge === "start" ? me.sourceStart : me.sourceEnd;
    const target = edge === "start" ? n.sourceEnd : n.sourceStart;
    return { orig, target, gap: edge === "start" ? orig - target : target - orig };
  }
  return "no neighbour";
}

/**
 * After a spread put `d` seconds in at a clip's cut: the trim that puts the cut back on its word.
 * null when the clip did not take up the new gap at its end, so nothing is left to do; "look" when
 * it did not stretch as the offer said, and no trim is safe.
 */
export function trimAfterSpread(
  before: { sourceStart: number; sourceEnd: number },
  after: { sourceStart: number; sourceEnd: number },
  edge: "start" | "end",
  d: number,
): { toSrcTime: number } | null | "look" {
  const grew = after.sourceEnd - after.sourceStart - (before.sourceEnd - before.sourceStart);
  if (edge === "end" && Math.abs(grew) <= 0.005) return null;
  if (Math.abs(grew - d) > 0.06 || Math.abs(after.sourceStart - before.sourceStart) > 0.005) return "look";
  return { toSrcTime: edge === "start" ? after.sourceStart + grew : after.sourceEnd - grew };
}
