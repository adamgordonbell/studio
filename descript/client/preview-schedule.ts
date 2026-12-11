/**
 * preview-schedule.ts — the PURE schedule builder for the client preview mixer.
 *
 * No AudioContext, no fetch, no DOM: a deterministic function of resolved window
 * slices + a redact variant + the mix width. This is the whole testable surface
 * of the preview feature (test/preview-schedule.test.ts). The Web Audio wiring
 * that executes a PreviewSchedule lives in preview-player.ts (the untestable
 * boundary); this module never touches it.
 *
 * Coordinate axes (all seconds):
 *  - srcOffset  — into a track's decoded window buffer (what /audition?track=i
 *                 returned for [s0,s1]; sequence-aligned for co-timed tracks, so
 *                 for the podcast corpus srcOffset == destTime on a no-op window).
 *  - destTime   — from schedule start (a local playback clock; window-relative).
 *  - dur        — SOURCE-buffer seconds to read; output span is dur / playbackRate.
 *
 * The mix scale (1/√N for N>1 tracks) is folded into each node's static `gain`,
 * matching the server's readMixWindowRemapped. Redact previews are a gain
 * ENVELOPE over the same immutable buffers (a level dip), NOT a structural cut —
 * the honest caveat surfaced at commit time (see main.ts recheck hint).
 */

/** decoded-buffer id — `${ref}:${trackIdx}` — keys the buffer map handed to the player. */
export function bufferKey(ref: string, trackIdx: number): string {
  return `${ref}:${trackIdx}`;
}

/** One play-slice within the preview window, already resolved into buffer + schedule coords. */
export interface WindowSlice {
  srcOffset: number; // seconds into the decoded track buffer where this slice's audio sits
  destTime: number; // seconds from schedule start to play it
  dur: number; // SOURCE-buffer seconds to read (output span = dur / speed)
  speed: number; // playbackRate; 1 normally (a speed tau's speed; pitch shifts — gated out per-region)
  // Explicit crossfade widths. When absent, fades are inferred from slice adjacency
  // (internal seams fade, edges don't) — the preview mixer's behavior. The reality
  // schedule (reality-schedule.ts) sets them explicitly to mirror the server's
  // concatWithXfade joins, including fades into/out of silence gaps that adjacency
  // inference can't see.
  xfadeIn?: number;
  xfadeOut?: number;
}

/** One track's slices in the window, tagged with the buffer to read them from. */
export interface TrackWindowSlices {
  trackIdx: number;
  bufferKey: string;
  slices: WindowSlice[];
}

/** A redact-variant span (destTime coords) that mutes one track — the A/B gain dip. */
export interface RedactSpan {
  trackIdx: number;
  s0: number; // schedule-relative start (destTime axis)
  s1: number; // schedule-relative end
}

export interface PreviewInput {
  windowSlices: TrackWindowSlices[];
  windowDur: number; // schedule length (window span in output seconds) — the fixed duration
  trackCount: number; // for the 1/√N mix scale
  redacts?: RedactSpan[]; // the redact VARIANT; [] = no-op (A), one entry = redact that lane (B)
  xfadeSec?: number; // default 0.005 — matches server concatWithXfade
}

export interface PreviewNode {
  bufferKey: string; // decoded-buffer id
  srcOffset: number; // seconds into that track's decoded window buffer
  dur: number; // SOURCE seconds to play (post-speed)
  destTime: number; // seconds from schedule start to schedule .start()
  playbackRate: number; // 1, or a speed-tau's speed (varispeed — pitch shifts)
  gain: number; // static node gain (1/√N mix scale folded in)
  gainEnvelope?: { t: number; v: number }[]; // multiplier ramp points, t relative to destTime (redact)
  xfadeIn: number; // equal-power ramp-in seconds (0 at a hard window start)
  xfadeOut: number; // equal-power ramp-out seconds (xfadeSec at cut joins)
}

export interface PreviewSchedule {
  nodes: PreviewNode[];
  duration: number;
}

const DEFAULT_XFADE = 0.005;

/** Output span of a slice on the destTime axis. */
function outDur(sl: WindowSlice): number {
  return sl.dur / sl.speed;
}

