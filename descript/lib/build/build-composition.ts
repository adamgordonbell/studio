/**
 * build-composition.ts — find every draft line in the recording: the order of the matcher's passes.
 *
 * In: the parsed draft (draft-model.ts) and the project's recordings. Out: one `LineOutcome` per
 * line, the speakers' routes, and the counts and report read off the outcomes. Each pass is its own
 * module, which takes the outcomes and returns them with some replaced. Knows nothing of clips: turning the outcomes
 * into an edit is build-composition-edits.ts. See docs/match-pipeline.md.
 */

import { MATCH_PATHS, MATCH_PATH_INFO } from "./match-quote.js";
import { cascadeWith, type FindPassages } from "./match-cascade.js";

import { explainJoinedLines } from "./joined-line.js";
import { reportEntry, tally } from "./line-outcome.js";
import { passagesOf } from "../types.js";
import { verifyRoundtrip, printRoundtripSummary, type VerifiableSegment } from "./roundtrip-verify.js";
import type { BuildCompositionStats, ResolvedSequence, ResolvedTrack, ResolvedComposition, ResolvedVoiceMap, LocateResult, SpeakerRoute } from "../types.js";
import { isUnlabelled, isQuote, speakerKey, type ScriptSegment } from "../script.js";

import { findShortEllipsisPieces, MIN_ELLIPSIS_PIECE_WORDS } from "./short-pieces.js";
import { discoverSpeakerMapping, unsureRoutes, type EpisodeSequences } from "./speaker-route.js";
import { filterAlignmentByWindows, getActiveWindows, struckIn } from "./active-windows.js";
import { explainFilteredOut, type Narrowed } from "./filtered-out.js";
import { resolveOverlaps } from "./overlap.js";
import type { BuildReportEntry } from "./line-outcome.js";
import { printCascadeDebugSummary, type CascadeTrace } from "./cascade-debug.js";
import { rawWordsBySpeaker, routeWords } from "./route-words.js";
import { repeatedLines } from "./repeats.js";
import { getOrMake } from "../maps.js";
import { settleLines } from "./settle-lines.js";
import { placeLines } from "./place-lines.js";
import { prewarmPassages } from "./llm-prewarm.js";

