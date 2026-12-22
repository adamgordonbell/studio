/**
 * build-composition.ts — Markdown draft -> Descript composition.
 *
 * Parse a markdown draft (with `> Speaker: text` quotes), match quoted passages
 * against alignment data using vector embeddings, and build a Descript composition.
 *
 * Three phases: parse -> match -> build.
 *
 * Usage as library:
 *   import { buildComposition } from './build-composition';
 *   const { doc, stats } = await buildComposition(doc, { draft: '/path/to/draft.md', dryRun: true });
 */

import crypto from "node:crypto";
import fs from "node:fs";
import { makeTau, assertMediaRefsExist } from "../doc-helpers.js";
import { validateDocumentDeep } from "../validate-project-lib.js";
import { wordSimilarity, MATCH_PATHS, MATCH_PATH_INFO } from "./match-quote.js";
import { moveToClosestTakes } from "./closest-take.js";
import { cascadeWith, type FindPassages } from "./match-cascade.js";

import { bridgeFragments } from "./gap-bridge.js";
import { explainJoinedLines } from "./joined-line.js";
import { isTextClip, matchOf, reportEntry, routeOf, tally, type LineOutcome } from "./line-outcome.js";
import { passagesOf } from "../types.js";
import { verifyRoundtrip, printRoundtripSummary, type VerifiableSegment } from "./roundtrip-verify.js";
import type {
  DescriptDocument,
  BuildCompositionStats,
  AlignmentWord,
  ResolvedProject,
  ResolvedSequence,
  ResolvedTrack,
  ResolvedComposition,
  ResolvedVoiceMap,
  LocateResult,
  Tau,
  CardBoundaryComponent,
  MarkerComponent,
  Composition,
  MatchDebugInfo,
} from "../types.js";
import { isNarration, isQuote, speakerKey, type ScriptSegment } from "../script.js";
import { buildSegments } from "./draft-model.js";

import { createComposition, pickVideoScene } from "../script-convert.js";
import { findShortEllipsisPieces, MIN_ELLIPSIS_PIECE_WORDS } from "./short-pieces.js";
import { chunkAlignment, discoverSpeakerMapping } from "./speaker-route.js";
import { filterAlignmentByWindows, getActiveWindows } from "./active-windows.js";
import { resolveOverlaps } from "./overlap.js";
import type { BuildReportEntry } from "./line-outcome.js";
import { printCascadeDebugSummary, type CascadeTrace } from "./cascade-debug.js";
import { rawWordsBySpeaker, routeWords } from "./route-words.js";
import { rescueFragments } from "./rescue-fragment.js";
import { placeLines } from "./place-lines.js";
import { prewarmPassages } from "./llm-prewarm.js";

// ─── 3. Speaker mapping helpers ─────────────────────────────────────────────

/**
 * Score how well a run of alignment words matches a run of draft words,
 * tolerating word splits (1 draft word -> 2 alignment words) and minor
 * insertions/deletions.
 *
 * Returns { matched, total } where matched/total is the fraction of draft
 * words accounted for.
 */
export function scoreProbe(alignWords: AlignmentWord[], draftWords: string[]): { matched: number; total: number } {
  let di = 0; // draft index
  let ai = 0; // alignment index
  let matched = 0;

  while (di < draftWords.length && ai < alignWords.length) {
    const sim = wordSimilarity(alignWords[ai].word, draftWords[di]);
    if (sim >= 0.6) {
      matched++;
      di++;
      ai++;
      continue;
    }

    // Check for word split: draft "PodCast" -> alignment "Pod" + "Cast"
    if (ai + 1 < alignWords.length) {
      const merged = alignWords[ai].word + alignWords[ai + 1].word;
      const mergeSim = wordSimilarity(merged, draftWords[di]);
      if (mergeSim >= 0.6) {
        matched++;
        di++;
        ai += 2;
        continue;
      }
    }

    // Check for word merge: draft "Pod" + "Cast" -> alignment "PodCast"
    if (di + 1 < draftWords.length) {
      const merged = draftWords[di] + draftWords[di + 1];
      const mergeSim = wordSimilarity(alignWords[ai].word, merged);
      if (mergeSim >= 0.6) {
        matched += 2;
        di += 2;
        ai++;
        continue;
      }
    }

    // Skip alignment word (filler, false start)
    ai++;
    // If we've skipped too many without a match, bail
    if (ai - (matched + (di - matched)) > 3) break;
  }

  return { matched, total: draftWords.length };
}

