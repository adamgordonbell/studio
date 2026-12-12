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
import { formatTime } from "../utils.js";
import { makeTau, assertMediaRefsExist } from "../doc-helpers.js";
import { validateDocumentDeep } from "../validate-project-lib.js";
import {
  computeGapBreaks,
  matchQuoteV2,
  passageToTimestamps,
  tryNextLineMatch,
  normalizeWord,
  splitHyphens,
  wordSimilarity,
  NEXT_LINE_WINDOW_SECONDS,
  NEXT_LINE_FUZZY_THRESHOLD,
  MATCH_PATHS,
  MATCH_PATH_INFO,
  newMatchPathCounters,
  flushLLMCacheStats,
  makeGapOccupancy,
  preferImmediateRetake,
} from "./match-quote.js";
import {
  locateOne,
  locateOneWithTrace,
  TODAY_CASCADE,
  buildAlignmentBySpeaker,
  type MatchQuery,
  type MatchContext,
  type LocateOneTrace,
  type Step,
} from "./match-cascade.js";

// Re-export tier code for the lib/build-composition.ts shim and tests that
// import from it. Tier code lives in match-quote.ts; build-composition.ts is
// the orchestrator.
export {
  matchQuoteV2,
  passageToTimestamps,
  tryNextLineMatch,
  normalizeWord,
  wordSimilarity,
  NEXT_LINE_WINDOW_SECONDS,
  NEXT_LINE_FUZZY_THRESHOLD,
  MATCH_PATHS,
  MATCH_PATH_INFO,
  newMatchPathCounters,
};
import { embedTexts, cosineSim } from "../embed-utils.js";
import { remapToSequenceTime } from "../resolve-formatted-words.js";
import { bridgeDominatedFragment } from "./gap-bridge.js";
import { asAudioTime, asSpeakerId, asSpeakerAlignment } from "../types.js";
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
  AlignmentChunk,
  MatchResult,
  SegmentMatch,
  SpeakerAlignment,
  SpeakerId,
  SpeakerRoute,
  LocateResult,
  Tau,
  CardBoundaryComponent,
  MarkerComponent,
  Composition,
  MatchDebugInfo,
} from "../types.js";
import { markdownToScript, SPEAKER_LABEL, type ScriptSegment } from "../script.js";
import { createComposition, pickVideoScene } from "../script-convert.js";

// ─── 1. Parse markdown ──────────────────────────────────────────────────────

// ─── ScriptSegment helpers ───────────────────────────────────────────────────

function isQuote(seg: ScriptSegment): boolean {
  return seg.type === "speech" && !!seg.speaker;
}
function isNarration(seg: ScriptSegment): boolean {
  return seg.type === "speech" && !seg.speaker;
}

/**
 * A line struck out whole with the `~~` before its block marker: `~~> Name: text~~`,
 * `~~# Heading~~`. Group 1 is the indent, group 2 the marker (a quote's label included).
 */
const STRUCK_LINE_RE = new RegExp(String.raw`^([ \t]*)~~[ \t]*((?:${SPEAKER_LABEL}|>[> \t]*|#{1,6}[ \t])[ \t]*)`, "gm");

/**
 * How much of a line's text is inside `~~` strikeout, the way the episode-format grammar counts
 * it: `all` when no word is left once every `~~…~~` run is taken out, else `part`.
 */
function strikeState(text: string): "part" | "all" | undefined {
  if (!text.includes("~~")) return undefined;
  return /[\p{L}\p{N}_]/u.test(text.replace(/~~[\s\S]*?~~/g, "")) ? "part" : "all";
}

/** The draft as written: `~~` markers out of a segment's text, the words kept, and on a speech
 *  segment a note of how much was struck. The build does not use this: see `cutStrikes`. */
function readStrikes(seg: ScriptSegment): ScriptSegment {
  if (!seg.text.includes("~~")) return seg;
  const text = seg.text
    .replace(/~~/g, "")
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .trim();
  const struck = seg.type === "speech" ? strikeState(seg.text) : undefined;
  return struck ? { ...seg, text, struck } : { ...seg, text };
}

const HAS_WORD_RE = /[\p{L}\p{N}]/u;

/**
 * The build's reading of `~~`: inside a line, `~~text~~` is a trim, and those words are cut. They
 * are in the recording, between what is kept, so the kept text on each side of a cut is matched on
 * its own: the pieces are joined with ` ... ` and `splitOnEllipsis` makes a segment of each, the
 * same as a join the draft wrote itself. A cut at the start or end of a line leaves one piece. A
 * line with no word left (a whole struck line) comes back empty and is not built. A `~~` with no
 * partner cuts nothing.
 */
function cutStrikes(seg: ScriptSegment): ScriptSegment {
  if (!seg.text.includes("~~")) return seg;
  const pieces = seg.text
    .split(/~~[\s\S]*?~~/)
    .map((piece) =>
      piece
        .replace(/[ \t]*~~[ \t]*/g, " ")
        .split("\n")
        .map((line) => line.trim())
        .join("\n")
        .trim(),
    )
    .filter((piece) => HAS_WORD_RE.test(piece))
    // a cut beside a ` ... ` the draft already has is one cut
    .map((piece, i, all) => {
      let p = i > 0 ? piece.replace(/^(?:\.{3,}|…)\s+/, "") : piece;
      if (i < all.length - 1) p = p.replace(/\s+(?:\.{3,}|…)$/, "");
      return p;
    });
  if (seg.type !== "speech") return { ...seg, text: pieces.join(" ") };
  return { ...seg, text: pieces.join(" ... "), struck: strikeState(seg.text) };
}

/** A quote line's label, then the leading `...` that marks a mid-turn start. */
const LEADING_ELLIPSIS_RE = new RegExp(String.raw`^(${SPEAKER_LABEL}\s*)\.{3}\s*`, "gm");

/** A draft's segments before the ` ... ` split. `forBuild` takes the leading `...` off quote lines
 *  and cuts struck words. */
function readDraft(markdown: string, forBuild = false): ScriptSegment[] {
  // Strip HTML comments (<!-- ... -->)
  let cleaned = markdown.replace(/<!--[\s\S]*?-->/g, "");
  // Strip leading ... segment-break markers from quotes
  if (forBuild) cleaned = cleaned.replace(LEADING_ELLIPSIS_RE, "$1");
  // A whole struck line is still the quote or heading it was: put the `~~` after its marker.
  cleaned = cleaned.replace(STRUCK_LINE_RE, (_m, indent: string, marker: string) => `${indent}${marker}~~`);
  const { segments } = markdownToScript(cleaned, { labelStartsSegment: true });
  if (forBuild) {
    // the anchor first: it ends the line, after any cut
    return segments
      .map((seg) => ({ seg, cut: cutStrikes(extractAnchor(seg)) }))
      .filter(({ seg, cut }) => cut.text !== "" || (cut.type === "heading" && !seg.text.includes("~~")))
      .map(({ cut }) => cut);
  }
  return segments
    .map(readStrikes)
    .filter((seg) => seg.type === "heading" || seg.text !== "")
    .map(extractAnchor);
}

/**
 * Parse a markdown draft into segments: the draft as written. The episode-format conformance
 * fixtures hold this to the grammar.
 *
 * Wraps `markdownToScript` with these transforms:
 *   - strips HTML comments
 *   - strips `~~` strikethrough markers (text is preserved; `struck` records how much was struck)
 *   - moves a trailing `{@t}` to `anchor`
 *   - splits speech segments on mid-quote ` ... ` / ` … ` (see `splitOnEllipsis`)
 */
export function parseDraft(markdown: string): ScriptSegment[] {
  return splitOnEllipsis(readDraft(markdown));
}

/**
 * The segments the build matches. Two things differ from `parseDraft`, the draft as written:
 *   - the leading `...` of a labelled quote line is taken off. The marker says the turn starts
 *     mid-sentence, its start trimmed; it is not something to find in the recording or show in the
 *     composition.
 *   - `~~struck~~` words are cut (`cutStrikes`): a trim inside a line splits it into pieces, and a
 *     line struck whole is gone.
 * So the indices are this function's own, not `parseDraft`'s; `draftLines` addresses these.
 */
export function buildSegments(markdown: string): ScriptSegment[] {
  return splitOnEllipsis(readDraft(markdown, true));
}

/**
 * Trailing `{@t}` on a speech line → `segment.anchor` (seconds), removed from the
 * text. `t` is seconds (`754.3`), `m:ss.s` (`12:34.5`) or `h:mm:ss.s`. Lines
 * without one are untouched and match exactly as before.
 */
export const ANCHOR_RE = /\s*\{@\s*((?:\d+:)?(?:\d+:)?\d+(?:\.\d+)?)\s*\}\s*$/;
export function parseAnchorTime(t: string): number {
  return t.split(":").reduce((acc, part) => acc * 60 + Number(part), 0);
}
function extractAnchor(seg: ScriptSegment): ScriptSegment {
  if (seg.type !== "speech") return seg;
  const m = seg.text.match(ANCHOR_RE);
  if (!m) return seg;
  return { ...seg, text: seg.text.slice(0, m.index).trimEnd(), anchor: parseAnchorTime(m[1]) };
}

