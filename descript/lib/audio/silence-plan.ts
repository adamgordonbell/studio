/**
 * silence-plan.ts — the silence trim as a PLAN: one item per silent region, each carrying
 * its own edits, a stable identity, and what it saves. Pure (energy in, edits out), so the
 * same plan feeds three consumers:
 *
 *   - the `silence` CLI op (compute-trim-edits.ts): applies the batch, minus dismissed items
 *   - the tau-silence lint rule: one Problems row per item, so the trims can be reviewed
 *     (audition the gap in context) and dismissed before any batch runs
 *   - FST's /edit/trim-silence: one row's edits, or the batch of every un-dismissed row
 *
 * Why per-region planning is separate from the batch: `planEdits` merges every cut that
 * lands on one clip into a single split, so the batch edits can't be split back out per
 * region. Each item is therefore planned alone (its edits are what a one-row apply uses),
 * and the batch is planned again over the un-dismissed regions together (what the CLI op
 * always did). The two agree on every cut; the batch just expresses several cuts on one
 * clip as one replaceTau.
 *
 * Identity: the energy region's edges move with the local threshold (a neighbouring edit
 * changes the window), so a dismissal keyed on them would slip. The ALIGNED WORD GAP the
 * cut sits in — last word end → next word start, on the clip's ref clock — does not move,
 * so it is the `run` identity (finding-id.ts), with the removed span as s0/s1.
 */
import type { Tau, SilentRegion, TauEdit, ResolvedProject, RenderedAudio, AudioTau } from "../types.js";
import { audioTauAt } from "../types.js";
import type { Edit } from "../store/types.js";
import { playedLen, plus, type PlayDur, type RefT } from "../clock-types.js";
import { renderedDuration } from "../coordinate-clock.js";
import { computeAdaptiveThreshold, computeLocalThreshold, type EnergyMap } from "./audio-energy.js";
import { renderAudio, buildTauMap, findSilentRegions, outsidePauses } from "./render.js";
import { planEdits, silencesBetweenWords, type WordTimingMap } from "./trim-silence.js";
import { breathsIn, without, type Breath } from "./breaths.js";
import { candidates, maxEndTo, valueRange } from "../span-index.js";
import { trimEditsToStoreEdits } from "./trim-silence-edits.js";

// --- Constants (shared with trim-silence.ts / compute-trim-edits.ts) ---
export const MIN_SILENCE = 0.8;
export const FRONT_PAD = 0.35;
export const BACK_PAD = 0.15;

export type SilenceKind = "shrink" | "split" | "remove";

export interface SilenceItem {
  /** The silent region on the comp clock. */
  region: SilentRegion;
  /** What the cut does to the clip it lands in (the first clip, if it straddles a seam). */
  kind: SilenceKind;
  tauId: string;
  /** That clip's media ref: what `srcStart`, `srcEnd` and `run` are times on. */
  refId: string;
  /** Removed span on the clip's ref clock — the legacy identity (s0/s1). */
  srcStart: number;
  srcEnd: number;
  /** The aligned word gap the cut sits in (ref clock) — the drift-proof identity (`run`).
   *  Absent when no words bound the gap (then s0/s1 is all there is). */
  run?: [number, number];
  /** Output seconds this region's cut removes. */
  saved: PlayDur;
  /** Output seconds of gap that STAY after the cut (front + back pad). */
  keep: number;
  /** This region's edits alone — what a one-row apply posts. */
  edits: Edit[];
  ignored: boolean;
}

export interface SilencePlan {
  audio: RenderedAudio;
  regions: SilentRegion[];
  totalSilence: PlayDur;
  /** One per region that yields a cut (a region the pads consume yields none). */
  items: SilenceItem[];
  /** The batch: every un-ignored region planned together. */
  tauEdits: TauEdit[];
  edits: Edit[];
  /** Output seconds the batch removes. */
  saved: PlayDur;
  ignored: number;
}

export interface SilencePlanOptions {
  silenceThreshold?: number;
  minSilence?: number;
  frontPad?: number;
  backPad?: number;
  /**
   * Keep every breath whole (breaths.ts): a trim shortens the quiet around one, and a loud one ends the pause.
   * Off unless asked. Without it a trim cuts the middle of the pause, breath or not, as every project so far was
   * trimmed: on whole recordings hundreds of pauses would be planned another way.
   */
  keepBreaths?: boolean;
  /** A dismissed region is listed (ignored: true) but left out of the batch. */
  isIgnored?: (gap: Pick<SilenceItem, "refId" | "srcStart" | "srcEnd" | "run">) => boolean;
}