// ─── 4. Build composition ───────────────────────────────────────────────────

/**
 * Build a Descript composition from matched quotes.
 */

/**
 * Create a card boundary component anchored to a given tau.
 */
function makeCardBoundary(tauId: string, sortTiebreaker: number): CardBoundaryComponent {
  return {
    type: "cardBoundaryComponent",
    id: crypto.randomUUID(),
    offsetFromBaseTime: 0,
    offsetFromAnchor: 0,
    tauAnchor: { tauId, location: 0 },
    sortTiebreaker,
    isBlocked: false,
    baseType: "trackComponent",
    shortName: "component",
    layers: [],
    effects: [],
    videoFades: {
      fadeInDuration: -0.4,
      headCurve: "ease-in-and-out",
      headTransitionEffect: {
        type: "com.descript.smartTransition",
        id: crypto.randomUUID(),
        keyframes: [{ offset: 0, value: [1] }],
        isDisabled: false,
      },
    },
  };
}

/**
 * Build taus and card markers from the full segment list.
 */
interface BuildSegment {
  segment: ScriptSegment;
  outcome?: LineOutcome;
}

/** Count silent text-only taus (no audioSegment, non-empty text) in a tau list. */
function countTextOnlyTaus(taus: Tau[]): number {
  return taus.filter(
    (t) => !t.audioSegment && (t.text?.string ?? "").trim().length > 0,
  ).length;
}

