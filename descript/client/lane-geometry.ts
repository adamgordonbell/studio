// client/lane-geometry.ts — where things are on the source panel, and what a pointer there can grab.
//
// In: the window [w0, w1] of sequence time across the canvas, the lanes' audio spans and gap
// kinds, the composition's segments, and a pointer position in CSS px. Out: the window to show,
// the cut lines of each lane, and the edge or removed band under the pointer with the range a
// drag may cover.
//
// Must not know: the canvas, mouse events, the store, or what a gesture commits. The window is
// sequence time; cut lines and spans on it are that as plain numbers.

import { between, earlier, later, plus, asSeq, refAsSeq } from "../lib/clock-types.js";
import type { CompT, RefT, SeqT } from "../lib/clock-types.js";
import { laneGaps, LANE_GAP_MIN_S, type GapKind, type LaneGap } from "../lib/fst/lane-gaps.js";
import { roomAround, spedInSource } from "../lib/fst/sped-clips.js";
import type { LaidOut } from "../lib/fst/layout.js";
import type { SegLike, SrcEdgeHit } from "./store.js";

type Span = [number, number];
export interface Win { w0: SeqT; w1: SeqT }

/** Hit radius (CSS px) of a cut line or a selection edge. */
export const SRC_HANDLE_PX = 7;
/** Smallest span an edge drag silences or restores (seconds). */
export const SRC_MIN = 0.03;
/** Two times this close are one cut line. */
const SAME = 1e-3;

export const timeAtX = (w: Win, x: number, width: number): SeqT => plus(w.w0, (x / width) * (w.w1 - w.w0));
/** How much time `px` spans, for hit radii. */
export const pxToSec = (w: Win, px: number, width: number): number => (px / width) * (w.w1 - w.w0);

/**
 * The source time under the composition playhead: in the selected clip `s` if it holds the
 * head, else in any clip of the same recording that does, else held to the selected clip. An
 * armed band parks the head one roll-in before the finding, which can be in the previous clip.
 * The window and the playhead both read this, so they agree.
 */
export function srcAnchor(segs: readonly SegLike[], s: SegLike, head: CompT): RefT {
  if (s.outStart !== undefined && head >= s.outStart && head <= s.outEnd!) return plus(s.sourceStart!, head - s.outStart);
  for (const k of segs) {
    if (k.type !== "kept" || k.sourceId !== s.sourceId || k.outStart == null || k.outEnd == null || k.sourceStart == null) continue;
    if (head >= k.outStart && head <= k.outEnd) return plus(k.sourceStart, head - k.outStart);
  }
  if (s.outStart === undefined) return between(s.sourceStart!, s.sourceEnd!);
  return later(s.sourceStart!, earlier(s.sourceEnd!, plus(s.sourceStart!, head - s.outStart)));
}

/**
 * The window of a panel that follows the fold lane, at the fold's zoom. With the playhead on
 * screen the two playheads share an x (`headX`: the head's content x on the fold lane, -1 when it
 * has none). With it off screen the panel follows what the fold lane shows: the clip under the
 * middle of the view, or the nearest one on screen, preferring the selected clip's recording.
 */
export function lockedWindow(
  v: LaidOut<SegLike> & { pxps: number; scrollX: number }, s: SegLike, head: CompT, headX: number, width: number,
): Win {
  const span = Math.max(0.5, width / v.pxps), anchor = srcAnchor(v.segs, s, head), topX = headX - v.scrollX;
  const from = (at: RefT): Win => { const w0 = later(asSeq(0), refAsSeq(at)); return { w0, w1: plus(w0, span) }; };
  if (topX >= 0 && topX <= width) return from(plus(anchor, -topX / v.pxps));
  const midX = v.scrollX + width / 2;
  let best: { src: RefT; x: number } | null = null, bestD = Infinity;
  for (let i = 0; i < v.layout.length; i++) {
    const L = v.layout[i], k = v.segs[i];
    if (!k || k.type !== "kept" || k.sourceStart == null || L.w <= 0 || L.x + L.w < v.scrollX || L.x > v.scrollX + width) continue;
    const x = Math.max(L.x, Math.min(L.x + L.w, midX)), d = Math.abs(x - midX) + (k.sourceId === s.sourceId ? 0 : 1e9);
    if (d < bestD) { bestD = d; best = { src: plus(k.sourceStart, (x - L.x) / v.pxps), x: x - v.scrollX }; }
  }
  return from(best ? plus(best.src, -best.x / v.pxps) : plus(anchor, -width / 2 / v.pxps));
}

