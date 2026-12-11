/**
 * Post-assembly verification (natural-edit workstream 2).
 *
 * The pre-assembly roundtrip verify (roundtrip-verify.ts) checks MATCHING:
 * span words vs draft words, before any tau surgery. This checks ASSEMBLY: the
 * merge/snap/carry passes deliberately deviate from the matched spans (bridge a
 * short seam gap, ride a trailing breath) — those deviations are correct by
 * design when silent and defects when they catch a spoken word. Only the passes
 * themselves know which deviation is which, so each pass RECORDS the source
 * intervals it adds or removes as it works, and this module classifies every
 * word-level consequence at the end:
 *
 *   extra word in a bridge interval      → "bridge"       (intentional — plays by design)
 *   extra word in a carry/expand region  → "edge-echo"    (defect — carry was meant to be silent)
 *   extra word nowhere recorded          → "unattributed" (defect — a pass moved audio silently)
 *   intended word trimmed off an edge    → "edge-trim"    (defect — snap ate a word)
 *   intended word lost, nowhere recorded → "unattributed"
 *
 * This makes build output the complete story (matching quality + assembly
 * deltas, each labeled), retiring the external dump-diff audit to an
 * occasional end-to-end backstop for write/CRDT bugs.
 */

import type { AlignmentWord } from "../types.js";
import { normalizeWord } from "./match-quote.js";
import { EDGE_EPS, spanShowsWord } from "./word-coverage.js";

const FILLERS = new Set(["um", "uh", "erm", "hmm", "mm"]);