function buildTausAndCards(allSegments: BuildSegment[]): {
  taus: Tau[];
  cardComponents: CardBoundaryComponent[];
  markerComponents: MarkerComponent[];
} {
  const taus: Tau[] = [];
  const pendingCards: { pendingIndex: number; text: string }[] = [];
  const pendingMarkers: { pendingIndex: number; text: string }[] = [];

  for (const entry of allSegments) {
    const seg = entry.segment;

    if (seg.type === "heading") {
      const hashes = "#".repeat(seg.level ?? 1);
      const markerText = `${hashes} ${seg.text}`;
      pendingCards.push({ pendingIndex: taus.length, text: seg.text });
      pendingMarkers.push({ pendingIndex: taus.length, text: markerText });
      continue;
    }

    if (entry.outcome?.kind !== "placed") {
      if (isTextClip(seg, entry.outcome)) {
        // Unmatched or not-in-recording -> Descript "script clip".
        // Descript's native script clips require isScriptClip=true AND an audioSegment
        // with a valid mediaRefId (the sequence's media ref). Without the mediaRefId,
        // the tau either gets stripped during import or doesn't render in the UI.
        // Script clip: text-only tau with NO audioSegment, matching the
        // structure Descript creates when you type text in the editor.
        // isScriptClip must be false and audioSegment must be absent —
        // any audioSegment triggers the CRDT normalizer's merge/strip logic.
        const label = isQuote(seg) && seg.speaker ? `[${seg.speaker}] ` : "";
        const trailing = seg.continuesAsParagraph ? "" : "\n";
        taus.push({
          id: crypto.randomUUID(),
          text: { string: label + seg.text + trailing, attributes: [] },
          ignoreAlignment: false,
          isBlocked: false,
          isScriptClip: false,
        });
      }
      continue;
    }

    // Matched quote or narration -> audio tau(s) referencing the sequence's mediaRef
    const { match, route } = entry.outcome;
    const alignWords = route.alignment;
    const mediaRefId = route.mediaRefId;

    // One tau per passage — match.startTime/endTime only covers the first, so
    // building a single tau silently dropped the rest (observed: two 10–20w tails lost).
    const segments = passagesOf(match);

    for (let pieceIdx = 0; pieceIdx < segments.length; pieceIdx++) {
      const seg_range = segments[pieceIdx];
      // Single span: the draft text describes the whole tau. Multi-passage:
      // the draft text can't be split reliably across passages, so derive
      // each piece's text from the alignment words it actually plays.
      const text =
        segments.length === 1
          ? seg.text
          : alignWords
              .filter((w) => {
                const mid = (w.startTime + w.endTime) / 2;
                return mid >= seg_range.startTime && mid < seg_range.endTime;
              })
              .map((w) => w.word)
              .join(" ");

      // Snap tau start to alignment word boundary with pre-roll into any gap.
      // The naive PRE_ROLL can back into the previous word when words are
      // continuous (no silence gap), causing Descript to show dotted underlines.
      const PRE_ROLL = 0.12; // 120ms
      const firstWord = alignWords.find((w) => {
        const mid = (w.startTime + w.endTime) / 2;
        return mid >= seg_range.startTime && mid < seg_range.endTime;
      });
      let offset: number;
      if (firstWord) {
        // Find the previous word to see how much gap is available
        const wIdx = alignWords.indexOf(firstWord);
        const prevWord = wIdx > 0 ? alignWords[wIdx - 1] : null;
        const gapBefore = prevWord ? firstWord.startTime - prevWord.endTime : firstWord.startTime;
        // Use up to PRE_ROLL of the available gap, but never go past the word start
        offset = firstWord.startTime - Math.min(PRE_ROLL, gapBefore);
      } else {
        offset = Math.max(0, seg_range.startTime - PRE_ROLL);
      }

      // Continuation pieces (split-on-ellipsis pieces 1..N-1, and all but the
      // last passage of a multi-passage match) drop the trailing `\n`.
      // Descript UI treats `\n` (or speaker change) as the paragraph break, so
      // consecutive same-speaker taus without `\n` render as one paragraph.
      const isLastPiece = pieceIdx === segments.length - 1;
      const trailing = !isLastPiece || seg.continuesAsParagraph ? "" : "\n";
      taus.push(
        makeTau({
          text: text + trailing,
          mediaRefId,
          offset,
          duration: seg_range.endTime - offset,
          suppressAutoMerge: true,
        }),
      );
    }
  }

  // Resolve card boundaries -> anchor to actual tau IDs.
  // Strictly increasing tiebreakers: an exact (tau, location, offset,
  // tiebreaker) tie is unorderable for Descript's component-order validator,
  // and later edits (silence-trim reanchoring) can collapse distinct anchor
  // taus onto one tau — the tiebreaker is what keeps components orderable then.
  const resolvedCards: CardBoundaryComponent[] = [];
  let cardTiebreaker = 0.002;
  for (const card of pendingCards) {
    const anchorIdx = Math.min(card.pendingIndex, taus.length - 1);
    if (anchorIdx < 0) continue;

    resolvedCards.push(makeCardBoundary(taus[anchorIdx].id, cardTiebreaker));
    cardTiebreaker += 0.001;
  }

  // Resolve markers -> named heading labels on noAudioTrack
  const resolvedMarkers: MarkerComponent[] = [];
  let markerTiebreaker = 0.003;
  for (const marker of pendingMarkers) {
    const anchorIdx = Math.min(marker.pendingIndex, taus.length - 1);
    if (anchorIdx < 0) continue;

    resolvedMarkers.push({
      type: "markerComponent",
      id: crypto.randomUUID(),
      offsetFromBaseTime: 0,
      offsetFromAnchor: 0,
      tauAnchor: { tauId: taus[anchorIdx].id, location: 0 },
      sortTiebreaker: markerTiebreaker,
      isBlocked: false,
      baseType: "trackComponent",
      shortName: "component",
      text: marker.text,
    });
    markerTiebreaker += 0.001;
  }

  return { taus, cardComponents: resolvedCards, markerComponents: resolvedMarkers };
}

function buildCompositionFromSegments(
  allSegments: BuildSegment[],
  compositionName: string,
  videoMetadata?: { width: number; height: number; framerateNumerator: number; framerateDenominator: number },
  sequenceSceneId?: string,
): Composition {
  const { taus, cardComponents, markerComponents } = buildTausAndCards(allSegments);
  return createComposition(
    { taus, markers: markerComponents, cards: cardComponents },
    compositionName,
    videoMetadata ? { videoMetadata, sequenceSceneId } : undefined,
  );
}

// ─── Orchestrator ───────────────────────────────────────────────────────────

