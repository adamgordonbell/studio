/**
 * trim-silence.ts — Trim silence from compositions using high-res audio energy.
 *
 * Three-layer architecture:
 *   1. Render: stitch tau source ranges into a virtual WAV (shared via ./render.ts)
 *   2. Identify: find silent regions in the rendered audio (shared via ./render.ts)
 *   3. Edit: map silent regions back through TauMapping into tau mutations
 *
 * All changes are composition-level only — adjusting tau offset/duration,
 * or splitting taus. No source files are modified.
 */

/** Per-mediaRefId word timing for snapping cut boundaries to word edges. */
export type WordTimingMap = Map<string, { startTime: RefT; endTime: RefT }[]>;
export { renderAudio, buildTauMap, findSilentRegions } from "./render.js";
import { asComp, earlier, later, plus, asRef, recordedLen } from "../clock-types.js";
import type { PlayDur, RecDur, RefT } from "../clock-types.js";
import type {
  RenderedAudio,
  TauMapping,
  SilentRegion,
  TauEdit,
} from "../types.js";
import { tauCompStarts, clipOut, clipSrc, compPlaces, playsFor } from "../coordinate-clock.js";
import { isHeard } from "../heard.js";
import { BREATH_PAD, without, type Breath } from "./breaths.js";
import { candidates } from "../span-index.js";
import { pushTo } from "../maps.js";
import { wordsInSpan } from "../word-slice.js";

// --- Constants ---
const FRONT_PAD: PlayDur = 0.35;          // 350ms after previous sound
const BACK_PAD: PlayDur = 0.15;           // 150ms before next sound
const MIN_KEEP: PlayDur = 0.05;           // a shorter piece than this is not kept

type Timed = { startTime: RefT; endTime: RefT };
const startOf = (w: Timed) => w.startTime;
const endOf = (w: Timed) => w.endTime;

/** The words with any part inside (start, end), in order, by index: the plan asks once per silence. */
function wordsOverlapping(words: Timed[], start: RefT, end: RefT): Timed[] {
  const [from, to] = candidates(words, "start-end", startOf, endOf, start, end);
  return words.slice(from, to).filter((w) => w.endTime > start && w.startTime < end);
}

// --- Layer 3: Edit ---

/**
 * The silent regions with every kept word taken out of them: a region with words in it is the
 * stretches before, between and after them.
 *
 * "Silent" is under a bar set by the speech within 8 s, so words said quietly beside loud ones are
 * under it: on ep122 at 41:07 "I think Snap" is at -25 to -36 dB after a line at -12, and the bar
 * there was -24. The region ran through all three words, and the trim took them. A word over a
 * region's edge was always kept (`planEdits` clamps to it); one wholly inside was seen by nothing.
 *
 * A word is the clip's as its text has it (lib/word-slice.ts), so a scrap of a word the
 * composition cut holds nothing back.
 */
export function silencesBetweenWords(regions: SilentRegion[], taus: TauMapping["taus"], words: WordTimingMap): SilentRegion[] {
  const places = compPlaces(taus);
  let first = 0; // the regions and the clips are both in order
  return regions.flatMap((region) => {
    while (first < places.length && places[first].end <= region.start) first++;
    const said: { start: number; end: number }[] = [];
    for (let i = first; i < places.length && places[i].start < region.end; i++) {
      const { tau, start } = places[i];
      const list = isHeard(tau) ? words.get(tau.audioSegment.mediaRefId) : undefined;
      if (!list || !isHeard(tau)) continue;
      const as = tau.audioSegment;
      const from = later(as.offset, clipSrc(as, start, later(start, asComp(region.start))));
      const to = earlier(plus(as.offset, as.duration), clipSrc(as, start, earlier(places[i].end, asComp(region.end))));
      const held = new Set(wordsInSpan(wordsOverlapping(list, as.offset, plus(as.offset, as.duration)), as.offset, plus(as.offset, as.duration)));
      for (const w of wordsOverlapping(list, from, to)) {
        if (held.has(w)) said.push({ start: Math.max(start, clipOut(as, start, w.startTime)), end: Math.min(places[i].end, clipOut(as, start, w.endTime)) });
      }
    }
    const inside = said.filter((w) => w.start >= region.start && w.end <= region.end).sort((a, b) => a.start - b.start);
    if (inside.length === 0) return [region];
    const out: SilentRegion[] = [];
    let at = region.start;
    for (const w of [...inside, { start: region.end, end: region.end }]) {
      if (w.start > at) out.push({ start: at, end: w.start, duration: w.start - at });
      at = Math.max(at, w.end);
    }
    return out;
  });
}