/**
 * Build the gain-envelope (multiplier) ramp points for a node whose output span
 * [destTime, destTime+span) overlaps any redact span. Returns undefined when no
 * redact touches this node (so the node keeps its plain static gain). Values are
 * MULTIPLIERS in [0,1] (1 = pass, 0 = mute); the player folds them onto node.gain.
 * A short equal-power ramp (xfade width) de-clicks each edge.
 */
function buildEnvelope(
  destTime: number,
  span: number,
  redacts: RedactSpan[],
  trackIdx: number,
  ramp: number,
): { t: number; v: number }[] | undefined {
  const hits = redacts
    .filter((r) => r.trackIdx === trackIdx && r.s1 > destTime && r.s0 < destTime + span)
    .map((r) => ({ s0: Math.max(r.s0, destTime), s1: Math.min(r.s1, destTime + span) }))
    .filter((r) => r.s1 > r.s0)
    .sort((a, b) => a.s0 - b.s0);
  if (hits.length === 0) return undefined;

  const clamp = (t: number) => Math.max(0, Math.min(span, t));
  const pts: { t: number; v: number }[] = [{ t: 0, v: 1 }];
  for (const h of hits) {
    const a = h.s0 - destTime; // local start of dip
    const b = h.s1 - destTime; // local end of dip
    // ramp 1 → 0 into the dip, hold 0, ramp 0 → 1 out of it.
    pts.push({ t: clamp(a - ramp), v: 1 });
    pts.push({ t: clamp(a), v: 0 });
    pts.push({ t: clamp(b), v: 0 });
    pts.push({ t: clamp(b + ramp), v: 1 });
  }
  pts.push({ t: span, v: 1 });
  // Overlapping dips can interleave out of order; sort (stable) before de-dup so
  // the player never sees a negative-duration segment.
  pts.sort((x, y) => x.t - y.t);
  // De-dup non-monotonic / coincident t (keep the LAST value at a given t so the
  // dip wins over the surrounding pass level when a ramp is clamped to 0/span).
  const dedup: { t: number; v: number }[] = [];
  for (const p of pts) {
    const last = dedup[dedup.length - 1];
    if (last && Math.abs(last.t - p.t) < 1e-9) last.v = p.v;
    else dedup.push({ ...p });
  }
  return dedup;
}

/**
 * Pure builder: resolved per-track window slices + a redact variant → a schedule
 * of AudioBufferSourceNode instructions. Deterministic; no I/O, no DOM.
 */
export function buildPreviewSchedule(input: PreviewInput): PreviewSchedule {
  const xfade = input.xfadeSec ?? DEFAULT_XFADE;
  const redacts = input.redacts ?? [];
  // Mix scale: 1/√N only for N>1, matching readMixWindowRemapped (single track unattenuated).
  const gain = input.trackCount > 1 ? 1 / Math.sqrt(input.trackCount) : 1;

  const nodes: PreviewNode[] = [];
  for (const tw of input.windowSlices) {
    tw.slices.forEach((sl, i) => {
      if (sl.dur <= 0) return;
      const span = outDur(sl);
      // Joins: a crossfade only at an INTERNAL seam between adjacent slices of the
      // same track (a cut join). The first slice and clean window edges get 0.
      // Explicit per-slice widths (reality schedule) override the inference.
      const xfadeIn = sl.xfadeIn ?? (i > 0 ? xfade : 0);
      const xfadeOut = sl.xfadeOut ?? (i < tw.slices.length - 1 ? xfade : 0);
      const rampWidth = Math.max(xfade, 0.003);
      nodes.push({
        bufferKey: tw.bufferKey,
        srcOffset: sl.srcOffset,
        dur: sl.dur,
        destTime: sl.destTime,
        playbackRate: sl.speed,
        gain,
        gainEnvelope: buildEnvelope(sl.destTime, span, redacts, tw.trackIdx, rampWidth),
        xfadeIn,
        xfadeOut,
      });
    });
  }
  // Duration is the fixed window length (silence gaps included), never derived from
  // node reach — a window ending in a spacer must still hold its full duration.
  const reach = nodes.reduce((mx, n) => Math.max(mx, n.destTime + n.dur / n.playbackRate), 0);
  return { nodes, duration: Math.max(input.windowDur, reach) };
}