/** The window of a focused panel, centred on `center` at its own zoom. */
export function focusedWindow(center: SeqT, pxps: number, width: number): Win {
  const span = Math.max(0.5, width / pxps), w0 = later(asSeq(0), plus(center, -span / 2));
  return { w0, w1: plus(w0, span) };
}

/** The times in the window, sorted, one per millisecond. */
function cutLines(times: Iterable<number | null | undefined>, { w0, w1 }: Win): number[] {
  const byMs = new Map<string, number>();
  for (const t of times) {
    if (t == null || t < w0 || t > w1) continue;
    const key = t.toFixed(3);
    if (!byMs.has(key)) byMs.set(key, t);
  }
  return [...byMs.values()].sort((a, b) => a - b);
}

/** Every edge of the composition's clips on recording `ref`. */
export function clipCuts(segs: readonly SegLike[], ref: string | null, win: Win): number[] {
  return cutLines(segs.flatMap((k) => (k.type === "kept" && (k.sourceId ?? null) === ref ? [k.sourceStart, k.sourceEnd] : [])), win);
}

/** The cut lines one lane can grab: the clip edges it has audio at, plus the ends of its own
 *  audio (a silence made on this lane alone shows up only there). None inside a sped clip. */
export function laneCuts(segs: readonly SegLike[], ref: string | null, spans: readonly Span[], win: Win): number[] {
  const hasAudio = (t: number): boolean => spans.some(([a, b]) => a - 1e-6 <= t && t <= b + 1e-6);
  const sped = spedInSource(segs, ref);
  return cutLines([...clipCuts(segs, ref, win).filter(hasAudio), ...spans.flat()].filter((t) => roomAround(sped, t)), win);
}

/** The lanes as drawn, in CSS px and sequence time. */
export interface Lanes {
  NT: number;
  cssH: number;
  rulerCss: number;
  /** cut lines per lane */
  laneCuts: number[][];
  /** audio spans per lane, in time order */
  taus: Span[][];
  /** the kind of each gap between those spans, per lane */
  gapKinds: GapKind[][] | undefined;
  /** stretches played by sped clips: nothing there may be edited */
  sped: Span[];
  win: Win;
}

/** The lane under y; -1 over the ruler or past the last lane. */
export function laneAtY({ NT, cssH, rulerCss }: Pick<Lanes, "NT" | "cssH" | "rulerCss">, y: number): number {
  if (!NT || y < rulerCss) return -1;
  const lane = Math.floor((y - rulerCss) / ((cssH - rulerCss) / NT));
  return lane >= NT ? -1 : lane;
}

export const gapsOnLane = (l: Pick<Lanes, "taus" | "gapKinds">, lane: number): LaneGap[] =>
  laneGaps(l.taus[lane] ?? [], l.gapKinds?.[lane]);

/**
 * How far a drag that starts on cut line `cut` may go: through the audio on one side (silence
 * it) and, when a removed band borders the cut, through that band on the other (bring it back).
 * `gapDir` is the side the band is on: 1 right, -1 left, 0 none.
 *
 * A gap that is not restorable counts as absent, so no drag can enter it: there is no audio
 * under a spacer, and resizing one side of a spread pair desyncs the speakers.
 */