/** Per-mediaRefId word timings, from the resolved project's formattedWords. Composition
 *  taus reference sequence mediaRefIds, so both levels go in (sequence first). */
export function buildWordTimingMap(project: ResolvedProject): WordTimingMap {
  const map: WordTimingMap = new Map();
  for (const seq of project.sequences) {
    if (seq.formattedWords?.length) map.set(seq.mediaRef.id, seq.formattedWords);
  }
  for (const track of project.tracks) {
    if (track.formattedWords?.length && !map.has(track.mediaRef.id)) map.set(track.mediaRef.id, track.formattedWords);
  }
  return map;
}

/** Threshold: explicit override > local/windowed (default) > global (escape hatch). The
 *  global p90 cutoff lands near median speech on mixed-loudness material and trims quiet
 *  speech; the local threshold tracks each passage. SILENCE_FRACTION default 0.3 — tuned
 *  2026-07-11 against Descript's own "Shorten word gaps" (see compute-trim-edits.ts
 *  history): 0.2 missed 106 gaps the benchmark cut; 0.3 recovers the recoverable ones
 *  without the fragmentation a lower minSilence costs. */
export function silenceThresholdFor(audio: RenderedAudio, override?: number): number | Float64Array {
  if (override != null) return override;
  if (process.env.TRIM_THRESHOLD === "global") return computeAdaptiveThreshold(audio.samples);
  const frac = process.env.SILENCE_FRACTION ? parseFloat(process.env.SILENCE_FRACTION) : 0.3;
  return computeLocalThreshold(audio.samples, audio.sampleRate, frac);
}

/** Output seconds a tau edit removes (keeps preserve the tau's speed). */
function savedBy(edit: TauEdit, { audioSegment: as }: AudioTau): PlayDur {
  const speed = as.speed || 1;
  if (edit.type === "remove") return renderedDuration(as);
  if (edit.type === "shrink") return playedLen(as.duration - edit.newDuration, speed);
  return playedLen(as.duration - edit.keeps.reduce((s, k) => s + k.duration, 0), speed);
}

/** The source spans a tau edit removes from its clip, ascending. */
function removedSpans(edit: TauEdit, { audioSegment: as }: AudioTau): [RefT, RefT][] {
  const a0 = as.offset;
  const a1 = plus(as.offset, as.duration);
  if (edit.type === "remove") return [[a0, a1]];
  const keeps = edit.type === "shrink" ? [{ offset: edit.newOffset, duration: edit.newDuration }] : edit.keeps;
  const out: [RefT, RefT][] = [];
  let cursor: RefT = a0;
  for (const k of keeps) {
    if (k.offset > cursor + 0.001) out.push([cursor, k.offset]);
    cursor = plus(k.offset, k.duration);
  }
  if (a1 > cursor + 0.001) out.push([cursor, a1]);
  return out;
}

/** What a plan's batch takes out of each clip, on the clip's own source clock. */
export const removedBy = (plan: Pick<SilencePlan, "tauEdits">, taus: Tau[]): { clip: string; s0: RefT; s1: RefT }[] =>
  plan.tauEdits.flatMap((e) => { const tau = audioTauAt(taus, e.tauIndex); return removedSpans(e, tau).map(([s0, s1]) => ({ clip: tau.id, s0, s1 })); });

const startOf = (w: { startTime: number }) => w.startTime;
const endOf = (w: { endTime: number }) => w.endTime;

/** The aligned word gap around [s0,s1] on the ref's clock: last word ending at or before
 *  s0 → first word starting at or after s1. Undefined when either side has no word. */
export function wordGapAround(words: WordTimingMap, refId: string, s0: number, s1: number): [number, number] | undefined {
  const ws = words.get(refId);
  if (!ws) return undefined;
  // Of the words, only these few can end around s0; every one before them ended by then, the last
  // of those at the running maximum. (A list out of order is read whole: lib/span-index.ts.)
  const s0Late = s0 + 0.001, s1Early = s1 - 0.001;
  const maxEnd = maxEndTo(ws, "start-end", startOf, endOf);
  const [from, to] = maxEnd ? candidates(ws, "start-end", startOf, endOf, s0Late, s0Late + 0.001, true) : [0, ws.length];
  let lastEnd = maxEnd && from > 0 ? maxEnd[from - 1] : -Infinity;
  for (let i = from; i < to; i++) if (ws[i].endTime <= s0Late && ws[i].endTime > lastEnd) lastEnd = ws[i].endTime;
  let nextStart = Infinity;
  for (let i = maxEnd ? valueRange(ws, "start", startOf, s1Early, Infinity)[0] : 0; i < ws.length; i++) {
    if (ws[i].startTime >= s1Early && ws[i].startTime < nextStart) nextStart = ws[i].startTime;
    if (maxEnd && nextStart < Infinity) break;
  }
  return lastEnd > -Infinity && nextStart < Infinity ? [lastEnd, nextStart] : undefined;
}