/** Same word filter as the pre-assembly verify: normalized, fillers out. */
function verifyToken(word: string): string | null {
  const t = normalizeWord(word);
  return t.replace(/'/g, "") !== "" && !FILLERS.has(t) ? t : null;
}

/** A source interval a pass added to (bridge/carry/expand) or removed from
 * (trim) the raw span coverage, recorded by the pass that did it. */
export interface AssemblyDeviation {
  mediaRefId: string;
  t0: number;
  t1: number;
  kind: "bridge" | "refine-loud-cuts" | "trail-carry" | "start-expand" | "start-trim" | "end-trim";
  /** For refine-loud-cuts: which edge of the clip was rounded out. */
  side?: "start" | "end";
}

export type AssemblyCause = "bridge" | "refine-loud-cuts" | "edge-echo" | "edge-trim" | "unattributed";

export interface AssemblyFinding {
  word: string;
  startTime: number;
  endTime: number;
  mediaRefId: string;
  /** extra = plays but was not in the matched span; loss = matched but won't play. */
  kind: "extra" | "loss";
  cause: AssemblyCause;
  /** Which pass's interval explains it (deviation kind), when attributed. */
  via?: AssemblyDeviation["kind"];
  /** The recorded deviation interval that claimed this word, when attributed. */
  devT0?: number;
  devT1?: number;
  /** Fraction of the word's duration inside final tau coverage (0..1). An
   * extra at 0.1 is a clipped onset; at 1.0 the whole word audibly plays. */
  playedFraction: number;
  intentional: boolean;
  /** Composition playback time (s) of this word — where to seek in the comp to
   * hear it. Undefined for a word no final span plays (a loss). */
  compTime?: number;
  /** For a refine-loud-cut extra: which edge was rounded (start = leading word
   * re-added, end = trailing word re-added). */
  refineSide?: "start" | "end";
}

export interface AssemblySummary {
  /** Matched-span words that still play in the final taus. */
  intendedPlayed: number;
  intendedTotal: number;
  bridgeWords: number; // intentional
  refineWords: number; // intentional: word re-added by the refine-loud-cuts notch slide
  echoWords: number; // defect: spoken word inside a supposed-silent carry/expand
  trimmedWords: number; // defect: snap trimmed a matched word off an edge
  unattributedWords: number; // defect: no pass claimed it
  findings: AssemblyFinding[];
}

/** What the verify needs per media ref: the full alignment (to see words the
 * spans did NOT ask for) and the exact word set the spec builder placed. */
export interface AssemblyIntent {
  /** Union of all alignments seen for the ref (speaker routes may filter). */
  words: Map<string, AlignmentWord>; // key = `${startTime}|${word}`
  /** Keys of words the raw specs were built to play (wordsInRange per segment). */
  intended: Set<string>;
}

export function intentKey(w: AlignmentWord): string {
  return `${w.startTime.toFixed(3)}|${normalizeWord(w.word)}`;
}


/**
 * Diff final tau coverage against the matched-span intent, classifying every
 * word-level deviation via the intervals the passes recorded.
 */
export function verifyAssembly(
  finalSpans: { mediaRefId: string; t0: number; t1: number }[],
  intents: Map<string, AssemblyIntent>,
  deviations: AssemblyDeviation[],
): AssemblySummary {
  const summary: AssemblySummary = {
    intendedPlayed: 0,
    intendedTotal: 0,
    bridgeWords: 0,
    refineWords: 0,
    echoWords: 0,
    trimmedWords: 0,
    unattributedWords: 0,
    findings: [],
  };
  const spansByRef = new Map<string, { t0: number; t1: number }[]>();
  for (const s of finalSpans) {
    if (!spansByRef.has(s.mediaRefId)) spansByRef.set(s.mediaRefId, []);
    spansByRef.get(s.mediaRefId)!.push(s);
  }
  // Composition clock: finalSpans are in comp (playback) order, so a word's comp
  // time is the running sum of prior span durations plus its offset into the span
  // that plays it. Lets the build print seek targets to hear a re-added word.
  const compStart: number[] = [];
  let acc = 0;
  for (const s of finalSpans) {
    compStart.push(acc);
    acc += s.t1 - s.t0;
  }
  const compTimeOf = (refId: string, srcT: number): number | undefined => {
    for (let i = 0; i < finalSpans.length; i++) {
      const s = finalSpans[i];
      // A tolerant LOCATE (not a shown/claimed decision): find the span this
      // source time sits in so we can compute its comp seek offset. Tolerant at
      // both edges because we only need to land in the right span, and a word on
      // an edge should still resolve to a seek target rather than to `undefined`.
      if (s.mediaRefId === refId && srcT >= s.t0 - EDGE_EPS && srcT < s.t1 + EDGE_EPS)
        return compStart[i] + Math.max(0, srcT - s.t0);
    }
    return undefined;
  };
  const devsByRef = new Map<string, AssemblyDeviation[]>();
  for (const d of deviations) {
    if (!devsByRef.has(d.mediaRefId)) devsByRef.set(d.mediaRefId, []);
    devsByRef.get(d.mediaRefId)!.push(d);
  }

  for (const [refId, intent] of intents) {
    const spans = spansByRef.get(refId) ?? [];
    const devs = devsByRef.get(refId) ?? [];
    // A word PLAYS when a final span SHOWS it — the exact strict-end rule Descript
    // uses (shared with the pre-assembly verify via spanShowsWord). Strict end: a
    // word on the last few ms of a span reads as clipped, so it doesn't count here.
    const plays = (t: number) => spans.some((s) => spanShowsWord(s.t0, s.t1, t));
    // A recorded pass CLAIMS a word when its onset falls in the pass's interval —
    // TOLERANT at the end (t1 + EPS), the deliberate OPPOSITE of `plays`. Shown and
    // claimed are different questions (see word-coverage.ts): attribution is
    // generous so a word grazing a pass boundary is labeled that pass's intentional
    // re-add, not flagged an unattributed defect.
    const claims = (t: number, kinds: AssemblyDeviation["kind"][]) =>
      devs.find((d) => kinds.includes(d.kind) && t >= d.t0 - EDGE_EPS && t < d.t1 + EDGE_EPS);
    const playedFraction = (w: AlignmentWord): number => {
      const dur = w.endTime - w.startTime;
      if (dur <= 0) return 0;
      let covered = 0;
      for (const s of spans) covered = Math.max(covered, Math.min(s.t1, w.endTime) - Math.max(s.t0, w.startTime));
      return Math.min(1, Math.max(0, covered / dur));
    };

    for (const [key, w] of intent.words) {
      const tok = verifyToken(w.word);
      if (tok == null) continue;
      const wanted = intent.intended.has(key);
      const played = plays(w.startTime);
      if (wanted) summary.intendedTotal++;
      if (wanted && played) {
        summary.intendedPlayed++;
        continue;
      }
      if (!wanted && !played) continue;

      if (!wanted && played) {
        // Extra: plays but the matched spans didn't ask for it. bridge and
        // refine-loud-cut words are on-purpose (a re-added seam/round-up word); a
        // carry/expand region that plays a word is an edge-echo defect.
        const intended = claims(w.startTime, ["bridge", "refine-loud-cuts"]);
        const edge = intended ? undefined : claims(w.startTime, ["trail-carry", "start-expand"]);
        const cause: AssemblyCause = intended
          ? intended.kind === "refine-loud-cuts"
            ? "refine-loud-cuts"
            : "bridge"
          : edge
            ? "edge-echo"
            : "unattributed";
        const via = intended ?? edge;
        summary.findings.push({
          word: tok,
          startTime: w.startTime,
          endTime: w.endTime,
          mediaRefId: refId,
          kind: "extra",
          cause,
          via: via?.kind,
          devT0: via?.t0,
          devT1: via?.t1,
          playedFraction: playedFraction(w),
          intentional: !!intended,
          compTime: compTimeOf(refId, w.startTime),
          refineSide: intended?.kind === "refine-loud-cuts" ? intended.side : undefined,
        });
      } else {
        // Loss: the matched spans asked for it but no final tau plays it.
        const trim = claims(w.startTime, ["start-trim", "end-trim"]);
        const cause: AssemblyCause = trim ? "edge-trim" : "unattributed";
        summary.findings.push({
          word: tok,
          startTime: w.startTime,
          endTime: w.endTime,
          mediaRefId: refId,
          kind: "loss",
          cause,
          via: trim?.kind,
          devT0: trim?.t0,
          devT1: trim?.t1,
          playedFraction: playedFraction(w),
          intentional: false,
        });
      }
    }
  }
  summary.findings.sort((a, b) => a.startTime - b.startTime);
  // The five cause counters ARE `findings` grouped by cause — derive them once
  // here instead of hand-bumping at each classification branch (which smeared
  // the same count across the code and let a new branch silently forget its
  // counter). Add a cause → add its case; the exhaustive switch flags a miss.
  for (const f of summary.findings) {
    switch (f.cause) {
      case "bridge":
        summary.bridgeWords++;
        break;
      case "refine-loud-cuts":
        summary.refineWords++;
        break;
      case "edge-echo":
        summary.echoWords++;
        break;
      case "edge-trim":
        summary.trimmedWords++;
        break;
      case "unattributed":
        summary.unattributedWords++;
        break;
    }
  }
  return summary;
}

/** One-screen build-output block. Quiet when assembly changed nothing audible. */
export function printAssemblySummary(s: AssemblySummary): void {
  console.log(`\n   Assembly verify (final taus vs matched spans):`);
  console.log(`     ${s.intendedPlayed}/${s.intendedTotal} matched words play in final taus`);
  if (s.bridgeWords > 0) {
    console.log(`     [BRIDGE] ${s.bridgeWords} seam word(s) play through merged gaps (intentional)`);
  }
  if (s.refineWords > 0) {
    console.log(
      `     [REFINE-CUT] ${s.refineWords} word(s) re-added sliding a loud clipped edge out to a breath (intentional)`,
    );
    // Comp-time seek targets so a re-added word can be auditioned in the comp.
    const fills = s.findings
      .filter((f) => f.cause === "refine-loud-cuts" && f.compTime != null)
      .sort((a, b) => (a.compTime ?? 0) - (b.compTime ?? 0));
    for (const f of fills.slice(0, 20)) {
      const t = f.compTime!;
      const mmss = `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;
      console.log(`       comp ${mmss}  [${f.refineSide ?? "?"}]  "${f.word}"`);
    }
    if (fills.length > 20) console.log(`       … ${fills.length - 20} more (see assembly report)`);
  }
  const defects = s.findings.filter((f) => !f.intentional);
  if (s.echoWords > 0)
    console.log(`     [ECHO] ${s.echoWords} spoken word(s) inside a carry/expand meant to be silent (defect)`);
  if (s.trimmedWords > 0) console.log(`     [TRIM] ${s.trimmedWords} matched word(s) snapped off an edge (defect)`);
  if (s.unattributedWords > 0)
    console.log(`     [??] ${s.unattributedWords} word(s) changed by no recorded pass (investigate)`);
  for (const f of defects.slice(0, 10)) {
    const mmss = `${Math.floor(f.startTime / 60)}:${String(Math.floor(f.startTime % 60)).padStart(2, "0")}`;
    console.log(
      `       ${f.kind} "${f.word}" @${mmss} (${f.cause}${f.via ? ` via ${f.via}` : ""}, ${Math.round(f.playedFraction * 100)}% plays)`,
    );
  }
  if (defects.length > 10) console.log(`       … ${defects.length - 10} more (see assembly report)`);
}