export function edgeRange(l: Pick<Lanes, "taus" | "gapKinds">, lane: number, cut: number): SrcEdgeHit | null {
  const spans = l.taus[lane] ?? [], gaps = gapsOnLane(l, lane);
  let left = -1, right = -1;
  for (const [i, [a, b]] of spans.entries()) {
    if (a + SAME < cut && cut < b - SAME) return { lane, cut, lo: a, hi: b, gapDir: 0 };
    if (Math.abs(b - cut) < SAME) left = i;
    if (Math.abs(a - cut) < SAME) right = i;
  }
  if (left >= 0 && right >= 0) return { lane, cut, lo: spans[left][0], hi: spans[right][1], gapDir: 0 };
  if (left >= 0) {
    const g = gaps[left], open = !!g && g.end - cut > LANE_GAP_MIN_S && g.restorable;
    return { lane, cut, lo: spans[left][0], hi: open ? g.end : cut, gapDir: open ? 1 : 0 };
  }
  if (right >= 0) {
    const g = gaps[right - 1], open = !!g && cut - g.start > LANE_GAP_MIN_S && g.restorable;
    return { lane, cut, lo: open ? g.start : cut, hi: spans[right][1], gapDir: open ? -1 : 0 };
  }
  return null;
}

/** The nearest cut line a drag can act on, held clear of sped clips; null when none is in reach. */
export function edgeAt(l: Lanes, x: number, y: number, width: number): SrcEdgeHit | null {
  const lane = laneAtY(l, y);
  if (lane < 0) return null;
  const t = timeAtX(l.win, x, width);
  let best: SrcEdgeHit | null = null, bd = pxToSec(l.win, SRC_HANDLE_PX, width);
  for (const cut of l.laneCuts[lane] ?? []) {
    const d = Math.abs(t - cut);
    if (d > bd) continue;
    const range = edgeRange(l, lane, cut);
    if (range) { bd = d; best = range; }
  }
  const room = best && roomAround(l.sped, best.cut);
  if (!best || !room) return null;
  const lo = Math.max(best.lo, room[0]), hi = Math.min(best.hi, room[1]);
  return hi - lo < SRC_MIN ? null : { ...best, lo, hi };
}

/** The gap under the pointer, of any kind; not one a sped clip plays over, where bringing audio
 *  back would change that clip. */
export function bandAt(l: Lanes, x: number, y: number, width: number): { lane: number; gl: number; gr: number } | null {
  const lane = laneAtY(l, y);
  if (lane < 0) return null;
  const t = timeAtX(l.win, x, width);
  const g = gapsOnLane(l, lane).find(({ start, end }) =>
    end - start >= LANE_GAP_MIN_S && !l.sped.some(([a, b]) => a < end && b > start) && t > start && t < end);
  return g ? { lane, gl: g.start, gr: g.end } : null;
}

/** The recording under a removed band: the file span [start, end] on that mic's clock. Null when
 *  no removed span covers the band or the span has no known place in the file. */
export function rawUnderGap(
  removed: readonly { seq: Span; raw: Span | null }[] | undefined, gl: number, gr: number,
): Span | null {
  const mid = (gl + gr) / 2, slack = 0.03;
  return removed?.find((s) => mid >= s.seq[0] - slack && mid <= s.seq[1] + slack)?.raw ?? null;
}

/** Ruler step in seconds for a window this long. */
export function srcRulerStep(span: number): number {
  const steps = [[10, 1], [30, 2], [120, 5], [300, 15], [900, 30], [1800, 60], [3600, 300]];
  return steps.find(([upTo]) => span <= upTo)?.[1] ?? 600;
}

/** Does any label touch the window? `labels` is sorted by start. */
export function labelsInView(labels: readonly { start: number; end: number }[], { w0, w1 }: Win): boolean {
  for (const t of labels) {
    if (t.start > w1) return false;
    if (t.end >= w0) return true;
  }
  return false;
}
