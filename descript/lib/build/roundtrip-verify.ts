/**
 * In-build roundtrip verification (natural-edit workstream 1).
 *
 * A placed tau plays every source word inside its span — including words the
 * draft silently omits (micro-drift: dropped "like"s, collapsed stutters) and
 * edge overshoot (span starts a word before the draft line does). Both were
 * invisible until the external dump-diff audit; this verifies at build time,
 * per segment, straight from the alignment — no dump, no network.
 *
 * For each kept segment: derive the span's words from its alignment, diff
 * (LCS) against the draft text, and record extra/missing words on the report
 * entry. A real-interview test build showed extras ≈ draft drift to fix in the draft, and
 * missing ≈ genuine pipeline loss — so both are surfaced, neither auto-fixed.
 */

import type { AlignmentWord } from "../types.js";
import { normalizeWord, splitHyphens } from "./match-quote.js";
import { spanShowsWord } from "./word-coverage.js";
import type { BuildReportEntry } from "./build-composition.js";

const FILLERS = new Set(["um", "uh", "erm", "hmm", "mm"]);

/** Apostrophes are cosmetic skew, not a diff: the draft writes elisions with a
 * leading apostrophe ("'cause") where the STT drops it ("cause"), so comparing
 * with apostrophes reports a spurious +[cause] -['cause] pair on every such
 * word. `sameLetters` already ignores them for the whole-segment fast path —
 * this makes the token-level diff agree. Comparison-only; matching is
 * untouched (`normalizeWord` still keeps apostrophes for the matcher). */
function stripApostrophes(w: string): string {
  return w.replace(/'/g, "");
}

/** Draft/span tokens, normalized like the matcher: lowercase, [a-z0-9] only,
 * fillers out, [stage directions] and ~~strikes~~ markers handled upstream. */
export function tokensForVerify(text: string): string[] {
  return splitHyphens(text.replace(/\[[^\]]*\]/g, " "))
    .split(/\s+/)
    .map((w) => stripApostrophes(normalizeWord(w)))
    .filter((w) => w !== "" && !FILLERS.has(w));
}

function spanTokens(alignment: readonly AlignmentWord[], startTime: number, endTime: number): string[] {
  const out: string[] = [];
  for (const w of alignment) {
    // Descript's shown-word rule (see word-coverage.ts) — shared with the
    // post-assembly verify's `plays` so the two can't disagree on which words a
    // span contributes to the transcript.
    if (spanShowsWord(startTime, endTime, w.startTime)) {
      const t = stripApostrophes(normalizeWord(w.word));
      if (t !== "" && !FILLERS.has(t)) out.push(t);
    }
  }
  return out;
}

/** Letter-stream equality — "tic tac toe" vs "tictactoe" is tokenization skew,
 * not a real diff (sequence and track alignments split words differently).
 * Tokens arrive apostrophe-free from the tokenizers above. */
function sameLetters(a: string[], b: string[]): boolean {
  return a.join("") === b.join("");
}

/** Plain LCS diff over two token arrays. Spans are short (≤ a few hundred
 * words), so O(n·m) is fine. Returns tokens only in a (missing from span) and
 * only in b (extra in span). */
function lcsDiff(a: string[], b: string[]): { onlyA: string[]; onlyB: string[] } {
  const n = a.length, m = b.length;
  const dp: Uint16Array[] = [];
  for (let i = 0; i <= n; i++) dp.push(new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const onlyA: string[] = [], onlyB: string[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) onlyA.push(a[i++]);
    else onlyB.push(b[j++]);
  }
  while (i < n) onlyA.push(a[i++]);
  while (j < m) onlyB.push(b[j++]);
  return { onlyA, onlyB };
}

export interface RoundtripSummary {
  verified: number;
  clean: number;
  segmentsWithExtra: number;
  extraWords: number;
  segmentsWithMissing: number;
  missingWords: number;
  unplaced: number; // miss dispositions — the draft asked for audio that never landed
}

export interface VerifiableSegment {
  entry: BuildReportEntry;
  alignment: readonly AlignmentWord[];
  /** Effective span(s): llm multi-passage segments when present, else the match span. */
  spans: { startTime: number; endTime: number }[];
}

/**
 * Verify each kept/trimmed/flagged segment's span text against its draft text.
 * Mutates report entries (extraInSpan / missingFromSpan) and returns totals.
 */
export function verifyRoundtrip(segments: VerifiableSegment[], unplaced: number): RoundtripSummary {
  const summary: RoundtripSummary = {
    verified: 0, clean: 0, segmentsWithExtra: 0, extraWords: 0,
    segmentsWithMissing: 0, missingWords: 0, unplaced,
  };
  for (const { entry, alignment, spans } of segments) {
    const draft = tokensForVerify(entry.text);
    if (draft.length === 0) continue;
    const span = spans.flatMap((s) => spanTokens(alignment, s.startTime, s.endTime));
    summary.verified++;
    if (sameLetters(draft, span)) { summary.clean++; continue; }
    const { onlyA: missing, onlyB: extra } = lcsDiff(draft, span);
    if (missing.length === 0 && extra.length === 0) { summary.clean++; continue; }
    if (extra.length > 0) {
      entry.extraInSpan = extra;
      summary.segmentsWithExtra++;
      summary.extraWords += extra.length;
    }
    if (missing.length > 0) {
      entry.missingFromSpan = missing;
      summary.segmentsWithMissing++;
      summary.missingWords += missing.length;
    }
    if (missing.length === 0 && extra.length === 0) summary.clean++;
  }
  return summary;
}

/** One-screen build-output block. Loud on drift, quiet when clean. */
export function printRoundtripSummary(s: RoundtripSummary, entries: readonly BuildReportEntry[]): void {
  console.log(`\n   Roundtrip verify (draft vs placed spans):`);
  console.log(
    `     ${s.clean}/${s.verified} segments span-exact` +
    (s.unplaced > 0 ? `, ${s.unplaced} UNPLACED` : ""),
  );
  if (s.extraWords > 0) {
    console.log(
      `     [DRIFT] ${s.extraWords} source word(s) in ${s.segmentsWithExtra} segment(s) that the draft omits ` +
      `(micro-drift or edge overshoot — will PLAY; fix the draft or split the line)`,
    );
  }
  if (s.missingWords > 0) {
    console.log(
      `     [LOSS] ${s.missingWords} draft word(s) in ${s.segmentsWithMissing} segment(s) not inside the placed span`,
    );
  }
  // Worst offenders, both directions, capped — the report JSON has the rest.
  const offenders = entries
    .filter((e) => (e.extraInSpan?.length ?? 0) + (e.missingFromSpan?.length ?? 0) > 0)
    .sort((a, b) =>
      ((b.extraInSpan?.length ?? 0) + (b.missingFromSpan?.length ?? 0)) -
      ((a.extraInSpan?.length ?? 0) + (a.missingFromSpan?.length ?? 0)))
    .slice(0, 8);
  for (const e of offenders) {
    const prev = e.text.substring(0, 50);
    const bits: string[] = [];
    if (e.extraInSpan?.length) bits.push(`+[${e.extraInSpan.slice(0, 6).join(" ")}${e.extraInSpan.length > 6 ? " …" : ""}]`);
    if (e.missingFromSpan?.length) bits.push(`-[${e.missingFromSpan.slice(0, 6).join(" ")}${e.missingFromSpan.length > 6 ? " …" : ""}]`);
    console.log(`       ${e.speaker}: "${prev}…" ${bits.join(" ")}`);
  }
}