/** The trims of these items of a plan and no others, together. `options`: those the plan was made with. */
export function planChosen(taus: Tau[], energyMap: EnergyMap, words: WordTimingMap, chosen: Iterable<Pick<SilenceItem, "refId" | "srcStart" | "srcEnd">>, options: Omit<SilencePlanOptions, "isIgnored"> = {}): SilencePlan {
  const key = (g: Pick<SilenceItem, "refId" | "srcStart" | "srcEnd">) => `${g.refId} ${g.srcStart} ${g.srcEnd}`, keys = new Set([...chosen].map(key));
  return planSilence(taus, energyMap, words, { ...options, isIgnored: (g) => !keys.has(key(g)) });
}

export function planSilence(
  taus: Tau[],
  energyMap: EnergyMap,
  words: WordTimingMap,
  options: SilencePlanOptions = {},
): SilencePlan {
  const { minSilence = MIN_SILENCE, frontPad = FRONT_PAD, backPad = BACK_PAD, isIgnored, keepBreaths = false } = options;
  const audio = renderAudio(taus, energyMap);
  const mapping = buildTauMap(taus, audio.sampleRate);
  const threshold = silenceThresholdFor(audio, options.silenceThreshold);
  // each silence is its own row, so what a row says is silent has no word in it
  // (nor a pause somebody put there: each side of it counts by itself)
  const found = silencesBetweenWords(outsidePauses(findSilentRegions(audio, threshold, minSilence), taus, minSilence), taus, words);
  const breaths: Breath[] = [];
  const regions = !keepBreaths ? found : found.flatMap((region) => {
    const here = breathsIn(audio, region), loud = here.filter((b) => b.loud);
    breaths.push(...here);
    if (loud.length === 0) return [region];
    return without(region, loud).map((r) => ({ ...r, duration: r.end - r.start })).filter((r) => r.duration >= minSilence);
  });
  const totalSilence = regions.reduce((s, r) => s + r.duration, 0);

  const items: SilenceItem[] = [];
  const batchRegions: SilentRegion[] = [];
  for (const region of regions) {
    const te = planEdits([region], mapping, audio, words, frontPad, backPad, breaths);
    if (te.length === 0) continue; // pads consumed it, or the clamped cut is under MIN_REMOVAL
    // Identity from the LARGEST removed span of the first (earliest) clip the region cuts —
    // `planEdits` sorts descending by tau index, so take the last entry.
    const first = te[te.length - 1];
    const tau = audioTauAt(taus, first.tauIndex);
    const spans = removedSpans(first, tau);
    // Word-snapping can leave a split whose keeps touch (nothing removed, nothing saved) —
    // a no-op edit, not a gap worth a row.
    if (spans.length === 0) continue;
    const [srcStart, srcEnd] = spans.reduce((a, b) => (b[1] - b[0] > a[1] - a[0] ? b : a));
    const refId = tau.audioSegment.mediaRefId;
    const run = wordGapAround(words, refId, srcStart, srcEnd);
    const saved = te.reduce((s, e) => s + savedBy(e, audioTauAt(taus, e.tauIndex)), 0);
    if (!(saved > 0.001)) continue;
    const ignored = !!isIgnored?.({ refId, srcStart, srcEnd, run });
    items.push({
      region,
      kind: first.type,
      tauId: tau.id,
      refId,
      srcStart,
      srcEnd,
      run,
      saved,
      keep: Math.max(0, region.duration - saved),
      edits: trimEditsToStoreEdits(te, taus),
      ignored,
    });
    if (!ignored) batchRegions.push(region);
  }

  const tauEdits = planEdits(batchRegions, mapping, audio, words, frontPad, backPad, breaths);
  const edits = trimEditsToStoreEdits(tauEdits, taus);
  const saved = tauEdits.reduce((s, e) => s + savedBy(e, audioTauAt(taus, e.tauIndex)), 0);
  return { audio, regions, totalSilence, items, tauEdits, edits, saved, ignored: items.filter((i) => i.ignored).length };
}