/** Every line of the draft, looked for in its speaker's recording. Changes nothing in the project. */
export async function locateSegments(
  segments: ScriptSegment[],
  sequences: ResolvedSequence[],
  tracks: ResolvedTrack[],
  compositions?: ResolvedComposition[],
  voiceMap?: ResolvedVoiceMap,
  speakerOverrides?: Map<string, string>,
  opts?: {
    skipNarration?: boolean;
    cascadeDebug?: boolean;
    oneSpeaker?: boolean;
    /** The sequences an episode's data.toml names (speaker-route.ts). */
    episode?: EpisodeSequences;
    /** The LLM tier (llm-match.ts), for the lines no free step places. Left out: nothing is asked of a model. */
    findPassages?: FindPassages;
    /** Told as each stage ends (stage-times.ts). */
    stageDone?: (stage: string) => void;
  },
): Promise<LocateResult> {
  const cascade = cascadeWith(opts?.findPassages);
  const quotes = segments.filter((s) => isQuote(s));
  const narrations = segments.filter((s) => isUnlabelled(s));
  const headingCount = segments.filter((s) => s.type === "heading").length;

  console.log(`   Draft: ${quotes.length} quotes, ${narrations.length} narration, ${headingCount} headings`);

  const shortEllipsisWarnings = findShortEllipsisPieces(segments);
  if (shortEllipsisWarnings.length > 0) {
    console.log(
      `   [ELLIPSIS-WARN] ${shortEllipsisWarnings.length} ellipsis piece(s) under ${MIN_ELLIPSIS_PIECE_WORDS} words — Tier 0 may pick wrong audio occurrence:`,
    );
    for (const w of shortEllipsisWarnings) {
      const text = w.segment.text.length > 60 ? w.segment.text.slice(0, 60) + "…" : w.segment.text;
      console.log(
        `     [${w.segment.speaker || "?"}] piece ${w.pieceIndex + 1}/${w.groupSize} (${w.wordCount} word${w.wordCount === 1 ? "" : "s"}): "${text}"`,
      );
    }
  }

  // ── Stage 1: Discover speaker -> sequence mapping ──
  console.log(`\n   Stage 1: Speaker mapping`);
  const speakerMapping = await discoverSpeakerMapping(sequences, tracks, segments, voiceMap, speakerOverrides, opts?.episode);

  const unsure = voiceMap && unsureRoutes(speakerMapping, segments); // with no voices, --speakers has nobody to name
  if (unsure) throw new Error(unsure);

  opts?.stageDone?.("speakers");

  // Collect unique speakers that need matching (quotes + narration)
  const draftSpeakers = new Set<string>();
  for (const seg of segments) {
    if (seg.type === "speech") draftSpeakers.add(speakerKey(seg));
  }

  // Check all speakers are mapped
  for (const speaker of draftSpeakers) {
    if (!speakerMapping.has(speaker)) {
      console.log(`   WARN: No mapping for "${speaker}" — its lines will be text with no audio`);
    }
  }

  // ── Stage 1b: Filter alignment by retake-cleaned compositions ──
  const narrowed = new Map<SpeakerRoute, Narrowed>();
  // Two speakers can share one route (a voice name): it stays one, so its words are worked out once.
  const inCompositions = new Map<SpeakerRoute, SpeakerRoute>();
  for (const [speaker, found] of speakerMapping) {
    speakerMapping.set(speaker, found.map((route) => getOrMake(inCompositions, route, () => routeInCompositions(speaker, route, compositions ?? [], narrowed))));
  }

  const words = routeWords([...speakerMapping.values()].flat(), opts?.oneSpeaker);

  // All segments that need matching (quotes + narrations)
  const matchSegments = segments.filter((s) => s.type === "speech");

  console.log(`\n   Stage 2: Matching`);
  if (opts?.findPassages) await prewarmPassages(opts.findPassages, matchSegments, speakerMapping, words, opts);
  // One value per line (line-outcome.ts): the report, the counts and the emitted clips are read off
  // what the last pass returns.
  const traces: CascadeTrace[] | undefined = opts?.cascadeDebug ? [] : undefined;
  const placed = await placeLines(segments, speakerMapping, words, cascade, { skipNarration: opts?.skipNarration, traces });

  opts?.stageDone?.("matching");

  // Each pass reads what the one before it returned; the order is this list's.
  // with no sequence nothing was dropped from one, so there are no words to bridge
  const closest = settleLines(matchSegments, placed, words, sequences.length > 0 ? rawWordsBySpeaker(tracks) : new Map());
  const joined = explainJoinedLines(matchSegments, closest.outcomes, words);
  const explained = explainFilteredOut(matchSegments, joined, narrowed, opts?.oneSpeaker);
  const { outcomes, stats: overlapReconcile } = resolveOverlaps(explained);

  // ── Roundtrip verify — draft text vs placed span text ──
  // Runs on the post-reconcile spans so trims are reflected. Dropped-nested
  // segments are skipped (their audio plays inside the container's tau).
  const report: BuildReportEntry[] = [];
  {
    const verifiable: VerifiableSegment[] = [];
    for (const [seg, outcome] of outcomes) {
      const entry = reportEntry(seg, outcome);
      if (!entry) continue;
      report.push(entry);
      if (outcome.kind !== "placed") continue;
      // Same speaker-filtered alignment the matcher ran against — using the
      // full ref alignment would count cross-talk words as span extras.
      verifiable.push({ entry, alignment: words.of(outcome.route), spans: passagesOf(outcome.match) });
    }
    const unplaced = report.filter((r) => r.unplaced).length;
    const rtSummary = verifyRoundtrip(verifiable, unplaced);
    printRoundtripSummary(rtSummary, report);
  }

  opts?.stageDone?.("line passes");

  const counts = tally(outcomes);
  const stats: BuildCompositionStats = {
    totalQuotes: quotes.length,
    matched: counts.matched,
    lowConfidence: counts.lowConfidence,
    missed: counts.missed,
    narrationCount: narrations.length,
    narrationMatched: counts.narrationMatched,
    narrationMissed: counts.narrationMissed,
    headingCount,
    speakerMapping: Object.fromEntries(
      [...speakerMapping].map(([k, [v, ...more]]) => [
        k,
        { sequence: v.sequenceName, confidence: v.confidence, speakerId: v.speakerId, mediaRefId: v.mediaRefId, ...(more.length ? { also: more.map((r) => r.mediaRefId) } : {}) },
      ]),
    ),
    matchPaths: counts.matchPaths,
    overlapReconcile,
    ellipsisShortPieces: shortEllipsisWarnings.length,
    closestTakeWarnings: closest.warnings,
    textOnlyTaus: 0, // counted from the clips, once there are any (planBuild)
    report,
  };

  // Match-path breakdown — only print rows that fired so quiet builds stay quiet.
  const rows = MATCH_PATHS.map((p) =>
    [MATCH_PATH_INFO[p].label, counts.matchPaths[p], MATCH_PATH_INFO[p].description] as [string, number, string],
  );
  const fired = rows.filter(([, n]) => n > 0);
  if (fired.length > 0) {
    console.log(`\n   Match paths:`);
    const labelW = Math.max(...fired.map(([l]) => l.length));
    for (const [label, n, desc] of fired) {
      console.log(`     ${label.padEnd(labelW)}  ${String(n).padStart(3)}   ${desc}`);
    }
  }

  if (traces?.length) printCascadeDebugSummary(traces, cascade);

  return { outcomes, speakerMapping, repeats: repeatedLines(matchSegments, closest.outcomes, words), stats };
}

/** The route as the project's compositions leave it: only the words they play, once a retake was struck in
 *  one of them, and their text. `narrowed` gets what was taken away. */
function routeInCompositions(speaker: string, found: SpeakerRoute, compositions: readonly ResolvedComposition[], narrowed: Map<SpeakerRoute, Narrowed>): SpeakerRoute {
  const all = [...compositions];
  const windows = getActiveWindows(found.mediaRefId, all);
  const alignment = windows ? filterAlignmentByWindows(found.alignment, windows) : found.alignment;

  // Text of the non-blocked taus, for V2 matching
  const texts = all
    .filter((c) => c.sourceRefs.has(found.mediaRefId))
    .flatMap((c) => c.taus)
    .filter((tau) => tau.audioSegment?.mediaRefId === found.mediaRefId && !tau.isBlocked)
    .flatMap((tau) => tau.text.string?.trim() || []);
  const compositionText = texts.length > 0 ? texts.join(" ") : undefined;

  const route: SpeakerRoute = { ...found, alignment, ...(compositionText !== undefined && { compositionText }) };
  if (windows) {
    const by = struckIn(found.mediaRefId, all);
    narrowed.set(route, { whole: found.alignment, by });
    console.log(
      `   [FILTER] "${speaker}" alignment filtered: ${found.alignment.length} → ${alignment.length} words (${windows.length} active windows: struck clips in ${by.map((n) => `"${n}"`).join(", ")})`,
    );
  }
  if (compositionText !== undefined) console.log(`   [COMP-TEXT] "${speaker}" compositionText: ${compositionText.length} chars from ${texts.length} taus`);
  return route;
}
