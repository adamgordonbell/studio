// client/space-drag.ts — the space between two clips: which one a spot on the fold lane means, how long a
// drag or a key makes it, and the lane while it changes.
//
// In: the laid-out view, a clip's edge or a content x. Out: a space (one there is, or the join one would go
// in), a length, the view to draw. How long a space may be is lib/comp-pause.ts's.
//
// Must not know: the canvas, mouse events, the store, or how a space is saved.

import { spaceLength } from "../lib/comp-pause.js";
import { plus } from "../lib/clock-types.js";
import type { CompT, RefT } from "../lib/clock-types.js";
import { edgeX, layoutSegments, segAtX, type LaidOut, type LayoutOptions } from "../lib/fst/layout.js";
import { isSped, SPED_WHY } from "../lib/fst/sped-clips.js";
import { keptAt, type ViewSegment } from "../lib/fst/types.js";
import type { SpaceSpec } from "../lib/fst/space-edits.js";
import { edgeCands, HANDLE_PX, sharedCut, type EdgeAt, type FoldView } from "./trim-drag.js";

/** The space there is, by its clip, or the clip after the join one would go in. */
export type SpaceAt = SpaceSpec["at"];
type Gap = Extract<ViewSegment, { type: "silence" }>;

/** A space being changed: by a drag, or by a run of keys. */
export interface HeldSpace {
  at: SpaceAt;
  /** seconds: before, and as it would be saved now */
  was: number;
  seconds: number;
  /** the end of it that moves. The other stays where it is on screen */
  side: "start" | "end";
}
/** What a press on the lane takes hold of. */
export type SpaceGrip = Pick<HeldSpace, "at" | "was" | "side">;

/** s — what a key adds or takes off. */
export const SPACE_STEP_S = 0.25;
/** s — what the menu puts in, to be dragged from there. */
export const SPACE_NEW_S = 0.5;
/** CSS px — a cut has a third target, between the two edges, where the clips are drawn at least this tall:
 *  three of 44 px, the least a finger or a tired hand finds. Under it the two edges have half each. */
export const THREE_TARGETS_PX = 132;

export const sameSpace = (a: SpaceAt, b: SpaceAt): boolean => ("gap" in a ? "gap" in b && a.gap === b.gap : "before" in b && a.before === b.before);

const lengthOf = (s: Gap): number => s.outEnd - s.outStart;
/** The one that is there, now. */
export const spaceNow = (segs: readonly ViewSegment[], at: SpaceAt): Gap | null =>
  "gap" in at ? (segs.find((s): s is Gap => s.type === "silence" && s.tauId === at.gap) ?? null) : null;

/** The space on the far side of a clip's edge: null where nothing plays there, so that there is no join. */
export function spaceBeside(segs: readonly ViewSegment[], { segIdx, edge }: EdgeAt): SpaceAt | null {
  const step = edge === "end" ? 1 : -1, clip = keptAt(segs, segIdx);
  for (let j = segIdx + step; j >= 0 && j < segs.length; j += step) {
    const s = segs[j];
    if (s.type === "silence") return { gap: s.tauId };
    if (s.type === "kept") return { before: edge === "end" ? s.tauId : clip.tauId };
  }
  return null;
}

/** The space just before a clip, once an edit has put one there. */
export function gapBefore(segs: readonly ViewSegment[], tauId: string): Gap | null {
  const i = segs.findIndex((s) => s.type === "kept" && s.tauId === tauId);
  const at = i < 0 ? null : spaceBeside(segs, { segIdx: i, edge: "start" });
  return at && spaceNow(segs, at);
}

const grip = (segs: readonly ViewSegment[], at: SpaceAt, side: "start" | "end"): SpaceGrip => {
  const gap = spaceNow(segs, at);
  return { at, side, was: gap ? lengthOf(gap) : 0 };
};