/**
 * Snap keep boundaries to alignment word edges so no word straddles a cut.
 *
 * For each keep region (in source-time space for a given mediaRefId):
 * - Snap start backward to before the nearest word whose time range overlaps
 * - Snap end forward to after the nearest word whose time range overlaps
 *
 * Snapped boundaries are clamped to [tauStart, tauEnd] when provided — the
 * keep can never extend past the original tau's source range. Without that
 * clamp, a word that straddles the tau's end boundary (i.e. starts inside the
 * tau but ends outside) would pull the snap past the tau end and bring an
 * alignment word into the slice that the original tau text never covered →
 * tau-text-drift.
 *
 * Keeps are also clamped against EACH OTHER: `keeps` are the inverse of the
 * cuts within one tau (already sorted ascending), so a word straddling the cut
 * between keep i and keep i+1 would otherwise be pulled into BOTH — keep i's
 * end snaps *forward* over it and keep i+1's start snaps *backward* over it —
 * and play twice (a stuttered boundary word at every split seam). Processing
 * left-to-right and never letting a keep's start precede the previous keep's
 * snapped end assigns the straddling word to exactly one side (the earlier
 * keep), so a silence pass can only shorten source coverage, never duplicate it.
 */
export function snapKeepsToWords(
  keeps: { offset: RefT; duration: RecDur }[],
  alignWords: Timed[] | undefined,
  tauStart?: RefT,
  tauEnd?: RefT,
): { offset: RefT; duration: RecDur }[] {
  if (!alignWords || alignWords.length === 0) return keeps;

  const out: { offset: RefT; duration: RecDur }[] = [];
  let prevEnd = asRef(-Infinity); // previous keep's snapped end (source time)

  for (const k of keeps) {
    const kStart = k.offset;
    const kEnd = plus(k.offset, k.duration);

    let snappedStart = kStart;
    let snappedEnd = kEnd;

    // Find word overlapping the start boundary — snap start to before it
    for (const w of alignWords) {
      if (w.startTime < kStart && w.endTime > kStart) {
        // Word straddles the start — snap start earlier to include it
        snappedStart = w.startTime;
        break;
      }
    }

    // Find word overlapping the end boundary — snap end to after it
    for (let i = alignWords.length - 1; i >= 0; i--) {
      const w = alignWords[i];
      if (w.startTime < kEnd && w.endTime > kEnd) {
        // Word straddles the end — snap end later to include it
        snappedEnd = w.endTime;
        break;
      }
    }

    if (tauStart !== undefined && snappedStart < tauStart) snappedStart = tauStart;
    if (tauEnd !== undefined && snappedEnd > tauEnd) snappedEnd = tauEnd;

    // Never reclaim source the previous keep already covers: the boundary word
    // belongs to exactly one keep, not both.
    if (snappedStart < prevEnd) snappedStart = prevEnd;
    if (snappedEnd < snappedStart) snappedEnd = snappedStart; // degenerate → 0-length (planEdits drops <50ms)

    out.push({ offset: snappedStart, duration: snappedEnd - snappedStart });
    prevEnd = later(prevEnd, snappedEnd);
  }

  return out;
}

