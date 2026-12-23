/**
 * Rule: tau-suspect-gap (suspicion; formerly tau-coverage-gap)
 *
 * A composition tau plays N seconds of audio, but the source-aligned words
 * cover only part of it — leaving ≥2s where the script reads "blank" while
 * audio is playing. Two patterns:
 *
 *   1. Audio is correct, alignment is sparse/missing words for that range.
 *      Easy to mistake for an unintended silence and delete the real audio.
 *   2. The mediaRef's underlying file isn't loading and the tau plays as
 *      silence — the gap reflects truly missing audio.
 *
 * Either way: investigate before deleting. Listen first.
 *
 * Filters (calibrated against one two-speaker interview):
 *   - Skip taus longer than `maxTauSec` (default 60s) — those are seed/import
 *     placements, not edits, and their natural pauses are not actionable.
 *   - Skip individual gaps larger than `maxGapSec` (default 15s) — those are
 *     natural conversation silences, not edit artifacts. Not the stretch after a clip's LAST
 *     word: a pause ends in a word, and a clip that plays on this long after its last one is
 *     one whose end was read off a bad word (tau-overhang). That word is repaired by the next
 *     save, and from then on this row is the only one that shows it.
 *   - Skip comps that look like raw imports (≤3 audio-bearing taus, or a
 *     single tau covering ≥80% of the comp's duration).
 *   - Limit per-comp output to `topN` (default 10) by largest gap.
 *
 * Severity: warn. Never auto-fixable: legitimate cases (deliberate pauses,
 * breath taus) are too common to mass-modify.
 */

import { clampedEnd } from "../../load-heals.js";
import { atComp } from "../finding-time.js";
import { defineRule, type Issue } from "../types.js";
import type { Tau, AlignmentWord } from "../../types.js";
import { isAudioTau } from "../../types.js";
import { asComp, type CompT } from "../../clock-types.js";
import { spanLookup } from "../../span-index.js";

const MIN_GAP_SEC = 2.0;
const MAX_GAP_SEC = 15.0;
const MAX_TAU_SEC = 60.0;
// Output cap, applied AFTER sorting largest-gap-first. It truncates SILENTLY (a capped list looks
// like one that never gets shorter, every fix promoting the next in), so it sits above any real
// episode: raised from 10 on 2026-07-31.
const TOP_N_PER_COMP = 500;

// Seed-comp heuristics
const MIN_TAUS_FOR_EDITED_COMP = 4;
const SINGLE_TAU_DOMINANCE = 0.8;

export interface TauSuspectGapPayload {
  compName: string;
  tauId: string;
  tauIndex: number;
  seqOffset: number;
  compTime: CompT; // comp time where the gap (silence) BEGINS — the jump target
  compTimeEnd: CompT; // comp time where it ends — the gap is the range [compTime, compTimeEnd]
  maxGap: number;
  uncoveredSec: number;
  audioDur: number;
  textSnippet: string;
}

/** The words under a span of one recording, by index: a clip's cost is its own words, not the recording's. */
function wordsUnder(alignment: AlignmentWord[]): (start: number, end: number) => AlignmentWord[] {
  const range = spanLookup(alignment, (w) => w.startTime, clampedEnd);
  return (start, end) => {
    const out: AlignmentWord[] = [];
    const [from, to] = range(start, end);
    for (let i = from; i < to; i++) {
      const w = alignment[i];
      if (w.startTime >= end) break;
      if (clampedEnd(w) > start) out.push(w);
    }
    return out;
  };
}

// A gap is a stretch of the tau's source span [srcStart, srcEnd] covered by no
// aligned word. `size` is its length; the source bounds let the caller map it to
// comp time (1:1 within a tau) so the marker points AT the silence, not the tau.
interface Gap {
  size: number;
  srcStart: number;
  srcEnd: number;
  /** it runs from the clip's last word to its end */
  tail?: boolean;
}
function gapSpans(words: AlignmentWord[], tauStart: number, tauEnd: number): Gap[] {
  const gaps: Gap[] = [];
  if (words.length === 0) {
    gaps.push({ size: tauEnd - tauStart, srcStart: tauStart, srcEnd: tauEnd });
    return gaps;
  }
  const first = Math.max(words[0].startTime, tauStart);
  if (first - tauStart > 0) gaps.push({ size: first - tauStart, srcStart: tauStart, srcEnd: first });
  for (let i = 0; i < words.length - 1; i++) {
    const a = clampedEnd(words[i]);
    const b = words[i + 1].startTime;
    if (b > a) gaps.push({ size: b - a, srcStart: a, srcEnd: b });
  }
  const lastEnd = Math.min(clampedEnd(words[words.length - 1]), tauEnd);
  if (tauEnd - lastEnd > 0) gaps.push({ size: tauEnd - lastEnd, srcStart: lastEnd, srcEnd: tauEnd, tail: true });
  return gaps;
}