/**
 * Mid-quote ellipsis acts as a "skip middle" splitter — turns one quote into
 * N independently-matched pieces that emit as N taus, but render as one
 * paragraph in Descript UI (intermediate taus carry no trailing `\n`) and
 * coalesce to one line in the dump (`coalesceScript` joins on space). The
 * leading `... ` we re-attach to pieces 2..N is what survives the round-trip
 * back through `parseDraft` → another split.
 *
 * Splitter rule: whitespace + 3+ dots (or `…`) + whitespace, and at least one
 * non-empty word on each side. This skips trailing/leading stylistic
 * ellipsis ("I trailed off…") and natural-pause mid-word forms ("well...what").
 */
const ELLIPSIS_SPLIT_RE = /\s+(?:\.{3,}|…)\s+/;

export function splitOnEllipsis(segments: ScriptSegment[]): ScriptSegment[] {
  const out: ScriptSegment[] = [];
  for (const seg of segments) {
    if (seg.type !== "speech" || !ELLIPSIS_SPLIT_RE.test(seg.text)) {
      out.push(seg);
      continue;
    }
    const parts = seg.text.split(ELLIPSIS_SPLIT_RE).map((p) => p.trim()).filter(Boolean);
    if (parts.length <= 1) {
      out.push(seg);
      continue;
    }
    parts.forEach((text, i) => {
      out.push({
        ...seg,
        text: i === 0 ? text : `... ${text}`,
        continuesAsParagraph: i < parts.length - 1 ? true : undefined,
        anchor: i === 0 ? seg.anchor : undefined,
      });
    });
  }
  return out;
}

/**
 * Each ellipsis piece anchors independently in audio (Tier 0 next-line picks
 * the first occurrence in the priorEnd window). A piece with too few words
 * can match a wrong occurrence — e.g. "Yeah ... so the burger thing" picks the
 * first "Yeah" after priorEnd, which may not be the one that precedes "so the
 * burger thing" in audio. Surface those for human review at build time.
 *
 * Threshold is conservative — 3+ words is usually enough to be locally unique
 * within a 60-second priorEnd window.
 */
export const MIN_ELLIPSIS_PIECE_WORDS = 3;

export type EllipsisShortWarning = {
  segment: ScriptSegment;
  pieceIndex: number;
  groupSize: number;
  wordCount: number;
};

export function findShortEllipsisPieces(segments: ScriptSegment[]): EllipsisShortWarning[] {
  const warnings: EllipsisShortWarning[] = [];
  let group: ScriptSegment[] = [];

  const flush = () => {
    if (group.length < 2) {
      group = [];
      return;
    }
    for (let i = 0; i < group.length; i++) {
      const seg = group[i];
      const stripped = i === 0 ? seg.text : seg.text.replace(/^\s*(?:\.{3,}|…)\s+/, "");
      const wordCount = stripped.split(/\s+/).filter(Boolean).length;
      if (wordCount < MIN_ELLIPSIS_PIECE_WORDS) {
        warnings.push({ segment: seg, pieceIndex: i, groupSize: group.length, wordCount });
      }
    }
    group = [];
  };

  for (const seg of segments) {
    if (seg.type !== "speech") {
      flush();
      continue;
    }
    group.push(seg);
    if (!seg.continuesAsParagraph) flush();
  }
  flush();

  return warnings;
}

// ─── 2. Chunk alignment data ────────────────────────────────────────────────

const SENTENCE_ENDERS = /[.?!]/;
const MIN_CHUNK_WORDS = 15;
const MAX_CHUNK_WORDS = 60;
const PAUSE_THRESHOLD = 0.5; // seconds

/**
 * Chunk alignment words into sentence-sized pieces for embedding.
 *
 * Breaks at: speaker changes, sentence boundaries (.?!), natural pauses (>0.5s gap),
 * and hard limit of MAX_CHUNK_WORDS.
 */
export function chunkAlignment(words: AlignmentWord[]): AlignmentChunk[] {
  if (!words || words.length === 0) return [];

  const chunks: AlignmentChunk[] = [];
  let chunkStart = 0;

  function emitChunk(start: number, end: number) {
    if (start >= end) return;
    const slice = words.slice(start, end);
    const text = slice.map((w) => w.word).join(" ");
    const sid = slice[0].speaker?.speakerId;
    chunks.push({
      text,
      speakerId: sid ? asSpeakerId(sid) : undefined,
      startTime: slice[0].startTime,
      endTime: slice[slice.length - 1].endTime,
      wordStart: start,
      wordEnd: end,
    });
  }

  for (let i = 1; i < words.length; i++) {
    const prev = words[i - 1];
    const curr = words[i];
    const chunkLen = i - chunkStart;

    // Always break on speaker change
    const speakerChanged = curr.speaker?.speakerId !== prev.speaker?.speakerId;
    if (speakerChanged) {
      emitChunk(chunkStart, i);
      chunkStart = i;
      continue;
    }

    // Break at sentence boundary or pause, if we have enough words
    if (chunkLen >= MIN_CHUNK_WORDS) {
      const gap = curr.startTime - prev.endTime;
      const sentenceEnd = SENTENCE_ENDERS.test(prev.word);

      if (sentenceEnd || gap > PAUSE_THRESHOLD) {
        emitChunk(chunkStart, i);
        chunkStart = i;
        continue;
      }
    }

    // Hard break at max words
    if (chunkLen >= MAX_CHUNK_WORDS) {
      emitChunk(chunkStart, i);
      chunkStart = i;
    }
  }

  // Emit remaining
  emitChunk(chunkStart, words.length);
  return chunks;
}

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
  match: MatchResult | null;
  mediaRefId?: string;
  alignment?: AlignmentWord[];
  scriptClip?: boolean;
}