/**
 * Where to cut one silent region, on the output clock: the middle, keeping `frontPad` after
 * the sound before it and `backPad` before the sound after it — unless a kept pad would
 * straddle a clip boundary.
 *
 * Why: a silence the listener hears as one can span a clip boundary (a cut). At draft7 0:17
 * clip A ends "…I know." plus a pause, the build cut "Sorry. Which…", and clip B starts
 * 2 ms before "I mean". The 0.15 s back pad reached back across the A|B boundary into A's
 * tail, so with the middle removed the last 0.148 s of A stood alone between two cuts: a clip
 * with no words (a sliver). One silence run made 102 wordless clips on draft7; 57 of the 68
 * the sliver pass later met were its.
 *
 * So each kept pad stays on the clip that holds the sound it adjoins: the front pad inside
 * the clip the region starts after (`before`), the back pad inside the clip it ends in
 * (`after`). The cut keeps its LENGTH and slides: what one side's clip can't hold, the other
 * side keeps (B's 2 ms lead-in, and 0.498 s after "I know."), so the pause the listener
 * hears is the same 0.5 s and every kept piece stays attached to a clip with sound. A region
 * inside one clip, or whose boundaries all fall inside the cut, is cut exactly as before.
 * When the two end clips can't hold the whole keep between them (clips in between, and too
 * little silence on either end), it is cut as before too.
 *
 * Exported for tests.
 */
export function placeCut(
  region: SilentRegion,
  tauIndex: TauMapping["tauIndex"],
  taus: TauMapping["taus"],
  tauStarts: number[],
  sampleRate: number,
  frontPad: PlayDur,
  backPad: PlayDur,
): { cutStart: number; cutEnd: number } | null {
  const r0 = region.start;
  const r1 = region.end;
  const cutStart = r0 + frontPad;
  const cutEnd = r1 - backPad;
  if (cutEnd <= cutStart) return null;
  const len = cutEnd - cutStart;
  const tauEnd = (ti: number) => tauStarts[ti] + playsFor(taus[ti]);
  // The clip holding the last sample before the region, and the one holding the first after
  // it. At the composition's start or end there is no such clip, and no limit on that side.
  const s0 = Math.round(r0 * sampleRate) - 1;
  const s1 = Math.round(r1 * sampleRate);
  const before = s0 >= 0 && s0 < tauIndex.length ? tauIndex[s0] : undefined;
  const after = s1 >= 0 && s1 < tauIndex.length ? tauIndex[s1] : undefined;
  if (before !== undefined && before === after) return { cutStart, cutEnd };
  const endBefore = before !== undefined ? tauEnd(before) : Infinity;
  const startAfter = after !== undefined ? tauStarts[after] : -Infinity;
  // The region's edges are whole samples and a clip's are not: a boundary less than a sample
  // past the region's edge is the region's edge (2 ms short of a boundary on draft7 otherwise
  // stayed behind as a 0.15 s piece).
  const tol = 1 / sampleRate + 1e-9;
  const lo0 = endBefore < r0 && r0 - endBefore <= tol ? endBefore : r0;
  const hi1 = startAfter > r1 && startAfter - r1 <= tol ? startAfter : r1;
  // cutStart may run no later than the end of `before`; cutEnd no earlier than the start of `after`.
  const hi = Math.min(endBefore, hi1 - len);
  const lo = Math.max(startAfter - len, lo0);
  if (lo > hi + 1e-9) return { cutStart, cutEnd };
  const at = Math.min(Math.max(cutStart, lo), hi);
  return { cutStart: at, cutEnd: at + len };
}

/**
 * Convert silent regions into tau edits by projecting through the tau map.
 *
 * For each silent region (trimmed by asymmetric pad):
 * - If it spans an entire tau → remove
 * - If it's at the start/end of a tau → shrink
 * - If it's in the middle of a tau → split (keep audible parts, cut silent middle)
 *
 * A word the clip keeps is never cut: a region is planned as the silences around the words in it
 * (`silencesBetweenWords`), and keep boundaries are snapped to word edges to prevent straddling.
 * Nor is one of the `breaths` given: the cut is what is left of it around them.
 */
