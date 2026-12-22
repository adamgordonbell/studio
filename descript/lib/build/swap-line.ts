/**
 * swap-line.ts — put ONE draft line's freshly matched clip(s) into an EXISTING composition, leaving
 * every other clip alone. The verb behind `descript swap`.
 *
 * Nothing in a built comp records which draft line a clip came from (no sidecar, no tau metadata;
 * the `--report` file holds match spans, not tau ids, and goes stale at the first hand edit). So
 * the line's clips are found by SOURCE SPAN against a fresh build plan of the same draft:
 *
 *   1. The plan (cli/build-project.ts `planBuild`: the build's matcher + edge placement, nothing
 *      saved) gives every spec and, through `provenance`, the draft segments each one plays. The
 *      line's specs are the run that plays its pieces — widened to whole specs, and to any
 *      neighbouring line merged into the same spec (a contiguous take plays both lines in one
 *      clip; the run is then those lines).
 *   2. The audio specs just before and after that run are the NEIGHBOUR lines, unchanged since
 *      the comp was built. Each is found in the comp as the clip (same media ref) whose source
 *      span overlaps it; of all such pairs the closest in comp order wins.
 *   3. What plays between the end of the previous neighbour's span and the start of the next
 *      one's is the old line: the clips strictly between, plus the tail / head of a neighbour
 *      clip the old take was merged into. That region is replaced with the run's specs, cut at
 *      the plan's own neighbour edges (where a rebuild would cut).
 *
 * Hand edits elsewhere in the comp are untouched: the plan only touches the region clips, the
 * neighbour clips are trimmed (never re-made) and keep their id, gain, speed and effects. Edits
 * INSIDE the old line's region are replaced, by design. The old region's words are compared with
 * the line's text; a poor overlap means the neighbours were mis-found and the plan is refused.
 *
 * Pure: takes the project and the plan's specs, returns Edit[] and a description.
 */

import type { ResolvedProject, Tau } from "../types.js";
import type { Edit, TauSpec } from "../store/types.js";
import type { ScriptSegment } from "../script.js";
import { stripContinuation } from "./draft-model.js";
import type { SpecProvenance } from "./build-composition-edits.js";
import { audioTaus, findComp, FRAME } from "../comp-edits.js";
import { buildSpecText } from "../store/apply-edits.js";
import { pullComp } from "../comp-roundtrip/pull.js";
import { formatTimeHundredths } from "../utils.js";

type AudioTau = Tau & { audioSegment: NonNullable<Tau["audioSegment"]> };

export interface SwapPlan {
  comp: string;
  /** The line's specs from the plan, as they will be written (text set). */
  newSpecs: TauSpec[];
  /** Draft segments the run plays (the line, plus any neighbour merged into its clips). */
  segments: ScriptSegment[];
  /** Comp clips the old line occupied: [index among audio taus, id, role]. */
  region: { idx: number; id: string; role: "replace" | "remove" | "trim-end" | "trim-start" | "split" }[];
  oldWords: string[];
  newWords: string[];
  /** Share of the line's words found in the old region, in order (LCS / line words). */
  overlap: number;
  /** Share of the old region's words that are the line's (LCS / old words): low when the region
   *  also holds another line — e.g. a neighbour whose take in the comp is stale. */
  purity: number;
  edits: Edit[];
  /** True when the comp already plays exactly the new specs there. */
  unchanged: boolean;
  describe: string[];
}

const end = (s: { offset: number; duration: number }): number => s.offset + s.duration;
/** Word-compare key for the overlap check (both sides go through it; lib/build may not import lib/text). */
const key = (w: string): string => w.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
const words = (s: string): string[] => s.split(/\s+/).map(key).filter(Boolean);

function lcs(a: string[], b: string[]): number {
  const dp = new Array(b.length + 1).fill(0);
  for (const x of a) {
    let prev = 0;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = x === b[j - 1] ? prev + 1 : Math.max(dp[j], dp[j - 1]);
      prev = tmp;
    }
  }
  return dp[b.length];
}

/** A piece of an existing clip, keeping everything about it but the span. Effects only on the piece
 *  that keeps the clip's id (`keepsId`) — a copy on a second piece would duplicate effect ids. */
function pieceOf(t: AudioTau, s0: number, s1: number, keepsId = true): TauSpec {
  const a = t.audioSegment;
  return {
    mediaRefId: a.mediaRefId,
    offset: s0,
    duration: s1 - s0,
    speed: a.speed,
    gain: a.gain,
    effects: keepsId ? a.effects : undefined,
    isBlocked: t.isBlocked || undefined,
    suppressAutoMerge: true,
  };
}

/** Refuse below these (swap --force overrides): the region found is not this line's old take. */
export const MIN_OVERLAP = 0.5;
export const MIN_PURITY = 0.75;