/**
 * Locate draft segments in the recording — speaker mapping, embedding, matching, refinement.
 *
 * This is the "find where each draft paragraph lives in the recording" layer.
 * Pure matching: no Descript document mutation, no tau construction.
 */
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
    /** The LLM tier (llm-match.ts), for the lines no free step places. Left out: nothing is asked of a model. */
    findPassages?: FindPassages;
  },
): Promise<LocateResult> {
  const cascade = cascadeWith(opts?.findPassages);
  const quotes = segments.filter((s) => isQuote(s));
  const narrations = segments.filter((s) => isNarration(s));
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
  const speakerMapping = await discoverSpeakerMapping(sequences, tracks, segments, voiceMap, speakerOverrides);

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
  if (compositions && compositions.length > 0) {
    for (const [speaker, route] of speakerMapping) {
      const windows = getActiveWindows(route.mediaRefId, compositions);
      if (windows) {
        const before = route.alignment.length;
        route.alignment = filterAlignmentByWindows(route.alignment, windows);
        route.chunks = chunkAlignment(route.alignment);
        const after = route.alignment.length;
        console.log(
          `   [FILTER] "${speaker}" alignment filtered: ${before} → ${after} words (${windows.length} active windows)`,
        );
      }

      // Build compositionText from non-blocked taus for V2 matching
      const relevant = compositions.filter((c) => c.sourceRefs.has(route.mediaRefId));
      if (relevant.length > 0) {
        const nonBlockedTexts: string[] = [];
        for (const rc of relevant) {
          for (const tau of rc.taus) {
            if (tau.audioSegment?.mediaRefId === route.mediaRefId && !tau.isBlocked) {
              const text = tau.text.string?.trim();
              if (text) nonBlockedTexts.push(text);
            }
          }
        }
        if (nonBlockedTexts.length > 0) {
          route.compositionText = nonBlockedTexts.join(" ");
          console.log(
            `   [COMP-TEXT] "${speaker}" compositionText: ${route.compositionText.length} chars from ${nonBlockedTexts.length} taus`,
          );
        }
      }
    }
  }

  const words = routeWords(speakerMapping.values(), opts?.oneSpeaker);

  // All segments that need matching (quotes + narrations)
  const matchSegments = segments.filter((s) => s.type === "speech");

  console.log(`\n   Stage 2: Matching`);
  if (opts?.findPassages) await prewarmPassages(opts.findPassages, matchSegments, speakerMapping, words, opts);
  // One value per line (line-outcome.ts): each pass below replaces it, and the report, the counts
  // and the emitted clips are read off it at the end.
  const traces: CascadeTrace[] | undefined = opts?.cascadeDebug ? [] : undefined;
  const outcomes = await placeLines(segments, speakerMapping, words, cascade, { skipNarration: opts?.skipNarration, traces });

  // ── Stage 2b½: Anchor-bounded rescue ──
  rescueFragments(matchSegments, outcomes, words);

  // ── Stage 2b¾: Gap bridge for dominated cross-talk fragments ──
  if (sequences.length > 0) bridgeFragments(matchSegments, outcomes, rawWordsBySpeaker(tracks));

  // ── Stage 2b⅞: Closest takes for ellipsis pieces ──
  const closestTakeWarnings = moveToClosestTakes(matchSegments, outcomes, words);

  // ── Stage 2b⅞ (cont.): Joined lines ──
  explainJoinedLines(matchSegments, outcomes, words);

  // ── Stage 2c: Reconcile overlapping matches (Step B) ──
  const overlapReconcile = resolveOverlaps(outcomes);

  // ── Stage 2d: Roundtrip verify — draft text vs placed span text ──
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
      [...speakerMapping].map(([k, v]) => [
        k,
        { sequence: v.sequenceName, confidence: v.confidence, speakerId: v.speakerId, mediaRefId: v.mediaRefId },
      ]),
    ),
    matchPaths: counts.matchPaths,
    overlapReconcile,
    ellipsisShortPieces: shortEllipsisWarnings.length,
    closestTakeWarnings,
    textOnlyTaus: 0, // set in assembleComposition from the built taus (ground truth)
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

  return { outcomes, speakerMapping, stats };
}

// ─── 7. Assembly — LocateResult → Composition in document ────────────────────

/**
 * Assemble a Descript composition from located segments.
 *
 * Takes the output of locateSegments and constructs taus, cards, markers,
 * validates, and inserts into the document. Pure construction — no matching.
 */