/** Pair parsed segments with their (post-reconcile) match info for tau construction. */
function toBuildSegments(
  segments: ScriptSegment[],
  segmentMatches: Map<ScriptSegment, SegmentMatch>,
): BuildSegment[] {
  return segments.map((seg) => {
    const matchInfo = segmentMatches.get(seg);
    if (matchInfo) {
      return {
        segment: seg,
        match: matchInfo.match,
        mediaRefId: matchInfo.mediaRefId,
        alignment: matchInfo.alignment,
        scriptClip: matchInfo.scriptClip,
      };
    }
    return { segment: seg, match: null };
  });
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

    if (!entry.match) {
      if (isNarration(seg) || entry.scriptClip) {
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
    const alignWords = entry.alignment || [];
    const mediaRefId = entry.mediaRefId;

    // Multi-passage LLM matches (llmSegments) need one tau per passage —
    // match.startTime/endTime only covers the first passage, so building a
    // single tau silently dropped the rest (observed: two 10–20w tails lost).
    const segments =
      entry.match.llmSegments && entry.match.llmSegments.length > 1
        ? entry.match.llmSegments.map((s) => ({ startTime: s.startTime as number, endTime: s.endTime as number }))
        : [{ startTime: entry.match.startTime, endTime: entry.match.endTime }];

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

// ─── 5. Speaker -> Sequence mapping ──────────────────────────────────────────

const SAMPLES_PER_SPEAKER = 8;
const MAPPING_CONFIDENCE_THRESHOLD = 0.5;

/**
 * Discover which sequence each draft speaker maps to by sampling.
 *
 * For each unique speaker in the draft (including "narrator" for plain text),
 * take a few representative segments, embed them, and score against candidate
 * chunk groups. The best-scoring group wins.
 *
 * When a combined transcript exists, matches against speaker-grouped chunks from
 * the combined alignment (timestamps native to the combined mediaRef). Falls back
 * to per-sequence matching when no combined transcript is available.
 */
export async function discoverSpeakerMapping(
  sequences: ResolvedSequence[],
  tracks: ResolvedTrack[],
  segments: ScriptSegment[],
  voiceMap?: ResolvedVoiceMap,
  speakerOverrides?: Map<string, string>,
): Promise<Map<string, SpeakerRoute>> {

  // Build candidate groups for speaker scoring.
  // When combined alignment is available, group chunks by speakerId (timestamps
  // are native to the combined mediaRef — no coordinate mismatch).
  // Otherwise fall back to per-track alignments.
  interface CandidateGroup {
    label: string; // display name for logging
    mediaRefId: string; // mediaRefId for taus
    alignment: AlignmentWord[]; // alignment words for boundary refinement
    chunks: AlignmentChunk[]; // chunks for embedding/matching
    speakerId?: SpeakerId; // combined-path only: the speakerId from alignment
  }

  const candidates: CandidateGroup[] = [];

  if (sequences.length > 0) {
    for (const sequence of sequences) {
      const combinedMediaRefId = sequence.mediaRef.id;
      const combinedAlignment = sequence.alignment;
      const combinedChunks = chunkAlignment(combinedAlignment);
      const trackCount = sequence.tracks.length;
      console.log(
        `   Sequence: "${sequence.transcript.name}" (mediaRefId=${combinedMediaRefId.substring(0, 8)}, ${trackCount} tracks, ${combinedAlignment.length} words, ${combinedChunks.length} chunks)`,
      );

      // Group chunks by speakerId
      const chunksBySpeaker = new Map<string, AlignmentChunk[]>();
      for (const chunk of combinedChunks) {
        const sid = chunk.speakerId || "unknown";
        if (!chunksBySpeaker.has(sid)) chunksBySpeaker.set(sid, []);
        chunksBySpeaker.get(sid)!.push(chunk);
      }

      for (const [speakerId, chunks] of chunksBySpeaker) {
        candidates.push({
          label: speakerId.substring(0, 8),
          mediaRefId: combinedMediaRefId,
          alignment: combinedAlignment,
          chunks,
          speakerId: asSpeakerId(speakerId),
        });
      }
    }
  } else {
    // Fallback: per-track alignments (no combined sequence available)
    for (const track of tracks) {
      candidates.push({
        label: track.scene.name || "unnamed",
        mediaRefId: track.mediaRef.id,
        alignment: track.alignment,
        chunks: chunkAlignment(track.alignment),
      });
    }
  }

  if (candidates.length === 0) {
    throw new Error("No tracks with alignment data found");
  }

  // ── Explicit speaker overrides (--speakers flag) ──
  // When provided, bypass embedding discovery entirely. Map draft speaker
  // names to candidates by matching voice names to candidate speakerIds.
  if (speakerOverrides && speakerOverrides.size > 0 && voiceMap) {
    // Build voiceName → speakerId lookup.
    // Voice.speakerId is optional; voice.id is always present and is
    // used as the speakerId in alignment words when we create the project.
    const speakerIdByName = new Map<string, string>();
    for (const voice of voiceMap.voices) {
      if (voice.name) {
        const sid = voice.speakerId || voice.id;
        speakerIdByName.set(voice.name.toLowerCase(), sid);
      }
    }

    // Build speakerId → candidate lookup
    const candidateBySpeakerId = new Map<string, CandidateGroup>();
    for (const cand of candidates) {
      if (cand.speakerId) candidateBySpeakerId.set(cand.speakerId, cand);
    }

    const mapping = new Map<string, SpeakerRoute>();
    for (const [draftSpeaker, voiceName] of speakerOverrides) {
      const speakerId = speakerIdByName.get(voiceName.toLowerCase());
      if (!speakerId) {
        console.log(`   WARN: --speakers "${draftSpeaker}:${voiceName}" — no voice named "${voiceName}"`);
        continue;
      }
      const cand = candidateBySpeakerId.get(speakerId);
      if (!cand) {
        console.log(`   WARN: --speakers "${draftSpeaker}:${voiceName}" — voice found but no candidate for speakerId`);
        continue;
      }
      mapping.set(draftSpeaker, {
        sequenceName: cand.label,
        mediaRefId: cand.mediaRefId,
        alignment: cand.alignment,
        chunks: cand.chunks,
        speakerId: cand.speakerId,
        confidence: 1.0,
      });
      console.log(`   [OVERRIDE] "${draftSpeaker}" -> "${cand.label}" (voice: "${voiceName}")`);
    }
    return mapping;
  }

  // Collect unique speakers from draft
  // Quotes have explicit speakers; narration is "narrator"
  const speakerSegments = new Map<string, string[]>(); // speaker name -> sample texts
  for (const seg of segments) {
    if (isQuote(seg) && seg.text.length >= 30) {
      const key = seg.speaker!.toLowerCase();
      if (!speakerSegments.has(key)) speakerSegments.set(key, []);
      speakerSegments.get(key)!.push(seg.text);
    }
    if (isNarration(seg) && seg.text.length >= 30) {
      if (!speakerSegments.has("narrator")) speakerSegments.set("narrator", []);
      speakerSegments.get("narrator")!.push(seg.text);
    }
  }

  // Sample up to N segments per speaker (spread evenly across the draft)
  const speakerSamples = new Map<string, string[]>();
  for (const [speaker, texts] of speakerSegments) {
    const step = Math.max(1, Math.floor(texts.length / SAMPLES_PER_SPEAKER));
    const samples: string[] = [];
    for (let i = 0; i < texts.length && samples.length < SAMPLES_PER_SPEAKER; i += step) {
      samples.push(texts[i]);
    }
    speakerSamples.set(speaker, samples);
  }

  // Embed: all samples + all candidate chunks
  const sampleTexts: string[] = [];
  const sampleOffsets = new Map<string, { start: number; count: number }>();
  for (const [speaker, samples] of speakerSamples) {
    sampleOffsets.set(speaker, { start: sampleTexts.length, count: samples.length });
    sampleTexts.push(...samples);
  }

  const chunkTexts: string[] = [];
  const chunkOffsets: { start: number; count: number }[] = [];
  for (const cand of candidates) {
    chunkOffsets.push({ start: chunkTexts.length, count: cand.chunks.length });
    chunkTexts.push(...cand.chunks.map((c) => c.text));
  }

  console.log(`   Mapping: ${speakerSamples.size} speakers x ${candidates.length} candidates`);
  console.log(`   Embedding ${sampleTexts.length} samples + ${chunkTexts.length} chunks...`);

  const allEmbs = await embedTexts([...sampleTexts, ...chunkTexts]);
  const sampleEmbs = allEmbs.slice(0, sampleTexts.length);
  const candChunkEmbs = allEmbs.slice(sampleTexts.length);

  // Score each speaker against each candidate group
  const mapping = new Map<string, SpeakerRoute>();

  for (const [speaker] of speakerSamples) {
    const { start: sStart, count: sCount } = sampleOffsets.get(speaker)!;

    const scores = candidates.map((cand, candIdx) => {
      const { start: cStart, count: cCount } = chunkOffsets[candIdx];

      // For each sample, find best matching chunk in this candidate
      let totalBestSim = 0;
      for (let si = 0; si < sCount; si++) {
        const sampleEmb = sampleEmbs[sStart + si];
        let bestSim = -1;
        for (let ci = 0; ci < cCount; ci++) {
          const sim = cosineSim(sampleEmb, candChunkEmbs[cStart + ci]);
          if (sim > bestSim) bestSim = sim;
        }
        totalBestSim += bestSim;
      }

      return {
        candIdx,
        avgSim: totalBestSim / sCount,
        label: cand.label,
        mediaRefId: cand.mediaRefId,
      };
    });

    scores.sort((a, b) => b.avgSim - a.avgSim);
    const best = scores[0];
    const secondBest = scores[1];
    const margin = secondBest ? best.avgSim - secondBest.avgSim : best.avgSim;

    const cand = candidates[best.candIdx];
    mapping.set(speaker, {
      sequenceName: cand.label,
      mediaRefId: cand.mediaRefId,
      alignment: cand.alignment,
      chunks: cand.chunks,
      speakerId: cand.speakerId,
      confidence: best.avgSim,
    });

    const tag = best.avgSim >= MAPPING_CONFIDENCE_THRESHOLD ? "OK" : "LOW";
    const allScores = scores.map((s) => `${s.label}: ${s.avgSim.toFixed(3)}`).join(", ");
    console.log(
      `   [${tag}] "${speaker}" -> "${best.label}" (${best.avgSim.toFixed(3)}, margin: ${margin.toFixed(3)})  [${allScores}]`,
    );
  }

  // Voice-name fallback: for unmapped speakers, check if their name matches
  // a voice whose speakerId is already mapped to a candidate. This handles
  // "host" quotes when "narrator" already claimed the host's speakerId via
  // embedding similarity.
  if (voiceMap) {
    // Build reverse lookup: speakerId → route (from embedding results)
    const routeBySpeakerId = new Map<string, SpeakerRoute>();
    for (const route of mapping.values()) {
      if (route.speakerId) routeBySpeakerId.set(route.speakerId, route);
    }

    // Build name → speakerId lookup from voices
    const speakerIdByName = new Map<string, string>();
    for (const voice of voiceMap.voices) {
      if (voice.name) {
        const sid = voice.speakerId || voice.id;
        speakerIdByName.set(voice.name.toLowerCase(), sid);
      }
    }

    for (const [speaker] of speakerSamples) {
      if (mapping.has(speaker)) continue;
      const speakerId = speakerIdByName.get(speaker);
      if (speakerId && routeBySpeakerId.has(speakerId)) {
        const route = routeBySpeakerId.get(speakerId)!;
        mapping.set(speaker, route);
        console.log(`   [NAME] "${speaker}" -> "${route.sequenceName}" (voice name match)`);
      }
    }
    // Also map unmapped speakers that had no samples (e.g., short quotes only)
    for (const seg of segments) {
      if (!isQuote(seg) || !seg.speaker) continue;
      const key = seg.speaker.toLowerCase();
      if (mapping.has(key)) continue;
      const speakerId = speakerIdByName.get(key);
      if (speakerId && routeBySpeakerId.has(speakerId)) {
        const route = routeBySpeakerId.get(speakerId)!;
        mapping.set(key, route);
        console.log(`   [NAME] "${key}" -> "${route.sequenceName}" (voice name match, no samples)`);
      }
    }
  }

  return mapping;
}

// ─── Alignment filtering by retake-cleaned compositions ─────────────────────

interface TimeWindow { start: number; end: number }

/**
 * Get active (non-blocked) time windows for a mediaRef from compositions.
 *
 * If any composition references this mediaRef and has blocked taus for it,
 * returns the windows of non-blocked taus. This lets the matching pipeline
 * skip regions that a retake-cleaning pass has already marked as bad takes.
 *
 * Returns null if no composition references this mediaRef, or if none have
 * blocked taus (no filtering needed).
 */
export function getActiveWindows(
  mediaRefId: string,
  compositions: ResolvedComposition[],
): TimeWindow[] | null {
  // Find compositions that reference this mediaRefId
  const relevant = compositions.filter((c) => c.sourceRefs.has(mediaRefId));
  if (relevant.length === 0) return null;

  // Check if any have blocked taus for this mediaRef
  let hasBlocked = false;
  for (const rc of relevant) {
    for (const tau of rc.taus) {
      if (tau.audioSegment?.mediaRefId === mediaRefId && tau.isBlocked) {
        hasBlocked = true;
        break;
      }
    }
    if (hasBlocked) break;
  }
  if (!hasBlocked) return null;

  // Build windows from non-blocked taus' audioSegment offset+duration
  const windows: TimeWindow[] = [];
  for (const rc of relevant) {
    for (const tau of rc.taus) {
      const seg = tau.audioSegment;
      if (seg?.mediaRefId === mediaRefId && !tau.isBlocked) {
        windows.push({ start: seg.offset, end: seg.offset + seg.duration });
      }
    }
  }

  if (windows.length === 0) return null;

  // Sort and merge overlapping windows
  windows.sort((a, b) => a.start - b.start);
  const merged: TimeWindow[] = [windows[0]];
  for (let i = 1; i < windows.length; i++) {
    const prev = merged[merged.length - 1];
    if (windows[i].start <= prev.end) {
      prev.end = Math.max(prev.end, windows[i].end);
    } else {
      merged.push(windows[i]);
    }
  }

  return merged;
}

/**
 * Filter alignment words to only those whose midpoint falls within a time window.
 */
export function filterAlignmentByWindows(
  alignment: AlignmentWord[],
  windows: TimeWindow[],
): AlignmentWord[] {
  return alignment.filter((w) => {
    const mid = (w.startTime + w.endTime) / 2;
    return windows.some((win) => mid >= win.start && mid <= win.end);
  });
}

// ─── Overlap reconciliation (Step B) ─────────────────────────────────────────

/**
 * Step B: post-match cleanup pass that resolves overlapping match ranges.
 *
 * Compositions are 1D timelines: when two matched taus reference overlapping
 * audio ranges, the overlap REPLAYS in the comp output (each tau plays its own
 * slice of the combined audio mix in sequence). That's true regardless of
 * whether the two segments are same-speaker (script split mid-thought, draft
 * echo) or cross-talk (different speakers talking simultaneously) — both
 * produce double-played audio. So both need reconciliation, with different
 * rules:
 *
 *   - Cross-talk nested:    drop the inner. The shorter speaker's audio is
 *                           already in the outer's audio mix; their voice is
 *                           still heard, just not given a separate tau.
 *   - Cross-talk partial:   trim the later segment's start to the earlier's
 *                           end. Earlier (sorted) is the dominant turn-holder;
 *                           later's overlap region was already mixed in.
 *   - Same-speaker partial: trim the later segment's start. Boundary slop on
 *                           a continuous turn split mid-phrase in the draft.
 *   - Same-speaker nested:  FLAG only (don't auto-resolve). Likely an echo —
 *                           draft asks for the same words twice but tape only
 *                           has them once. Surface for human decision.
 *
 * Pure function over a list of intervals; caller applies actions to its own
 * data structures.
 */
/**
 * One draft segment's fate through the build, machine-readable. Emitted via
 * `BuildCompositionStats.report` so the roundtrip audit can attribute every
 * text diff to a stage: match path chosen, span found, and what the overlap
 * reconciler did to it (a `trimmed` entry's lost range is `[startTime,
 * trimmedTo)`; a `dropped` entry's audio still plays inside the containing
 * cross-talk tau).
 */
export interface BuildReportEntry {
  speaker: string;
  text: string;
  path?: import("./match-quote.js").MatchPath;
  confidence?: number;
  startTime?: number;
  endTime?: number;
  llmSegments?: { startTime: number; endTime: number }[];
  disposition: "kept" | "miss" | "script" | "dropped-nested" | "trimmed" | "flagged-nested";
  trimmedTo?: number;
  /** Roundtrip verify: source words inside the placed span that the draft
   * omits — they WILL play (draft micro-drift or edge overshoot). */
  extraInSpan?: string[];
  /** Roundtrip verify: draft words not found inside the placed span. */
  missingFromSpan?: string[];
}

export interface OverlapInterval {
  id: string;
  startTime: number;
  endTime: number;
  speaker: string;
  /** Position in composition (segment) order. When set on both intervals of a
   * pair, overlaps more than REPLAY_DISTANCE apart are treated as intentional
   * replays (a draft callback re-using earlier audio) and left alone. */
  order?: number;
}

/** Comp-order distance beyond which a source-time overlap is a REPLAY, not a
 * double-play. Interjections/echoes are always local; a draft that re-quotes
 * earlier audio hundreds of segments later means it (observed: the finale re-reads
 * the opening claim — the old global reconcile trimmed the callback). */
export const REPLAY_DISTANCE = 10;

export type OverlapAction =
  | { kind: "drop"; id: string; reason: "cross-talk-nested" }
  | { kind: "trim"; id: string; newStart: number; reason: "cross-talk-partial" | "same-speaker-partial" }
  | { kind: "flag"; idA: string; idB: string; reason: "same-speaker-nested" };

export interface OverlapReconcileResult {
  actions: OverlapAction[];
  stats: { droppedNested: number; trimmedPartial: number; flaggedSameSpeaker: number };
}

export function reconcileOverlaps(intervals: OverlapInterval[]): OverlapReconcileResult {
  // Sort by startTime ascending; tiebreak by endTime descending so when starts
  // are equal the longer segment comes first (and is treated as the container).
  // Tag with a working `dropped` flag so chained reasoning stays correct.
  const items = intervals
    .map((it) => ({ ...it, dropped: false }))
    .sort((a, b) => a.startTime - b.startTime || b.endTime - a.endTime);

  const actions: OverlapAction[] = [];
  const stats = { droppedNested: 0, trimmedPartial: 0, flaggedSameSpeaker: 0 };

  for (let i = 0; i < items.length; i++) {
    const a = items[i];
    if (a.dropped) continue;

    for (let j = i + 1; j < items.length; j++) {
      const b = items[j];
      if (b.dropped) continue;
      if (b.startTime >= a.endTime) break; // sorted: no further overlap with a

      if (
        a.order !== undefined &&
        b.order !== undefined &&
        Math.abs(a.order - b.order) > REPLAY_DISTANCE
      ) {
        continue; // intentional replay — comp-distant taus may share source audio
      }

      const sameSpeaker = a.speaker === b.speaker;
      const aContainsB = a.endTime >= b.endTime; // sorted ⇒ a.start <= b.start

      if (aContainsB) {
        if (sameSpeaker) {
          actions.push({ kind: "flag", idA: a.id, idB: b.id, reason: "same-speaker-nested" });
          stats.flaggedSameSpeaker++;
        } else {
          actions.push({ kind: "drop", id: b.id, reason: "cross-talk-nested" });
          b.dropped = true;
          stats.droppedNested++;
        }
      } else {
        // Partial overlap: b starts before a ends, b ends after a ends.
        const reason = sameSpeaker ? "same-speaker-partial" : "cross-talk-partial";
        actions.push({ kind: "trim", id: b.id, newStart: a.endTime, reason });
        b.startTime = a.endTime;
        stats.trimmedPartial++;
      }
    }
  }

  return { actions, stats };
}

// ─── Cascade-debug summary ──────────────────────────────────────────────────

/**
 * Print a counterfactual analysis of the cascade across all matched segments.
 *
 * For each Step:
 *   - Won:    first-wins under current cascade order
 *   - Could:  Strategy returned a match passing acceptIf (regardless of who won)
 *   - Unique: won AND no other Step would have accepted (load-bearing)
 *   - NoScope: Step skipped because its Scope was unavailable / empty
 *
 * Plus a "deletion impact" section: for each Step's wins, where they would fall
 * if that Step were removed from the cascade (next acceptor in cascade order,
 * or MISS if none).
 */
function printCascadeDebugSummary(
  traces: { trace: LocateOneTrace; speaker: string; preview: string; alignment: AlignmentWord[] }[],
  cascade: readonly Step[],
): void {
  const n = cascade.length;
  const labels = cascade.map((s) => s.path);
  const won = new Array<number>(n).fill(0);
  const could = new Array<number>(n).fill(0);
  const unique = new Array<number>(n).fill(0);
  const noScope = new Array<number>(n).fill(0);
  const fallTo: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  // Of the fallTo[i][j] cases, how many pick the SAME (startTime, endTime)
  // as the winner did. "Same" = both endpoints within TOL seconds.
  const fallToSame: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  const fallToMiss = new Array<number>(n).fill(0);
  // Pairwise agreement among any two would-accept steps (regardless of who won).
  const pairBoth: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  const pairSame: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  const TOL = 0.1;
  // Disagreement detail: per pair (i,j), list of {preview, speaker, ri, rj, alignment}.
  type DisagreementCase = { preview: string; speaker: string; ri: MatchResult; rj: MatchResult; alignment: AlignmentWord[] };
  const pairDisagreements: DisagreementCase[][][] = Array.from({ length: n }, () =>
    Array.from({ length: n }, () => [] as DisagreementCase[]),
  );

  const topResult = (trace: LocateOneTrace, idx: number): MatchResult | null => {
    const r = trace.steps[idx].result;
    if (r.kind !== "matched" || r.results.length === 0) return null;
    return r.results[0];
  };
  const sameTime = (a: MatchResult, b: MatchResult): boolean =>
    Math.abs(a.startTime - b.startTime) < TOL && Math.abs(a.endTime - b.endTime) < TOL;

  for (const { trace, speaker, preview, alignment } of traces) {
    const w = trace.winnerIdx;
    let acceptors = 0;
    for (let i = 0; i < n; i++) {
      const st = trace.steps[i];
      if (!st.scopeAvailable) noScope[i]++;
      if (st.wouldAccept) {
        could[i]++;
        acceptors++;
      }
    }

    // Pairwise agreement across all wouldAccept pairs.
    for (let i = 0; i < n; i++) {
      if (!trace.steps[i].wouldAccept) continue;
      const ri = topResult(trace, i);
      if (!ri) continue;
      for (let j = i + 1; j < n; j++) {
        if (!trace.steps[j].wouldAccept) continue;
        const rj = topResult(trace, j);
        if (!rj) continue;
        pairBoth[i][j]++;
        if (sameTime(ri, rj)) pairSame[i][j]++;
        else pairDisagreements[i][j].push({ preview, speaker, ri, rj, alignment });
      }
    }

    if (w === null) continue;
    won[w]++;
    if (acceptors === 1) unique[w]++;

    // Deletion impact: what would win if step `w` were removed, AND does it
    // pick the same time?
    let next: number | null = null;
    for (let i = 0; i < n; i++) {
      if (i === w) continue;
      if (trace.steps[i].wouldAccept) {
        next = i;
        break;
      }
    }
    if (next === null) {
      fallToMiss[w]++;
    } else {
      fallTo[w][next]++;
      const winnerR = topResult(trace, w);
      const nextR = topResult(trace, next);
      if (winnerR && nextR && sameTime(winnerR, nextR)) {
        fallToSame[w][next]++;
      }
    }
  }

  const labelW = Math.max(...labels.map((l) => l.length), 4);
  const colW = 6;
  console.log(`\n   ── Cascade debug (${traces.length} segments) ──\n`);
  console.log(`   Per step:`);
  console.log(
    `     ${"Step".padEnd(labelW)}  ${"Won".padStart(colW)}  ${"Could".padStart(colW)}  ${"Unique".padStart(colW)}  ${"NoScope".padStart(colW)}`,
  );
  for (let i = 0; i < n; i++) {
    console.log(
      `     ${labels[i].padEnd(labelW)}  ${String(won[i]).padStart(colW)}  ${String(could[i]).padStart(colW)}  ${String(unique[i]).padStart(colW)}  ${String(noScope[i]).padStart(colW)}`,
    );
  }
  console.log(``);
  console.log(`   Read it as:`);
  console.log(`     Won     — first-wins under current cascade order`);
  console.log(`     Could   — Strategy returned a match passing acceptIf (regardless of who won)`);
  console.log(`     Unique  — won AND no other Step would have accepted (load-bearing)`);
  console.log(`     NoScope — Step skipped because Scope was unavailable / empty`);
  console.log(``);
  console.log(`   Deletion impact (where each Step's wins would fall, and whether the fallback picks the SAME time):`);
  for (let i = 0; i < n; i++) {
    if (won[i] === 0) continue;
    const parts: string[] = [];
    for (let j = 0; j < n; j++) {
      if (fallTo[i][j] > 0) {
        const same = fallToSame[i][j];
        const diff = fallTo[i][j] - same;
        parts.push(`${labels[j]}: ${fallTo[i][j]} (${same} same, ${diff} diff)`);
      }
    }
    if (fallToMiss[i] > 0) parts.push(`MISS: ${fallToMiss[i]}`);
    console.log(`     ${labels[i].padEnd(labelW)} (${won[i]} wins) → ${parts.join(", ") || "(none)"}`);
  }
  console.log(``);
  console.log(`   Pairwise agreement (when both steps wouldAccept, do they pick the same time?):`);
  console.log(`     Tolerance: ±${TOL.toFixed(2)}s on both endpoints`);
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (pairBoth[i][j] === 0) continue;
      const same = pairSame[i][j];
      const diff = pairBoth[i][j] - same;
      const pct = ((same / pairBoth[i][j]) * 100).toFixed(0);
      console.log(`     ${labels[i].padEnd(labelW)} vs ${labels[j].padEnd(labelW)}  ${String(pairBoth[i][j]).padStart(4)} both → ${same} same, ${diff} diff (${pct}% agree)`);
    }
  }

  // Per-segment disagreement detail. Helps tell boundary slop (small dt)
  // apart from wrong-occurrence (large dt — different audio entirely).
  let anyDisagreements = false;
  for (let i = 0; i < n && !anyDisagreements; i++) {
    for (let j = i + 1; j < n && !anyDisagreements; j++) {
      if (pairDisagreements[i][j].length > 0) anyDisagreements = true;
    }
  }
  if (anyDisagreements) {
    console.log(``);
    console.log(`   Disagreement detail (Δstart, Δend in seconds — large = wrong audio occurrence; small = boundary slop):`);
    const wordsInRange = (alignment: AlignmentWord[], start: number, end: number, padWords = 2): string => {
      // Words strictly inside [start, end], with up to padWords on each side bracketed.
      const inside: string[] = [];
      const before: string[] = [];
      const after: string[] = [];
      for (const w of alignment) {
        if (w.endTime < start) before.push(w.word);
        else if (w.startTime > end) after.push(w.word);
        else inside.push(w.word);
      }
      const lead = before.slice(-padWords).join(" ");
      const tail = after.slice(0, padWords).join(" ");
      const mid = inside.join(" ");
      const parts: string[] = [];
      if (lead) parts.push(`«${lead}»`);
      parts.push(mid || "(empty)");
      if (tail) parts.push(`«${tail}»`);
      return parts.join(" ");
    };
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const cases = pairDisagreements[i][j];
        if (cases.length === 0) continue;
        console.log(`     ${labels[i]} vs ${labels[j]} (${cases.length} cases):`);
        for (const c of cases) {
          const dStart = c.rj.startTime - c.ri.startTime;
          const dEnd = c.rj.endTime - c.ri.endTime;
          const fmtDelta = (d: number) => (d >= 0 ? `+${d.toFixed(2)}` : d.toFixed(2));
          const wi = wordsInRange(c.alignment, c.ri.startTime, c.ri.endTime);
          const wj = wordsInRange(c.alignment, c.rj.startTime, c.rj.endTime);
          const truncWi = wi.length > 200 ? wi.slice(0, 200) + "…" : wi;
          const truncWj = wj.length > 200 ? wj.slice(0, 200) + "…" : wj;
          console.log(
            `       [${c.speaker}] DRAFT: "${c.preview}"`
            + `\n         ${labels[i].padEnd(labelW)} ${formatTime(c.ri.startTime)}-${formatTime(c.ri.endTime)}: ${truncWi}`
            + `\n         ${labels[j].padEnd(labelW)} ${formatTime(c.rj.startTime)}-${formatTime(c.rj.endTime)}: ${truncWj}`
            + `\n         Δstart=${fmtDelta(dStart)}s Δend=${fmtDelta(dEnd)}s`,
          );
        }
      }
    }
  }
}