/** Where the space's own end is grabbed at `cx`: inside it, on the side of the edge that is its own. The clip's
 *  side of the same edge is the clip's trim. Null in the middle of a wide one, and off it. */
function ownEnd(v: LaidOut<ViewSegment>, cx: number): SpaceGrip | null {
  const i = segAtX(v.layout, cx), s = v.segs[i];
  if (s?.type !== "silence") return null;
  const { x, w } = v.layout[i], [l, r] = [cx - x, x + w - cx];
  return Math.min(l, r) > HANDLE_PX ? null : grip(v.segs, { gap: s.tauId }, l < r ? "start" : "end");
}

/** The space a press at `cx` takes hold of. `middle`: the pointer is in the middle third of clips tall enough
 *  for three targets; there, where two clips' edges are too near each other for x to part them, it is the
 *  space between that is meant, however short it is. */
export function spaceGrip(v: LaidOut<ViewSegment>, cx: number, middle: boolean): SpaceGrip | null {
  const cut = sharedCut(v.layout, edgeCands(v, cx));
  if (!cut) return ownEnd(v, cx);
  const at = middle ? spaceBeside(v.segs, cut[0]) : null;
  return at && grip(v.segs, at, "end");
}

/** Does this edge share its cut with another clip's, with room for a space between? Where, then. */
export function middleX(v: LaidOut<ViewSegment>, at: EdgeAt): number | null {
  return at.edge === "end" && spaceBeside(v.segs, at) ? edgeX(v.layout, at.segIdx, "end") : null;
}

/** The space with its end `px` further along the lane than where it was taken hold of. */
export function dragSpace<G extends SpaceGrip>(g: G, px: number, pxps: number): G & HeldSpace {
  return { ...g, seconds: spaceLength(g.was + (g.side === "end" ? px : -px) / pxps, g.was) };
}

/** One key press on: a step more or less than it is now. */
export const stepSpace = (h: HeldSpace, dir: 1 | -1): HeldSpace => ({ ...h, seconds: spaceLength(h.seconds + dir * SPACE_STEP_S, h.was) });

const later = <S extends ViewSegment>(s: S, by: number): S =>
  s.type === "kept" || s.type === "silence" ? { ...s, outStart: plus(s.outStart, by), outEnd: plus(s.outEnd, by) } : s.type === "struck" ? { ...s, at: plus(s.at, by) } : s;

/**
 * The view to DRAW while a space changes: it is as long as it would be saved, and all after it plays later or
 * sooner. `gapIdx` is the space in it, -1 while there is none. Null when its place is gone from the timeline.
 */
export function spacePreview(v: LaidOut<ViewSegment> & LayoutOptions & { scrollX: number }, h: HeldSpace): (FoldView & { gapIdx: number }) | null {
  const { at, seconds } = h;
  let segs: ViewSegment[], gapIdx: number;
  if ("gap" in at) {
    gapIdx = v.segs.findIndex((s) => s.type === "silence" && s.tauId === at.gap);
    const gap = v.segs[gapIdx];
    if (gap?.type !== "silence") return null;
    const by = seconds - lengthOf(gap);
    segs = v.segs.map((s, i) => (i < gapIdx ? s : i > gapIdx ? later(s, by) : { ...gap, dur: seconds, outEnd: plus(gap.outStart, seconds) }));
  } else {
    const next = v.segs.findIndex((s) => s.type === "kept" && s.tauId === at.before), clip = v.segs[next];
    if (clip?.type !== "kept") return null;
    if (seconds === 0) return { segs: v.segs.slice(), layout: v.layout.slice(), scrollX: v.scrollX, gapIdx: -1 };
    // no mark or cut material is drawn beside a space (derive-segments.ts)
    let from = next;
    while (from > 0 && !v.segs[from - 1].playable) from--;
    const between = v.segs.slice(from, next).filter((s) => s.type === "struck");
    gapIdx = from + between.length;
    segs = [...v.segs.slice(0, from), ...between, { type: "silence", tauId: "", playable: true, dur: seconds, outStart: clip.outStart, outEnd: plus(clip.outStart, seconds) }, ...v.segs.slice(next).map((s) => later(s, seconds))];
  }
  const { layout } = layoutSegments(segs, v);
  const grew = h.side === "start" ? layout[gapIdx].w - (v.layout[gapIdx]?.w ?? 0) : 0;
  return { segs, layout, scrollX: v.scrollX + grew, gapIdx };
}