export function planSwap(
  project: ResolvedProject,
  compName: string,
  specs: TauSpec[],
  provenance: SpecProvenance,
  lineSegs: ScriptSegment[],
): SwapPlan {
  const rc = findComp(project, compName);
  const comp = rc.composition.name ?? compName;

  // 1. The run of specs that plays the line (widened over merged neighbours).
  const segs = new Set(lineSegs);
  let r0 = -1,
    r1 = -1;
  for (let grew = true; grew; ) {
    grew = false;
    const hit = specs.map((s, i) => ((provenance.get(s) ?? []).some((g) => segs.has(g)) ? i : -1)).filter((i) => i >= 0);
    if (hit.length === 0) throw new Error(`the build plan emits no clip for this line (no match? see the [MISS]/[SCRIPT] lines above)`);
    r0 = hit[0];
    r1 = hit[hit.length - 1];
    for (let i = r0; i <= r1; i++) {
      for (const g of provenance.get(specs[i]) ?? []) {
        if (!segs.has(g)) {
          segs.add(g);
          grew = true;
        }
      }
    }
  }
  const run = specs.slice(r0, r1 + 1);
  if (run.some((s) => !s.mediaRefId || s.offset == null || s.duration == null)) {
    throw new Error(`the build plan places this line as a text-only clip (no audio matched) — nothing to swap in`);
  }
  // Draft order (the run's specs are in draft order; the Set is in discovery order).
  const order = new Map<ScriptSegment, number>();
  for (const sp of run) for (const g of provenance.get(sp) ?? []) if (!order.has(g)) order.set(g, order.size);
  const segments = [...segs].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));

  // 2. Neighbours: the nearest audio specs either side, found in the comp by source overlap.
  const prev = specs.slice(0, r0).reverse().find((s) => s.mediaRefId && s.offset != null && s.duration != null);
  const next = specs.slice(r1 + 1).find((s) => s.mediaRefId && s.offset != null && s.duration != null);
  const A = audioTaus(rc).filter((t): t is AudioTau => !!t.audioSegment);
  // A clip holds a neighbour when they share at least half the shorter of the two spans (and more
  // than a frame). Snapped edges of consecutive lines touch, or overlap by a few hundred ms (one episode
  // has 0.08 s and 0.19 s ones); a sliver like that is not holding.
  const holds = (t: AudioTau, s: TauSpec): boolean => {
    if (t.audioSegment.mediaRefId !== s.mediaRefId) return false;
    const shared = Math.min(end(t.audioSegment), s.offset! + s.duration!) - Math.max(t.audioSegment.offset, s.offset!);
    return shared > FRAME && shared >= 0.5 * Math.min(t.audioSegment.duration, s.duration!);
  };
  const Ps = prev ? A.map((t, i) => (holds(t, prev) ? i : -1)).filter((i) => i >= 0) : [-1];
  const Ns = next ? A.map((t, i) => (holds(t, next) ? i : -1)).filter((i) => i >= 0) : [A.length];
  if (Ps.length === 0) throw new Error(`the line before it (${formatTimeHundredths(prev!.offset!)}–${formatTimeHundredths(end(prev as { offset: number; duration: number }))}) is not in "${comp}" as the draft now places it — swap that line first if its take changed (pin), else the comp was built from another draft or flags`);
  if (Ns.length === 0) throw new Error(`the line after it (${formatTimeHundredths(next!.offset!)}–${formatTimeHundredths(end(next as { offset: number; duration: number }))}) is not in "${comp}" as the draft now places it — swap that line first if its take changed (pin), else the comp was built from another draft or flags`);
  let P = -1,
    N = -1;
  for (const p of Ps) for (const n of Ns) if (n >= p && (N < 0 || n - p < N - P)) [P, N] = [p, n];
  if (N < 0) throw new Error(`"${comp}" plays the neighbouring lines out of order — can't place the line between them`);

  const prevEnd = prev ? end(prev as { offset: number; duration: number }) : -Infinity;
  const nextStart = next ? next.offset! : Infinity;
  const pT = P >= 0 ? A[P] : undefined;
  const nT = N < A.length ? A[N] : undefined;
  const pTail = pT && end(pT.audioSegment) > prevEnd + FRAME; // old line merged onto the previous clip
  const nHead = nT && nT.audioSegment.offset < nextStart - FRAME; // … or onto the next one
  const middle = A.slice(P + 1, N);

  // The old region's words (pull map: every word the comp plays, with its clip and source time).
  const { map } = pullComp(project, comp);
  const midIds = new Set(middle.map((t) => t.id));
  const oldWords = map.words
    .filter(
      (w) =>
        midIds.has(w.tau) ||
        (pT && w.tau === pT.id && w.s >= prevEnd - 1e-3 && (P !== N || w.s < nextStart)) ||
        (nT && P !== N && w.tau === nT.id && w.s < nextStart - 1e-3),
    )
    .map((w) => key(w.t))
    .filter(Boolean);
  const newWords = segments.flatMap((g) => words(stripContinuation(g.text)));
  const common = lcs(oldWords, newWords);
  const overlap = newWords.length ? common / newWords.length : 0;
  const purity = oldWords.length ? common / oldWords.length : 1;

  // Text exactly as a rebuild writes it (addComposition's rule), so the clip pairs with its words.
  const newSpecs = run.map((s) => ({ ...s, text: buildSpecText(project, s), prependText: undefined, continuesAsParagraph: undefined }));

  const region: SwapPlan["region"] = [];
  const edits: Edit[] = [];
  if (P === N && pT) {
    // One clip held the previous line, the old take and the next line: split it around the new take.
    const a = pT.audioSegment;
    const pieces = [
      ...(prevEnd > a.offset + FRAME ? [pieceOf(pT, a.offset, prevEnd)] : []),
      ...newSpecs,
      ...(end(a) > nextStart + FRAME ? [pieceOf(pT, nextStart, end(a), false)] : []),
    ];
    edits.push({ type: "replaceTau", tauId: pT.id, newTaus: pieces });
    region.push({ idx: P, id: pT.id, role: "split" });
  } else {
    if (pT && pTail) {
      edits.push({ type: "replaceTau", tauId: pT.id, newTaus: [pieceOf(pT, pT.audioSegment.offset, prevEnd)] });
      region.push({ idx: P, id: pT.id, role: "trim-end" });
    }
    if (middle.length > 0) {
      // The first old clip becomes the new take (it keeps its id, so a heading marker or card
      // anchored at the line stays with it); the rest go.
      edits.push({ type: "replaceTau", tauId: middle[0].id, newTaus: newSpecs });
      region.push({ idx: P + 1, id: middle[0].id, role: "replace" });
      middle.slice(1).forEach((t, k) => {
        edits.push({ type: "replaceTau", tauId: t.id, newTaus: [] });
        region.push({ idx: P + 2 + k, id: t.id, role: "remove" });
      });
    } else if (pT) {
      edits.push({ type: "insertTaus", afterTauId: pT.id, newTaus: newSpecs });
    } else if (nT) {
      // Line at the very start and the old take merged into the next clip: lead that clip with it.
      edits.push({ type: "replaceTau", tauId: nT.id, newTaus: [...newSpecs, pieceOf(nT, nextStart, end(nT.audioSegment), false)] });
      region.push({ idx: N, id: nT.id, role: "split" });
    } else {
      throw new Error(`"${comp}" has no audio clips`);
    }
    if (nT && nHead && !(middle.length === 0 && !pT)) {
      edits.push({ type: "replaceTau", tauId: nT.id, newTaus: [pieceOf(nT, nextStart, end(nT.audioSegment))] });
      region.push({ idx: N, id: nT.id, role: "trim-start" });
    }
  }

  // Already there? Region = exactly the new specs, no neighbour trims.
  const unchanged =
    !pTail &&
    !nHead &&
    middle.length === newSpecs.length &&
    middle.every((t, i) => {
      const a = t.audioSegment, s = newSpecs[i];
      return a.mediaRefId === s.mediaRefId && Math.abs(a.offset - s.offset!) < 1e-3 && Math.abs(end(a) - (s.offset! + s.duration!)) < 1e-3;
    });

  const span = (a: { offset: number; duration: number }) => `${formatTimeHundredths(a.offset)}–${formatTimeHundredths(end(a))}`;
  const head = (ws: string[]) => (ws.join(" ").length > 90 ? ws.join(" ").slice(0, 89) + "…" : ws.join(" "));
  const describe: string[] = [];
  describe.push(`clips the old take occupies in "${comp}" (audio-tau index, source span):`);
  if (region.length === 0) describe.push(`  (none — the line isn't in the comp; the new take is inserted after #${P})`);
  for (const r of region) describe.push(`  #${String(r.idx).padStart(3)} ${span(A[r.idx].audioSegment).padEnd(17)} ${r.role}`);
  describe.push(`old words: ${head(oldWords)}`);
  describe.push(`new take:  ${newSpecs.map((s) => span(s as { offset: number; duration: number })).join(" + ")}`);
  describe.push(`new words: ${head(newWords)}`);
  describe.push(`line words found in the old region: ${(overlap * 100).toFixed(0)}%; old-region words that are the line's: ${(purity * 100).toFixed(0)}%`);
  if (segments.length > lineSegs.length) describe.push(`(the new take is contiguous with a neighbouring line, so their shared clip is swapped as one: ${segments.length} draft pieces)`);
  return { comp, newSpecs, segments, region, oldWords, newWords, overlap, purity, edits, unchanged, describe };
}