function looksLikeSeedComp(taus: readonly Tau[]): boolean {
  const audioTaus = taus.filter(isAudioTau).filter((t) => (t.audioSegment.duration ?? 0) > 0);
  if (audioTaus.length < MIN_TAUS_FOR_EDITED_COMP) return true;
  const totalDur = audioTaus.reduce((s, t) => s + (t.audioSegment.duration ?? 0), 0);
  const longest = audioTaus.reduce((m, t) => Math.max(m, t.audioSegment.duration ?? 0), 0);
  if (totalDur > 0 && longest / totalDur >= SINGLE_TAU_DOMINANCE) return true;
  return false;
}

export const tauSuspectGapRule = defineRule({
  name: "tau-suspect-gap",
  description:
    "Composition tau has ≥2s of audio not covered by aligned words — script reads blank/short while audio plays. May be a deliberate pause/breath or genuinely missing audio; investigate before deleting, never auto-fix.",
  class: "suspicion",
  docReads: "per-composition", // each composition on its own (lint/reuse.ts)

  check({ comps, refById }) {
    const issues: Issue<"tau-suspect-gap">[] = [];
    const lookups = new Map<string, ReturnType<typeof wordsUnder>>();

    interface Hit {
      payload: TauSuspectGapPayload;
      maxGap: number;
    }

    for (const { name: compName, taus, starts } of comps) {
      if (looksLikeSeedComp(taus)) continue;

      const hits: Hit[] = [];
      let idx = 0;

      for (const tau of taus) {
        const seq = starts[idx]; // this tau's comp start (silence + speed correct)
        idx++;
        const seg = tau.audioSegment;
        const dur = seg?.duration ?? 0;
        if (!seg?.mediaRefId || dur <= 0 || dur > MAX_TAU_SEC) continue;
        const ref = refById.get(seg.mediaRefId);
        const alignment = ref?.voiceover?.metadata?.alignment;
        if (!alignment) continue;

        const speed = seg.speed || 1;
        const start = seg.offset;
        const end = seg.offset + dur;
        let wordsIn = lookups.get(seg.mediaRefId);
        if (!wordsIn) lookups.set(seg.mediaRefId, (wordsIn = wordsUnder(alignment)));
        const words = wordsIn(start, end);
        const gaps = gapSpans(words, start, end).filter((g) => g.size >= MIN_GAP_SEC && (g.size <= MAX_GAP_SEC || g.tail));
        if (gaps.length === 0) continue;

        const big = gaps.reduce((m, g) => (g.size > m.size ? g : m));
        const maxGap = big.size;
        // Map the gap's source bounds into comp time via the clock's up-map — anchored
        // at this tau's comp start (seq). The marker now lands at the silence itself.
        const compTime = asComp(seq + (big.srcStart - start) / speed);
        const compTimeEnd = asComp(seq + (big.srcEnd - start) / speed);
        const coveredDur = words.reduce((s, w) => {
          const a = Math.max(w.startTime, start);
          const b = Math.min(clampedEnd(w), end);
          return s + Math.max(0, b - a);
        }, 0);
        const snippet = (tau.text?.string ?? "").replace(/\s+/g, " ").trim().substring(0, 60);

        hits.push({
          maxGap,
          payload: {
            compName,
            tauId: tau.id,
            tauIndex: idx,
            seqOffset: seq,
            compTime,
            compTimeEnd,
            maxGap,
            uncoveredSec: dur - coveredDur,
            audioDur: dur,
            textSnippet: snippet,
          },
        });
      }

      // Sort by largest gap, take top N
      hits.sort((a, b) => b.maxGap - a.maxGap);
      for (const hit of hits.slice(0, TOP_N_PER_COMP)) {
        const p = hit.payload;
        const search = p.textSnippet ? `"${p.textSnippet}"` : "(no text — jump by timestamp)";
        issues.push({
          rule: "tau-suspect-gap",
          severity: "warn",
          at: atComp(p.compTime, p.compTimeEnd),
          message: `${p.maxGap.toFixed(2)}s gap — search ${search}`,
          location: `composition "${compName}"`,
          fixable: false,
          data: p,
        });
      }
    }

    return issues;
  },
});