/** What a right-click at a place on the lane is about. */
export type SpotAt =
  | { on: "clip"; tauId: string; /** where in the recording the pointer is */ near: RefT; sped: boolean }
  /** `edge`: one of the two that meet there */
  | { on: "join"; at: Extract<SpaceAt, { before: string }>; edge: EdgeAt }
  | { on: "gap"; tauId: string; was: number };

/** Null past the ends of the composition, and on a struck clip. */
export function spotAt(v: LaidOut<ViewSegment> & Pick<LayoutOptions, "pxps">, cx: number): SpotAt | null {
  const join = (edge: EdgeAt): SpotAt | null => {
    const at = spaceBeside(v.segs, edge), gap = at && spaceNow(v.segs, at);
    return gap ? { on: "gap", tauId: gap.tauId, was: lengthOf(gap) } : at && "before" in at ? { on: "join", at, edge } : null;
  };
  const i = segAtX(v.layout, cx), s = v.segs[i];
  if (s?.type === "silence") return { on: "gap", tauId: s.tauId, was: lengthOf(s) };
  // by an edge the join is meant; a space wide enough to point at is not
  const [near] = edgeCands(v, cx), beside = near ? join(near) : null;
  if (beside?.on === "join" || (beside?.on === "gap" && beside.was * v.pxps <= HANDLE_PX)) return beside;
  if (!s || s.type === "struck") return null;
  if (s.type === "kept") return { on: "clip", tauId: s.tauId, sped: isSped(s), near: plus(s.sourceStart, ((cx - v.layout[i].x) / Math.max(1, v.layout[i].w)) * (s.sourceEnd - s.sourceStart)) };
  // cut material, or a mark: the join it is drawn in
  let before = i;
  while (before >= 0 && v.segs[before].type !== "kept") before--;
  return before < 0 ? null : join({ segIdx: before, edge: "end" });
}

/** When a space starts, on the composition: where its listen goes. */
export const spaceStart = (segs: readonly ViewSegment[], at: SpaceAt): CompT | null => {
  if ("gap" in at) return spaceNow(segs, at)?.outStart ?? null;
  const next = segs.find((s) => s.type === "kept" && s.tauId === at.before);
  return next?.type === "kept" ? next.outStart : null;
};

export type MenuDoes = "split" | "space" | "remove";
export interface MenuRow { does: MenuDoes; label: string; title: string; /** it cannot be done here, and `title` is why */ off?: boolean }

/** The rows of the menu there. `why`: what stands in the way of a split, null when it has a place. */
export function menuRows(spot: SpotAt, why: string | null): MenuRow[] {
  const long = (s: number): string => s.toFixed(2) + " s";
  if (spot.on === "gap") return [{ does: "remove", label: "Remove space", title: `take out the ${long(spot.was)} between these clips` }];
  if (spot.on === "join") return [{ does: "space", label: "Add space here", title: `put ${long(SPACE_NEW_S)} between these clips; drag its ends for another length` }];
  const no = spot.sped ? SPED_WHY : why;
  if (no !== null) return (["Split here", "Add space here"] as const).map((label, i) => ({ does: i ? "space" : "split", label, title: no, off: true }));
  return [
    { does: "split", label: "Split here", title: "make two clips of this one at the line, which is between words" },
    { does: "space", label: "Add space here", title: `split at the line and put ${long(SPACE_NEW_S)} there; drag its ends for another length` },
  ];
}