export function planEdits(
  regions: SilentRegion[],
  mapping: TauMapping,
  audio: RenderedAudio,
  wordTimingMap: WordTimingMap,
  frontPad: PlayDur = FRONT_PAD,
  backPad: PlayDur = BACK_PAD,
  breaths: readonly Breath[] = [],
): TauEdit[] {
  const { tauIndex, taus } = mapping;
  const { sampleRate } = audio;
  const edits: TauEdit[] = [];
  const editsByTau = new Map<number, { cutStart: number; cutEnd: number }[]>();
  // Per-tau output-clock starts from the coordinate clock (rendered = duration / speed) —
  // the same space renderAudio/buildTauMap stitched.
  const tauStarts = tauCompStarts(taus);

  for (const region of silencesBetweenWords(regions, taus, wordTimingMap)) {
    const cut = placeCut(region, tauIndex, taus, tauStarts, sampleRate, frontPad, backPad);
    if (!cut) continue; // pad consumed the entire region
    const kept = breaths.flatMap((b) => (b.end > cut.cutStart && b.start < cut.cutEnd ? [{ start: b.start - BREATH_PAD, end: b.end + BREATH_PAD }] : []));

    for (const { start: cutStart, end: cutEnd } of without({ start: cut.cutStart, end: cut.cutEnd }, kept)) {
      // Find which taus this cut overlaps
      const startSample = Math.floor(cutStart * sampleRate);
      const endSample = Math.floor(cutEnd * sampleRate);

      // Collect unique tau indices touched by this cut
      const touchedTaus = new Set<number>();
      for (let s = Math.max(0, startSample); s < Math.min(tauIndex.length, endSample); s++) {
        touchedTaus.add(tauIndex[s]);
      }

      for (const ti of touchedTaus) {
        pushTo(editsByTau, ti, { cutStart, cutEnd });
      }
    }
  }

  // Now convert accumulated cuts into edits per tau.
  for (const [ti, cuts] of editsByTau) {
    const tau = taus[ti];
    // A spacer is a pause someone put there. A struck clip plays nothing, so its silences are not
    // heard, and a muted one is silent on purpose (a patched word): neither is cut.
    if (!isHeard(tau)) continue;
    const as = tau.audioSegment;

    const speed = as.speed || 1;
    const renderStart = tauStarts[ti];
    const renderEnd = plus(renderStart, playsFor(tau));

    // Output clock → source time: srcT = offset + (outT - outStart) * speed
    // (coordinate-clock `clip`'s formula, applied per tau).
    const sourceCuts = cuts.map(c => ({
      start: clipSrc(as, renderStart, later(asComp(c.cutStart), renderStart)),
      end: clipSrc(as, renderStart, earlier(asComp(c.cutEnd), renderEnd)),
    })).filter(c => c.end > c.start);

    if (sourceCuts.length === 0) continue;

    // Merge overlapping cuts
    sourceCuts.sort((a, b) => a.start - b.start);
    const merged: { start: RefT; end: RefT }[] = [sourceCuts[0]];
    for (let i = 1; i < sourceCuts.length; i++) {
      const last = merged[merged.length - 1];
      if (sourceCuts[i].start <= last.end) {
        last.end = later(last.end, sourceCuts[i].end);
      } else {
        merged.push(sourceCuts[i]);
      }
    }

    // Re-base the pads on ALIGNMENT word edges, not energy edges. The pads
    // above were applied to the energy region, but a word spoken quietly at
    // a gap's edge can fall below the silence floor — the region then starts
    // inside the word's decay and the front pad is SPENT covering speech,
    // leaving ~0 audible gap after the word (heard on "way off", 122
    // roundtrip-lab @39:02: region started 0.33s inside quiet speech; the
    // kept audio ended 0.02s after the word). Word-snap protects the words
    // themselves but not the breathing room. Clamp each cut to
    // [lastWordEnd + frontPad, nextWordStart - backPad] so the guaranteed
    // residual gap is measured from what the listener hears, matching
    // Descript's "shorten to 0.5s" semantics; drop cuts too small to be
    // worth a split afterwards. Pads are output-clock seconds → ×speed for
    // source time.
    //
    // Only words this clip PLAYS count (those overlapping its source span). A word just past
    // the clip's end in source — one the composition cut, e.g. the "Sorry" a draft cut
    // after "I know." — is not heard here; clamping to it pulled a cut that ran to the clip's
    // end back short of it and left the clip's last ~0.1 s as a wordless clip of its own.
    // A cut in the middle of a clip with words on both sides is clamped exactly as before.
    const clipEnd = plus(as.offset, as.duration);
    const refWordsAll = as.mediaRefId ? wordTimingMap.get(as.mediaRefId) : undefined;
    const wordsForClamp = refWordsAll && wordsOverlapping(refWordsAll, as.offset, clipEnd);
    // Smaller cuts (seconds as played) aren't worth a seam. With the word-edge pads this makes the
    // effective rule "aligned word gap > frontPad+backPad+MIN_REMOVAL (0.75s)
    // → shorten to 0.5s" — the same shape as Descript's shorten-word-gaps
    // defaults (>0.8s → 0.5s).
    const MIN_REMOVAL: PlayDur = 0.25;
    const clamped: { start: RefT; end: RefT }[] = [];
    for (const cut of merged) {
      let start = cut.start;
      let end = cut.end;
      if (wordsForClamp) {
        let lastWordEnd: RefT | undefined;
        let nextWordStart: RefT | undefined;
        for (const w of wordsForClamp) {
          if (w.startTime < cut.start && (lastWordEnd === undefined || w.endTime > lastWordEnd)) lastWordEnd = w.endTime;
          if (w.endTime > cut.end && (nextWordStart === undefined || w.startTime < nextWordStart)) nextWordStart = w.startTime;
        }
        if (lastWordEnd !== undefined) start = later(start, plus(lastWordEnd, recordedLen(frontPad, speed)));
        if (nextWordStart !== undefined) end = earlier(end, plus(nextWordStart, -recordedLen(backPad, speed)));
      }
      if (end - start >= recordedLen(MIN_REMOVAL, speed)) clamped.push({ start, end });
    }
    if (clamped.length === 0) continue;
    merged.length = 0;
    merged.push(...clamped);

    // Build "keep" regions: the inverse of cuts within [as.offset, as.offset + as.duration]
    let keeps: { offset: RefT; duration: RecDur }[] = [];
    let cursor: RefT = as.offset;
    for (const cut of merged) {
      if (cut.start > cursor) {
        keeps.push({ offset: cursor, duration: cut.start - cursor });
      }
      cursor = cut.end;
    }
    if (cursor < as.offset + as.duration) {
      keeps.push({ offset: cursor, duration: (as.offset + as.duration) - cursor });
    }

    // Snap keep boundaries to alignment word edges, clamped to the tau's
    // source range so straddling words can't pull a keep past the tau end.
    // Every edge is inside the clip, so a word over one is among the clip's.
    keeps = snapKeepsToWords(keeps, wordsForClamp?.length ? wordsForClamp : refWordsAll, as.offset, clipEnd);

    const meaningfulKeeps = keeps.filter(k => k.duration >= recordedLen(MIN_KEEP, speed));

    if (meaningfulKeeps.length === 0) {
      edits.push({ type: "remove", tauIndex: ti });
    } else if (meaningfulKeeps.length === 1) {
      const k = meaningfulKeeps[0];
      // Only emit shrink if it actually changes something
      if (Math.abs(k.offset - as.offset) > 0.01 || Math.abs(k.duration - as.duration) > 0.01) {
        edits.push({ type: "shrink", tauIndex: ti, newOffset: k.offset, newDuration: k.duration });
      }
    } else {
      edits.push({ type: "split", tauIndex: ti, keeps: meaningfulKeeps });
    }
  }

  // Sort by tau index descending so we can apply in reverse without index shifts
  edits.sort((a, b) => b.tauIndex - a.tauIndex);
  return edits;
}

// --- Types ---

export interface TrimStats {
  compositionName: string;
  totalTaus: number;
  audioTaus: number;
  renderedDuration: number;
  silentRegions: number;
  totalSilence: PlayDur;
  edits: { shrinks: number; splits: number; removes: number };
  tausAfter: number;
  totalTimeSaved: number;
  testSpots: { time: string; description: string }[];
}