export function assembleComposition(
  segments: ScriptSegment[],
  located: LocateResult,
  project: ResolvedProject,
  compositionName: string,
  /** `--scene`: the track scene whose picture every card shows (id / name / fragment). */
  scene?: string,
): { doc: DescriptDocument; stats: BuildCompositionStats } {
  const doc = project.doc;
  const { outcomes, stats } = located;

  const allSegments = segments.map((segment) => ({ segment, outcome: outcomes.get(segment) }));

  // Detect video metadata from source tracks — the shared camera pick, overridable with --scene.
  const videoSeq = pickVideoScene(project.doc, scene);
  const videoMeta = videoSeq?.videoMetadata
    ? {
        width: videoSeq.videoMetadata.width,
        height: videoSeq.videoMetadata.height,
        framerateNumerator: videoSeq.videoMetadata.framerateNumerator,
        framerateDenominator: videoSeq.videoMetadata.framerateDenominator,
      }
    : undefined;

  // The picture layer on every card points at that track scene (see fillVideoCardLayers).
  const composition = buildCompositionFromSegments(allSegments, compositionName, videoMeta, videoSeq?.id);

  // Ground-truth count of silent text-only taus actually emitted (no audioSegment,
  // non-empty text). Counted from the built taus rather than the match stats so it
  // reflects every stage — [SCRIPT]/NONE judgements AND reconcile drops alike.
  stats.textOnlyTaus = countTextOnlyTaus(composition.timeline.superTau.taus);

  // Cross-ref check: every tau's mediaRefId must exist in mediaLibrary
  const mediaRefIds = new Set(project.mediaRefById.keys());
  assertMediaRefsExist(composition.timeline.superTau.taus, mediaRefIds);

  // Register in document
  doc.compositions = doc.compositions || [];
  doc.compositions.push(composition);
  if (doc.rootCompositionFolder) {
    doc.rootCompositionFolder.items = doc.rootCompositionFolder.items || [];
    doc.rootCompositionFolder.items.push({ id: composition.id, type: "composition" });
  }

  // Validate our own output
  const validation = validateDocumentDeep(doc);
  if (validation.errors.length > 0) {
    throw new Error(`buildComposition produced invalid document:\n${validation.errors.join("\n")}`);
  }

  return { doc, stats };
}

// ─── 8. Top-level entry point ────────────────────────────────────────────────

/**
 * Build a composition from a markdown draft.
 *
 * Thin wrapper: parse → locateSegments → assembleComposition.
 */
export async function buildComposition(
  project: ResolvedProject,
  options: { draft?: string; name?: string; dryRun?: boolean; scene?: string } = {},
): Promise<{ doc: DescriptDocument; stats: BuildCompositionStats; matches?: MatchDebugInfo[] }> {
  const { draft, name = "composition", dryRun = false, scene } = options;
  const doc = project.doc;

  if (!draft) throw new Error("--draft <path> is required");

  const markdown = fs.readFileSync(draft, "utf-8");
  const segments = buildSegments(markdown);

  if (segments.filter((s) => isQuote(s)).length === 0) {
    throw new Error("No quotes found in draft (expected > Speaker: text format)");
  }

  // Stage 1-3: locate segments in the recording
  const located = await locateSegments(segments, project.sequences, project.tracks, project.compositions, project.voiceMap);

  if (dryRun) {
    // Include individual match details for testing
    const matches: MatchDebugInfo[] = [];
    for (const seg of segments) {
      const outcome = located.outcomes.get(seg);
      const match = matchOf(outcome);
      matches.push({
        type: seg.type,
        speaker: seg.speaker || null,
        text: seg.text,
        scriptClip: outcome?.kind === "script" || outcome?.kind === "unplaced",
        match: match
          ? {
              startTime: match.startTime,
              endTime: match.endTime,
              confidence: match.confidence,
              llmSegments: match.llmSegments || undefined,
              mediaRefId: routeOf(outcome)?.mediaRefId,
            }
          : null,
      });
    }
    return { doc, stats: located.stats, matches };
  }

  // Stage 4: assemble composition and insert into document
  return assembleComposition(segments, located, project, name, scene);
}