// ─── Orchestrator ───────────────────────────────────────────────────────────

const HIGH_THRESHOLD = 0.55;
const LOW_THRESHOLD = 0.4;

/**
 * Locate draft segments in the recording — speaker mapping, embedding, matching, refinement.
 *
 * This is the "find where each draft paragraph lives in the recording" layer.
 * Pure matching: no Descript document mutation, no tau construction.
 */
/**
 * Split hyphen-glued alignment tokens ("best-known" → "best", "known") so the
 * matching corpus tokenizes like the draft side (see splitHyphens in
 * match-quote.ts). Timings interpolate by character share — the parts stay
 * inside the original word's span, so time-based tau building is unaffected.
 * Cached per input array (lookupSpeakerAlignment is called per segment).
 */
const hyphenSplitCache = new WeakMap<readonly AlignmentWord[], AlignmentWord[]>();
export function splitHyphenatedWords(words: readonly AlignmentWord[]): AlignmentWord[] {
  const cached = hyphenSplitCache.get(words);
  if (cached) return cached;
  const out: AlignmentWord[] = [];
  for (const w of words) {
    const parts = (w.word || "").split(/[-–—]+/).filter((p) => p.length > 0);
    if (parts.length <= 1) {
      out.push(w);
      continue;
    }
    const total = parts.reduce((n, p) => n + p.length, 0);
    const dur = w.endTime - w.startTime;
    let t = w.startTime;
    let consumed = 0;
    for (const p of parts) {
      consumed += p.length;
      const end = w.startTime + dur * (consumed / total);
      out.push({ ...w, word: p, startTime: asAudioTime(t), endTime: asAudioTime(end) });
      t = end;
    }
  }
  hyphenSplitCache.set(words, out);
  return out;
}


/**
 * Every word of every track, remapped into sequence time and grouped by
 * speaker — INCLUDING the dominated words the combined sequence dropped.
 * Never a matching corpus (see the note at alignmentBySpeakerRaw); only used
 * by the gap bridge to confirm a fragment really is in the gap it fills.
 */
function buildRawSeqTimeWordsBySpeaker(tracks: ResolvedTrack[]): Map<SpeakerId, AlignmentWord[]> {
  const map = new Map<SpeakerId, AlignmentWord[]>();
  for (const track of tracks) {
    const taus = track.scene.timeline?.superTau?.taus ?? [];
    for (const w of remapToSequenceTime(track.alignment, taus)) {
      const sid = w.speaker?.speakerId;
      if (!sid) continue;
      let arr = map.get(sid as SpeakerId);
      if (!arr) { arr = []; map.set(sid as SpeakerId, arr); }
      arr.push(w);
    }
  }
  for (const [sid, arr] of map) map.set(sid, splitHyphenatedWords(arr.sort((a, b) => a.startTime - b.startTime)));
  return map;
}

export async function locateSegments(
  segments: ScriptSegment[],
  sequences: ResolvedSequence[],
  tracks: ResolvedTrack[],
  compositions?: ResolvedComposition[],
  voiceMap?: ResolvedVoiceMap,
  speakerOverrides?: Map<string, string>,
  opts?: { skipNarration?: boolean; cascadeDebug?: boolean; oneSpeaker?: boolean },
): Promise<LocateResult> {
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
    if (isQuote(seg)) draftSpeakers.add(seg.speaker!.toLowerCase());
    if (isNarration(seg)) draftSpeakers.add("narrator");
  }

  // Check all speakers are mapped
  for (const speaker of draftSpeakers) {
    if (!speakerMapping.has(speaker)) {
      console.log(`   WARN: No mapping for "${speaker}" — segments will be skipped`);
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

  // ── Stage 1b (cont.): Precompute speaker-filtered alignments ──
  // Build Map<SpeakerId, AlignmentWord[]> once. Per-segment matching does an
  // O(1) lookup via `lookupSpeakerAlignment` instead of re-filtering by
  // speakerId every iteration.
  //
  // The corpus MUST be the word list of the layer the taus slice (the route's
  // alignment: combined-and-deduped when a combined sequence exists, per-track
  // on the per-track-ref path). A prior version substituted the raw per-track
  // alignments in the combined case so that draft lines made of DOMINATED
  // words (deleted by the sequence's energy dedup during cross-talk) would
  // still match — but a span matched over dominated instants annexes time the
  // sequence assigned to the OTHER speaker's kept words, and reconcileOverlaps
  // then trims those kept words (e.g. a two-word tail). Dominated-word draft
  // lines are draft drift; they must fail loudly, not place. See
  // docs/coordinate-system.md "Cross-speaker dedup and replay".
  const alignmentBySpeakerRaw = buildAlignmentBySpeaker(speakerMapping.values(), { oneSpeaker: opts?.oneSpeaker });
  // Combined-timeline occupancy for gap classification (see MatchContext.gapOccupied):
  // union of every route's full alignment — all speakers, pre-speaker-filter. Lets the
  // matcher place lines that span an EMPTY gap (crosstalk-gate mute) while still
  // rejecting spans across the other speaker's words (the cross-speaker stitching hazard).
  const gapOccupied = makeGapOccupancy(
    [...speakerMapping.values()].flatMap((r) => r.alignment),
  );
  // Hyphen-split the matching corpus HERE, not just in lookupSpeakerAlignment:
  // the speakerFiltered scope hands strategies this map directly, so an
  // unsplit map would silently reglue the corpus for Tier 2a/2c.
  const alignmentBySpeaker = new Map(
    [...alignmentBySpeakerRaw].map(([k, v]) => [k, splitHyphenatedWords(v)]),
  );
  const lookupSpeakerAlignment = (route: SpeakerRoute): SpeakerAlignment =>
    asSpeakerAlignment(
      splitHyphenatedWords(
        route.speakerId ? (alignmentBySpeaker.get(route.speakerId) ?? route.alignment) : route.alignment,
      ),
    );

  // All segments that need matching (quotes + narrations)
  const matchSegments = segments.filter((s) => s.type === "speech");

  // Track which matchSegment indices have a heading boundary before them.
  // When we cross a heading, reset minTimes so sections aren't constrained
  // by the previous section's timeline position.
  const headingBeforeIdx = new Set<number>();
  {
    let mi = 0;
    for (const seg of segments) {
      if (seg.type === "heading") {
        headingBeforeIdx.add(mi); // next matchSegment is after a heading
      } else if (seg.type === "speech") {
        mi++;
      }
    }
  }

  // ── Stage 2: Match each segment against its mapped sequence ──
  console.log(`\n   Stage 2: Matching`);

  const segmentMatches = new Map<ScriptSegment, SegmentMatch>();
  // Per-segment build report: match path/span + reconcile disposition, for
  // machine consumption by the roundtrip audit (natural-edit workstream 1).
  const reportBySeg = new Map<ScriptSegment, BuildReportEntry>();
  let matched = 0,
    lowConfidence = 0,
    missed = 0;
  let narrationMatched = 0,
    narrationMissed = 0;
  const matchPaths = newMatchPathCounters();
  // Counterfactual traces — only populated when opts.cascadeDebug is set.
  // alignment: the per-speaker (or combined) alignment used for this segment;
  // lets the disagreement printer show actual transcript words in each picked range.
  const cascadeTraces: {
    trace: LocateOneTrace;
    speaker: string;
    preview: string;
    alignment: AlignmentWord[];
  }[] = [];

  // ── Stage 2a: Parallel pre-warm for LLM calls ──
  // Fire all matchQuoteV2 calls concurrently so the LLM cache gets populated.
  // The main loop then hits cache for every quote. Concurrency-limited to
  // avoid overwhelming the API.
  {
    const CONCURRENCY = 5;
    const tasks: { seg: ScriptSegment; speaker: string }[] = [];
    for (const seg of matchSegments) {
      if (isNarration(seg) && opts?.skipNarration) continue;
      if (seg.anchor !== undefined) continue; // anchored lines place on Step 0; LLM only if that fails
      const speaker = isQuote(seg) ? seg.speaker!.toLowerCase() : "narrator";
      const info = speakerMapping.get(speaker);
      if (!info) continue;
      tasks.push({ seg, speaker });
    }

    let completed = 0;
    const runTask = async (task: { seg: ScriptSegment; speaker: string }) => {
      const info = speakerMapping.get(task.speaker)!;
      const speakerAlignment = lookupSpeakerAlignment(info);
      const speakerCompositionText = info.speakerId ? undefined : info.compositionText;
      // Pre-warm primes the LLM cache; we don't need timestamps here. Strip
      // the leading "... " continuation marker and split hyphens exactly like
      // the main loop does so the cache key matches.
      const matchText = splitHyphens(task.seg.text.replace(/^\s*(?:\.{3,}|…)\s+/, ""));
      const transcript = speakerCompositionText ?? speakerAlignment.map((w) => w.word).join(" ");
      // Same gap breaks as llmExtract so the prompt (and thus the cache key) matches.
      const gapBreaks = speakerCompositionText ? undefined : computeGapBreaks(speakerAlignment);
      await matchQuoteV2(matchText, transcript, gapBreaks);
      completed++;
      const preview = task.seg.text.substring(0, 40) + (task.seg.text.length > 40 ? "..." : "");
      console.log(`   [pre-warm ${completed}/${tasks.length}] ${task.speaker}: "${preview}"`);
    };

    // Run with concurrency limit
    const running: Promise<void>[] = [];
    for (const task of tasks) {
      const p = runTask(task);
      running.push(p);
      if (running.length >= CONCURRENCY) {
        await Promise.race(running);
        // Remove resolved promises
        for (let i = running.length - 1; i >= 0; i--) {
          const status = await Promise.race([running[i].then(() => "done"), Promise.resolve("pending")]);
          if (status === "done") void running.splice(i, 1); // drops a settled promise
        }
      }
    }
    await Promise.all(running);
  }

  // ── Stage 2b: Per-quote matching ──
  const minTimes = new Map<string, number>(); // speaker -> minTime

  for (let si = 0; si < matchSegments.length; si++) {
    // Reset sequential constraint at section boundaries
    if (headingBeforeIdx.has(si)) {
      const savedNarratorTime = minTimes.get("narrator");
      minTimes.clear();
      if (savedNarratorTime !== undefined) {
        minTimes.set("narrator", savedNarratorTime);
      }
    }

    const seg = matchSegments[si];
    const speaker = isQuote(seg) ? seg.speaker!.toLowerCase() : "narrator";
    const info = speakerMapping.get(speaker);

    if (!info) {
      missed++;
      matchPaths["no-mapping"]++;
      const preview = seg.text.substring(0, 60) + (seg.text.length > 60 ? "..." : "");
      console.log(`   [SKIP] ---         ${speaker}: "${preview}" (no mapping)`);
      continue;
    }

    // When --skip-narration is set, narration becomes script clips without matching.
    // Used when narration hasn't been recorded yet — matching would hit interview
    // takes from the same speaker.
    if (opts?.skipNarration && isNarration(seg)) {
      segmentMatches.set(seg, {
        match: null,
        mediaRefId: info.mediaRefId,
        alignment: info.alignment,
        scriptClip: true,
      });
      matchPaths["skip-narration"]++;
      const preview = seg.text.substring(0, 60) + (seg.text.length > 60 ? "..." : "");
      console.log(`   [SCRIPT] ---       narrator: "${preview}" (narration → script clip)`);
      continue;
    }

    // ── Cascade: Tier 0 (next-line) → Tier 2a (unique-substring) → Tier 2c+d (LLM) ──
    // See descript/lib/build/match-cascade.ts.
    const speakerAlignment = lookupSpeakerAlignment(info);
    const speakerCompositionText = info.speakerId ? undefined : info.compositionText;
    // Audio-time hint for ambiguous (multi-occurrence) passages — most recent
    // same-speaker end time. Falls back to most-recent any-speaker time so
    // the first quote for a speaker still benefits from neighborhood context.
    const speakerHint = minTimes.get(speaker);
    const anyHint = Math.max(...Array.from(minTimes.values()), -Infinity);
    const preferredTimeRaw = speakerHint ?? (Number.isFinite(anyHint) ? anyHint : undefined);
    const preferredTime = preferredTimeRaw === undefined ? undefined : asAudioTime(preferredTimeRaw);

    // Strip leading "... " continuation marker from ellipsis-split pieces —
    // visual round-trip only, not part of the match text. Hyphens become word
    // boundaries to mirror the alignment corpus (splitHyphenatedWords).
    const matchText = splitHyphens(seg.text.replace(/^\s*(?:\.{3,}|…)\s+/, ""));

    const query: MatchQuery = {
      text: matchText,
      speakerId: info.speakerId,
      preferredTime,
      anchor: seg.anchor === undefined ? undefined : asAudioTime(seg.anchor),
    };
    const ctx: MatchContext = {
      alignment: speakerAlignment,
      alignmentBySpeaker,
      priorEnd: preferredTime,
      compositionText: speakerCompositionText,
      gapOccupied,
    };

    const label = isQuote(seg) ? seg.speaker : "narrator";
    const preview = seg.text.substring(0, 60) + (seg.text.length > 60 ? "..." : "");

    let located;
    if (opts?.cascadeDebug) {
      const traced = await locateOneWithTrace(query, ctx, TODAY_CASCADE);
      cascadeTraces.push({ trace: traced, speaker, preview, alignment: speakerAlignment as AlignmentWord[] });
      located = traced.result;
    } else {
      located = await locateOne(query, ctx, TODAY_CASCADE);
    }

    if (located.kind === "matched") {
      // Narration recorded with retakes: a line said twice back-to-back means the second one —
      // unless the line's {@t} anchor picked the take (Step 0), which it then keeps.
      const matchResult = isQuote(seg)
        ? located.match
        : preferImmediateRetake(located.match, speakerAlignment as AlignmentWord[], undefined, {
            hop: located.path !== "time-anchor",
          });
      if (matchResult !== located.match) {
        console.log(`   [RETAKE] narrator: later take at ${formatTime(matchResult.startTime)} (was ${formatTime(located.match.startTime)})`);
      }
      if (matchResult.confidence >= LOW_THRESHOLD) {
        segmentMatches.set(seg, { match: matchResult, mediaRefId: info.mediaRefId, alignment: info.alignment });
        minTimes.set(speaker, matchResult.endTime);
        reportBySeg.set(seg, {
          speaker: label || "narrator",
          text: seg.text,
          path: located.path,
          confidence: matchResult.confidence,
          startTime: matchResult.startTime,
          endTime: matchResult.endTime,
          llmSegments: matchResult.llmSegments?.map((s) => ({ startTime: s.startTime, endTime: s.endTime })),
          disposition: "kept",
        });

        if (matchResult.confidence < HIGH_THRESHOLD) lowConfidence++;
        if (isQuote(seg)) matched++;
        else narrationMatched++;
        matchPaths[located.path]++;

        const level = matchResult.confidence >= HIGH_THRESHOLD ? "HIGH" : "LOW ";
        // Tier tag rides at the end so `grep "[HIGH]"` keeps working, but a
        // build can be audited for LLM spend without a --cascade-debug re-run.
        console.log(
          `   [${level}] ${formatTime(matchResult.startTime)}-${formatTime(matchResult.endTime)} ${label}: "${preview}"  (${matchResult.confidence.toFixed(3)} · ${located.path})`,
        );
      } else {
        // Confidence below LOW_THRESHOLD — treat as a miss.
        if (isQuote(seg)) missed++;
        else narrationMissed++;
        reportBySeg.set(seg, { speaker: label || "narrator", text: seg.text, disposition: "miss" });
        console.log(`   [MISS] ---         ${label}: "${preview}"`);
      }
      continue;
    }

    // Cascade fell through. The strategy-reported reason distinguishes
    // [SCRIPT] (judged-not-in-audio) from [MISS] (no placeable passage).
    if (located.reason === "embedding-none" || located.reason === "llm-none") {
      segmentMatches.set(seg, {
        match: null,
        mediaRefId: info.mediaRefId,
        alignment: info.alignment,
        scriptClip: true,
      });
      const reasonLabel = located.reason === "embedding-none" ? "embedding pre-filter" : "matchQuoteV2 → NONE";
      reportBySeg.set(seg, { speaker: label || "narrator", text: seg.text, disposition: "script" });
      console.log(`   [SCRIPT] ---       ${label}: "${preview}" (${reasonLabel})`);
    } else {
      // "miss" reason or no reason at all → MISS.
      if (isQuote(seg)) missed++;
      else narrationMissed++;
      reportBySeg.set(seg, { speaker: label || "narrator", text: seg.text, disposition: "miss" });
      console.log(`   [MISS] ---         ${label}: "${preview}"`);
    }
  }

  // ── Stage 2b½: Anchor-bounded rescue ──
  // Fragments the cascade can't place — e.g. a 1-word "yeah" opening a
  // section: the heading resets priorEnd so Tier 0 never runs, unique-
  // substring is hopeless on a backchannel, and the LLM prefilter rejects a
  // 1-word query. Such a fragment survives in the draft because it leads
  // into its NEXT line, so search the speaker corpus in the run-up to the
  // next matched anchor (bounded below by the previous anchor), preferring
  // the occurrence closest to the next anchor. This is the "anchor-bounded"
  // cell from docs/match-pipeline-design-axes.md, built as a post-pass so it
  // only ever touches segments that got NOTHING from the cascade.
  {
    const RESCUE_BACK_S = 15;
    const RESCUE_FWD_S = 10;
    for (let si = 0; si < matchSegments.length; si++) {
      const seg = matchSegments[si];
      const rep = reportBySeg.get(seg);
      if (!rep || (rep.disposition !== "miss" && rep.disposition !== "script")) continue;
      if (segmentMatches.get(seg)?.match) continue;
      if (opts?.skipNarration && isNarration(seg)) continue;
      const speaker = isQuote(seg) ? seg.speaker!.toLowerCase() : "narrator";
      const info = speakerMapping.get(speaker);
      if (!info) continue;
      // Nearest matched neighbors in draft order — any speaker; anchors bound time.
      let prevEnd: number | undefined, nextStart: number | undefined;
      for (let j = si - 1; j >= 0; j--) {
        const m = segmentMatches.get(matchSegments[j])?.match;
        if (m) { prevEnd = m.endTime; break; }
      }
      for (let j = si + 1; j < matchSegments.length; j++) {
        const m = segmentMatches.get(matchSegments[j])?.match;
        if (m) { nextStart = m.startTime; break; }
      }
      if (prevEnd === undefined && nextStart === undefined) continue;
      const corpus = lookupSpeakerAlignment(info);
      const matchText = splitHyphens(seg.text.replace(/^\s*(?:\.{3,}|…)\s+/, ""));
      const tryWindow = (lo: number, hi: number, preferred: number) => {
        if (lo >= hi) return null;
        const slice = corpus.filter((w) => w.startTime >= lo && w.startTime < hi);
        if (slice.length === 0) return null;
        const r = passageToTimestamps(matchText, asSpeakerAlignment(slice), asAudioTime(preferred));
        return r && r.confidence >= NEXT_LINE_FUZZY_THRESHOLD ? r : null;
      };
      // Backward from the next anchor first (the fragment leads into its next
      // line). Else forward from the previous anchor: a trailing backchannel
      // ("Mm-hmm." after the last line before a cut) has no
      // next anchor within reach, but sits right after the line it answers.
      let r = nextStart === undefined ? null : tryWindow(Math.max(prevEnd ?? 0, nextStart - RESCUE_BACK_S), nextStart, nextStart);
      let how = "anchor-bounded";
      if (!r && prevEnd !== undefined) {
        r = tryWindow(prevEnd, Math.min(nextStart ?? Infinity, prevEnd + RESCUE_FWD_S), prevEnd);
        how = "anchor-bounded, after previous line";
      }
      if (!r) continue;
      segmentMatches.set(seg, { match: r, mediaRefId: info.mediaRefId, alignment: info.alignment });
      if (rep.disposition === "miss") {
        if (isQuote(seg)) missed--;
        else narrationMissed--;
      }
      if (isQuote(seg)) matched++;
      else narrationMatched++;
      if (r.confidence < HIGH_THRESHOLD) lowConfidence++;
      matchPaths["anchor-rescue"]++;
      reportBySeg.set(seg, {
        speaker: rep.speaker,
        text: seg.text,
        path: "anchor-rescue",
        confidence: r.confidence,
        startTime: r.startTime,
        endTime: r.endTime,
        disposition: "kept",
      });
      console.log(
        `   [RESCUE] ${formatTime(r.startTime)}-${formatTime(r.endTime)} ${rep.speaker}: ` +
        `"${seg.text.substring(0, 60)}" (${how}, ${r.confidence.toFixed(3)})`,
      );
    }
  }

  // ── Stage 2b¾: Gap bridge for dominated cross-talk fragments ──
  // A line still unplaced here is often made of DOMINATED words: the
  // cross-speaker dedup dropped them from the combined sequence, so no corpus
  // step can match them (and must not — see alignmentBySpeakerRaw). Their audio
  // still plays wherever the source instant is kept, so when the fragment is
  // confirmed in the raw per-track words and sits in a short gap between its
  // placed draft neighbours, place it as exactly that gap (gap-bridge.ts).
  if (sequences.length > 0) {
    const rawBySpeaker = buildRawSeqTimeWordsBySpeaker(tracks);
    for (let si = 1; si < matchSegments.length - 1; si++) {
      const seg = matchSegments[si];
      const rep = reportBySeg.get(seg);
      if (!rep || (rep.disposition !== "miss" && rep.disposition !== "script")) continue;
      if (segmentMatches.get(seg)?.match) continue;
      if (!isQuote(seg)) continue;
      const info = speakerMapping.get(seg.speaker!.toLowerCase());
      if (!info?.speakerId) continue;
      const prev = segmentMatches.get(matchSegments[si - 1])?.match;
      const next = segmentMatches.get(matchSegments[si + 1])?.match;
      if (!prev || !next) continue;
      const raw = rawBySpeaker.get(info.speakerId);
      if (!raw) continue;
      const matchText = splitHyphens(seg.text.replace(/^\s*(?:\.{3,}|…)\s+/, ""));
      const b = bridgeDominatedFragment(matchText, raw, prev, next);
      if (!b) continue;
      const frag = `${formatTime(b.fragment.startTime)}-${formatTime(b.fragment.endTime)}`;
      if (b.kind === "covered") {
        console.log(`   [COVERED] ${frag} ${rep.speaker}: "${seg.text.substring(0, 60)}" (dominated; plays inside its neighbours)`);
        continue;
      }
      const r = b.match;
      segmentMatches.set(seg, { match: r, mediaRefId: info.mediaRefId, alignment: info.alignment });
      if (rep.disposition === "miss") missed--;
      matched++;
      matchPaths["gap-bridge"]++;
      reportBySeg.set(seg, {
        speaker: rep.speaker,
        text: seg.text,
        path: "gap-bridge",
        confidence: r.confidence,
        startTime: r.startTime,
        endTime: r.endTime,
        disposition: "kept",
      });
      console.log(
        `   [BRIDGE] ${formatTime(r.startTime)}-${formatTime(r.endTime)} ${rep.speaker}: ` +
        `"${seg.text.substring(0, 60)}" (dominated fragment ${frag}, gap kept)`,
      );
    }
  }

  // ── Stage 2c: Reconcile overlapping matches (Step B) ──
  // Composition is a 1D timeline; overlapping taus replay audio. Resolve via
  // reconcileOverlaps, then apply actions to segmentMatches in place.
  let droppedNested = 0;
  let trimmedPartial = 0;
  let flaggedSameSpeaker = 0;
  const flagDetails: { aSeg: ScriptSegment; bSeg: ScriptSegment; aLabel: string; bLabel: string }[] = [];
  const dropDetails: { seg: ScriptSegment; label: string }[] = [];
  {
    type Entry = { id: string; seg: ScriptSegment; info: SegmentMatch };
    const entries: Entry[] = [];
    let nextId = 0;
    for (const [seg, info] of segmentMatches) {
      if (info.match) entries.push({ id: String(nextId++), seg, info });
    }
    const intervals: OverlapInterval[] = entries.map((e, order) => ({
      id: e.id,
      startTime: e.info.match!.startTime,
      endTime: e.info.match!.endTime,
      speaker: isQuote(e.seg) ? e.seg.speaker || "narrator" : "narrator",
      order,
    }));
    const byId = new Map(entries.map((e) => [e.id, e]));
    const { actions, stats: rstats } = reconcileOverlaps(intervals);
    droppedNested = rstats.droppedNested;
    trimmedPartial = rstats.trimmedPartial;
    flaggedSameSpeaker = rstats.flaggedSameSpeaker;

    for (const action of actions) {
      if (action.kind === "drop") {
        const e = byId.get(action.id);
        if (e) {
          const label = isQuote(e.seg) ? e.seg.speaker || "narrator" : "narrator";
          dropDetails.push({ seg: e.seg, label });
          e.info.match = null;
          const r = reportBySeg.get(e.seg);
          if (r) r.disposition = "dropped-nested";
        }
      } else if (action.kind === "trim") {
        const e = byId.get(action.id);
        if (e?.info.match) {
          const r = reportBySeg.get(e.seg);
          if (r) {
            r.disposition = "trimmed";
            r.trimmedTo = action.newStart;
          }
          e.info.match.startTime = asAudioTime(action.newStart);
          if (e.info.match.llmSegments && e.info.match.llmSegments[0]) {
            e.info.match.llmSegments[0].startTime = asAudioTime(action.newStart);
          }
        }
      } else if (action.kind === "flag") {
        const a = byId.get(action.idA);
        const b = byId.get(action.idB);
        if (a && b) {
          const aLabel = isQuote(a.seg) ? a.seg.speaker || "narrator" : "narrator";
          const bLabel = isQuote(b.seg) ? b.seg.speaker || "narrator" : "narrator";
          flagDetails.push({ aSeg: a.seg, bSeg: b.seg, aLabel, bLabel });
          const rb = reportBySeg.get(b.seg);
          if (rb && rb.disposition === "kept") rb.disposition = "flagged-nested";
        }
      }
    }

    if (droppedNested > 0 || trimmedPartial > 0 || flaggedSameSpeaker > 0) {
      console.log(
        `   [RECONCILE] dropped ${droppedNested} cross-talk-nested, ` +
        `trimmed ${trimmedPartial} partial, flagged ${flaggedSameSpeaker} same-speaker-nested`,
      );
      for (const f of flagDetails) {
        const aPrev = f.aSeg.text.substring(0, 50);
        const bPrev = f.bSeg.text.substring(0, 50);
        console.log(`     [FLAG ${f.aLabel}/${f.bLabel}] "${aPrev}…" ⊃ "${bPrev}…"`);
      }
      for (const d of dropDetails) {
        const prev = d.seg.text.substring(0, 80);
        console.log(`     [DROP ${d.label}] "${prev}" — nested inside other speaker; audio lives in their tau`);
      }
    }
  }

  // ── Stage 2d: Roundtrip verify — draft text vs placed span text ──
  // Runs on the post-reconcile spans so trims are reflected. Dropped-nested
  // segments are skipped (their audio plays inside the container's tau).
  {
    const verifiable: VerifiableSegment[] = [];
    for (const [seg, info] of segmentMatches) {
      const entry = reportBySeg.get(seg);
      if (!entry || !info.match) continue;
      const m = info.match;
      const spans =
        m.llmSegments && m.llmSegments.length > 0
          ? m.llmSegments.map((s) => ({ startTime: s.startTime as number, endTime: s.endTime as number }))
          : [{ startTime: m.startTime as number, endTime: m.endTime as number }];
      // Same speaker-filtered alignment the matcher ran against — using the
      // full ref alignment would count cross-talk words as span extras.
      const speaker = isQuote(seg) ? seg.speaker!.toLowerCase() : "narrator";
      const mapping = speakerMapping.get(speaker);
      if (!mapping) continue;
      verifiable.push({ entry, alignment: lookupSpeakerAlignment(mapping), spans });
    }
    const unplaced = [...reportBySeg.values()].filter((r) => r.disposition === "miss").length;
    const rtSummary = verifyRoundtrip(verifiable, unplaced);
    printRoundtripSummary(rtSummary, [...reportBySeg.values()]);
  }

  const stats: BuildCompositionStats = {
    totalQuotes: quotes.length,
    matched,
    lowConfidence,
    missed,
    narrationCount: narrations.length,
    narrationMatched,
    narrationMissed,
    headingCount,
    speakerMapping: Object.fromEntries(
      [...speakerMapping].map(([k, v]) => [
        k,
        { sequence: v.sequenceName, confidence: v.confidence, speakerId: v.speakerId, mediaRefId: v.mediaRefId },
      ]),
    ),
    matchPaths,
    overlapReconcile: { droppedNested, trimmedPartial, flaggedSameSpeaker },
    ellipsisShortPieces: shortEllipsisWarnings.length,
    textOnlyTaus: 0, // set in assembleComposition from the built taus (ground truth)
    report: [...reportBySeg.values()],
  };

  // Match-path breakdown — only print rows that fired so quiet builds stay quiet.
  const rows = MATCH_PATHS.map((p) =>
    [MATCH_PATH_INFO[p].label, matchPaths[p], MATCH_PATH_INFO[p].description] as [string, number, string],
  );
  const fired = rows.filter(([, n]) => n > 0);
  if (fired.length > 0) {
    console.log(`\n   Match paths:`);
    const labelW = Math.max(...fired.map(([l]) => l.length));
    for (const [label, n, desc] of fired) {
      console.log(`     ${label.padEnd(labelW)}  ${String(n).padStart(3)}   ${desc}`);
    }
  }

  if (opts?.cascadeDebug && cascadeTraces.length > 0) {
    printCascadeDebugSummary(cascadeTraces, TODAY_CASCADE);
  }

  // Operational telemetry — LLM cache hit rate. Not part of stats / contract.
  const cacheStats = flushLLMCacheStats();
  if (cacheStats.hits + cacheStats.misses > 0) {
    const total = cacheStats.hits + cacheStats.misses;
    console.log(`   LLM cache: ${cacheStats.hits}/${total} hits`);
  }

  return { segmentMatches, speakerMapping, stats };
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
  const { segmentMatches, stats } = located;

  const allSegments = toBuildSegments(segments, segmentMatches);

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
      const matchInfo = located.segmentMatches.get(seg);
      matches.push({
        type: seg.type,
        speaker: seg.speaker || null,
        text: seg.text,
        scriptClip: matchInfo?.scriptClip || false,
        match: matchInfo?.match
          ? {
              startTime: matchInfo.match.startTime,
              endTime: matchInfo.match.endTime,
              confidence: matchInfo.match.confidence,
              llmSegments: matchInfo.match.llmSegments || undefined,
              mediaRefId: matchInfo.mediaRefId,
            }
          : null,
      });
    }
    return { doc, stats: located.stats, matches };
  }

  // Stage 4: assemble composition and insert into document
  return assembleComposition(segments, located, project, name, scene);
}
