// Normalize: convert explicit dur=/pad= to range anchors
//
// Walks the compiled timeline, finds actions with dur= or pad= that can be
// expressed as range anchors, and rewrites the script text to use
// multi-word bold instead of explicit timing parameters.
// Combines phrases when dur=/pad= spans cross phrase boundaries.

import { parseCueArgs, parsePad } from "./compiler/resolve";
import type { TranscriptCaption } from "./compiler/resolve";
import type { ScriptAST, ScriptRow, CueNode } from "./compiler/ast";
import { VERB_REGISTRY, verbKey } from "./verb-registry";
import type { Token, CompilerTimeline } from "./types/timeline";
import { analyze } from "./analyze";
import type { Analysis } from "./analyze";
import { isHeaderLine } from "./compiler/header-line";

interface NormalizeWarning {
  line: number;
  reason: string;
}

interface NormalizeResult {
  script: string;
  changed: number;
  warnings: NormalizeWarning[];
}

// --- Find the token whose timing is closest to a target ---

function closestToken(tokens: Token[], targetMs: number, field: "startMs" | "endMs"): number {
  let best = 0;
  let bestDist = Math.abs(tokens[0][field] - targetMs);
  for (let i = 1; i < tokens.length; i++) {
    const dist = Math.abs(tokens[i][field] - targetMs);
    if (dist < bestDist) {
      best = i;
      bestDist = dist;
    }
  }
  return best;
}

function closestTokenByStart(tokens: Token[], targetMs: number): number {
  return closestToken(tokens, targetMs, "startMs");
}

function closestTokenByEnd(tokens: Token[], targetMs: number): number {
  return closestToken(tokens, targetMs, "endMs");
}

// --- Normalize for matching (same as resolver) ---

function normalizeWord(word: string): string {
  return word.toLowerCase().replace(/[^a-z0-9']/g, "");
}

// --- Line chunk types ---

interface Chunk {
  type:
    | "word"
    | "rewrite"
    | "ws"
    | "bold-open"
    | "bold-close"
    | "italic-open"
    | "italic-close"
    | "underline-open"
    | "underline-close";
  text: string;
  boldGroup?: number;
  /** Which timeline token this chunk maps to (-1 if not a word, or unmatched) */
  tokenIdx?: number;
}

/** Parse a phrase line into chunks with bold/italic/underline group tracking. */
function parseLine(line: string): Chunk[] {
  const chunks: Chunk[] = [];
  let pos = 0;
  let inBold = false;
  let inItalic = false;
  let inUnderline = false;
  let boldGroup = -1;
  let italicGroup = -1;
  let underlineGroup = -1;

  while (pos < line.length) {
    // Rewrite: [spoken|shown]
    if (line[pos] === "[") {
      const closeIdx = line.indexOf("]", pos);
      if (closeIdx !== -1 && line.substring(pos, closeIdx + 1).includes("|")) {
        const rewrite = line.substring(pos, closeIdx + 1);
        chunks.push({ type: "rewrite", text: rewrite });
        pos = closeIdx + 1;
        continue;
      }
    }

    // Bold markers (**)
    if (line.substring(pos, pos + 2) === "**") {
      if (!inBold) {
        boldGroup++;
        chunks.push({ type: "bold-open", text: "**", boldGroup });
        inBold = true;
      } else {
        chunks.push({ type: "bold-close", text: "**", boldGroup });
        inBold = false;
      }
      pos += 2;
      continue;
    }

    // Underline markers (__) — must check before single _
    if (line.substring(pos, pos + 2) === "__") {
      if (!inUnderline) {
        underlineGroup++;
        chunks.push({ type: "underline-open", text: "__", boldGroup: underlineGroup });
        inUnderline = true;
      } else {
        chunks.push({ type: "underline-close", text: "__", boldGroup: underlineGroup });
        inUnderline = false;
      }
      pos += 2;
      continue;
    }

    // Italic markers (_)
    if (line[pos] === "_" && !inUnderline) {
      if (!inItalic) {
        italicGroup++;
        chunks.push({ type: "italic-open", text: "_", boldGroup: italicGroup });
        inItalic = true;
      } else {
        chunks.push({ type: "italic-close", text: "_", boldGroup: italicGroup });
        inItalic = false;
      }
      pos += 1;
      continue;
    }

    // Whitespace
    const wsMatch = /^\s+/.exec(line.substring(pos));
    if (wsMatch) {
      chunks.push({ type: "ws", text: wsMatch[0] });
      pos += wsMatch[0].length;
      continue;
    }

    // Word
    let end = pos;
    while (
      end < line.length &&
      !/\s/.test(line[end]) &&
      line.substring(end, end + 2) !== "**" &&
      line.substring(end, end + 2) !== "__" &&
      line[end] !== "_" &&
      line[end] !== "["
    ) {
      end++;
    }
    if (end > pos) {
      chunks.push({ type: "word", text: line.substring(pos, end) });
      pos = end;
    } else {
      chunks.push({ type: "word", text: line[pos] });
      pos++;
    }
  }

  return chunks;
}

/** Align line chunks with timeline tokens using normalized text matching. */
function alignChunksToTokens(chunks: Chunk[], tokens: Token[]): void {
  let tokenIdx = 0;

  for (const chunk of chunks) {
    if (chunk.type !== "word" && chunk.type !== "rewrite") continue;
    if (tokenIdx >= tokens.length) break;

    const chunkNorm =
      chunk.type === "rewrite"
        ? normalizeWord(chunk.text.substring(1, chunk.text.indexOf("|")))
        : normalizeWord(chunk.text);

    if (!chunkNorm) continue; // punctuation-only, skip

    const tokenNorm = normalizeWord(tokens[tokenIdx].text);
    if (chunkNorm === tokenNorm) {
      chunk.tokenIdx = tokenIdx;
      tokenIdx++;
    }
    // If no match, this chunk is extra punctuation that didn't match a token — skip
  }
}

/** Marker open/close type pairs for each anchor type */
const MARKER_TYPES: Record<string, { open: Chunk["type"]; close: Chunk["type"]; marker: string }> = {
  "bold-open": { open: "bold-open", close: "bold-close", marker: "**" },
  "bold-close": { open: "bold-open", close: "bold-close", marker: "**" },
  "italic-open": { open: "italic-open", close: "italic-close", marker: "_" },
  "italic-close": { open: "italic-open", close: "italic-close", marker: "_" },
  "underline-open": { open: "underline-open", close: "underline-close", marker: "__" },
  "underline-close": { open: "underline-open", close: "underline-close", marker: "__" },
};

/** Expand bold/italic/underline for the target anchor's token range, preserving other groups. */
function expandBoldInLine(
  line: string,
  tokens: Token[],
  firstTokenIdx: number,
  lastTokenIdx: number,
  anchorTokenIdx: number,
): string {
  const chunks = parseLine(line);
  alignChunksToTokens(chunks, tokens);

  // Find which marker group contains the anchor token and what type it is
  let anchorGroupId = -1;
  let anchorOpenType: Chunk["type"] = "bold-open";
  let anchorCloseType: Chunk["type"] = "bold-close";
  let anchorMarker = "**";
  let currentGroup: { id: number; openType: Chunk["type"] } | null = null;
  for (const chunk of chunks) {
    if (chunk.type === "bold-open" || chunk.type === "italic-open" || chunk.type === "underline-open") {
      currentGroup = { id: chunk.boldGroup!, openType: chunk.type };
    }
    if (chunk.type === "bold-close" || chunk.type === "italic-close" || chunk.type === "underline-close") {
      currentGroup = null;
    }
    if (
      (chunk.type === "word" || chunk.type === "rewrite") &&
      currentGroup != null &&
      chunk.tokenIdx === anchorTokenIdx
    ) {
      anchorGroupId = currentGroup.id;
      const mt = MARKER_TYPES[currentGroup.openType];
      anchorOpenType = mt.open;
      anchorCloseType = mt.close;
      anchorMarker = mt.marker;
    }
  }

  // Rebuild: remove markers for the anchor's group, add new range markers
  const result: string[] = [];
  let newBoldOpened = false;

  for (const chunk of chunks) {
    // Skip markers belonging to the anchor's group
    if ((chunk.type === anchorOpenType || chunk.type === anchorCloseType) && chunk.boldGroup === anchorGroupId) {
      continue;
    }

    // Keep markers for other groups
    if (
      chunk.type === "bold-open" ||
      chunk.type === "bold-close" ||
      chunk.type === "italic-open" ||
      chunk.type === "italic-close" ||
      chunk.type === "underline-open" ||
      chunk.type === "underline-close"
    ) {
      result.push(chunk.text);
      continue;
    }

    if (chunk.type === "word" || chunk.type === "rewrite") {
      const ti = chunk.tokenIdx;
      if (ti === firstTokenIdx && !newBoldOpened) {
        result.push(anchorMarker);
        newBoldOpened = true;
      }
      result.push(chunk.text);
      if (ti === lastTokenIdx && newBoldOpened) {
        result.push(anchorMarker);
        newBoldOpened = false;
      }
    } else {
      result.push(chunk.text);
    }
  }

  return result.join("");
}

// --- Remove dur= and pad= from a cue line ---

function removeTimingArgs(cueLine: string, strip: "dur" | "pad" | "both"): string {
  let result = cueLine;
  if (strip === "dur" || strip === "both") result = result.replace(/\s+dur=\S+/g, "");
  if (strip === "pad" || strip === "both") result = result.replace(/\s+pad=\S+/g, "");
  return result;
}

// --- Build phraseIdx → text line number map ---

function buildPhraseLineMap(lines: string[]): number[] {
  const map: number[] = [];
  let pastVideo = false;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!pastVideo) {
      if (trimmed.startsWith("VIDEO ")) pastVideo = true;
      continue;
    }
    if (trimmed === "") continue;
    if (trimmed.startsWith("//")) continue;
    if (trimmed.startsWith("> ")) continue;
    if (isHeaderLine(trimmed)) continue;
    map.push(i);
  }
  return map;
}

// --- Check if a range of adjacent phrases can be combined ---

function canCombineRange(phraseIndices: number[], ast: ScriptAST, _timeline: CompilerTimeline): boolean {
  if (phraseIndices.length < 2) return false;

  function isPersistentVerb(verb: string): boolean {
    const key = verbKey(verb);
    return VERB_REGISTRY[key]?.persistent === true;
  }

  // Build flat list of (phraseIdx, standaloneCuesBefore, persistentTrailingCues)
  interface RowInfo {
    phraseIdx: number;
    standaloneCuesBefore: CueNode[];
    persistentTrailingCues: CueNode[];
  }

  const rows: RowInfo[] = [];
  let phraseIdx = 0;

  for (const block of ast.blocks) {
    const standaloneCues: CueNode[] = [];

    for (const item of block.items) {
      if (item.type === "cue") {
        standaloneCues.push(item);
        continue;
      }
      const row = item;
      rows.push({
        phraseIdx,
        standaloneCuesBefore: [...standaloneCues],
        persistentTrailingCues: row.cues.filter((c) => c.anchor === "^" && isPersistentVerb(c.verb)),
      });
      standaloneCues.length = 0;
      phraseIdx++;
    }
  }

  // Build lookup
  const rowByIdx = new Map(rows.map((r) => [r.phraseIdx, r]));

  // Check all phrases in range exist and are adjacent in AST order
  const first = rowByIdx.get(phraseIndices[0]);
  if (!first) return false;

  for (let i = 1; i < phraseIndices.length; i++) {
    const curr = rowByIdx.get(phraseIndices[i]);
    if (!curr) return false;

    // This phrase has standalone cues before it → not combinable
    if (curr.standaloneCuesBefore.length > 0) return false;

    // This phrase has persistent trailing cues → not combinable
    if (curr.persistentTrailingCues.length > 0) return false;
  }

  return true;
}

// --- Combine N adjacent phrases into one ---

function combineNPhrases(
  phraseIndices: number[],
  lines: string[],
  triggerCueLineNum: number,
  stripWhat: "dur" | "pad" | "both",
  analysis: Analysis,
): void {
  const phraseLineMap = buildPhraseLineMap(lines);

  // Get text line indices
  const textLines = phraseIndices.map((idx) => phraseLineMap[idx]);
  if (textLines.some((tl) => tl == null)) return;

  // Combine phrase texts
  const combinedText = textLines.map((tl) => lines[tl]).join(" ");

  // Collect all cue lines grouped by phrase
  interface CueLine {
    lineIdx: number;
    text: string;
    phraseOrder: number;
  }
  const allCues: CueLine[] = [];

  // For the last phrase, bound cue collection at the next phrase's text line (not EOF)
  const lastPhraseIdx = phraseIndices[phraseIndices.length - 1];
  const nextPhraseAfterRange = lastPhraseIdx + 1;
  const lastBoundary = nextPhraseAfterRange < phraseLineMap.length ? phraseLineMap[nextPhraseAfterRange] : lines.length;

  for (let p = 0; p < phraseIndices.length; p++) {
    const textLine = textLines[p];
    const nextTextLine = p + 1 < textLines.length ? textLines[p + 1] : lastBoundary;

    // Collect cue lines between this phrase text and the next phrase/boundary
    for (let i = textLine + 1; i < nextTextLine; i++) {
      if (lines[i].trim().startsWith("> [")) {
        allCues.push({ lineIdx: i, text: lines[i], phraseOrder: p });
      }
    }
  }

  // Process cues: strip dur/pad from trigger, renumber anchors for non-first phrases
  const cueAnchorOffsets = new Map<number, number>(); // phraseOrder → cumulative anchor offset
  let offset = 0;
  for (let p = 0; p < phraseIndices.length; p++) {
    cueAnchorOffsets.set(p, offset);
    const pa = analysis.phrases.find((ph) => ph.phraseIdx === phraseIndices[p]);
    offset += pa ? pa.anchors.length : 0;
  }

  const processedCues = allCues.map((c) => {
    let text = c.text;

    // Strip dur/pad from the triggering cue line
    if (c.lineIdx + 1 === triggerCueLineNum) {
      text = removeTimingArgs(text, stripWhat);
    }

    // Renumber anchors for phrases after the first
    const anchorOffset = cueAnchorOffsets.get(c.phraseOrder) ?? 0;
    if (anchorOffset > 0) {
      text = text.replace(/^(\s*>\s*\[)(\d+)(\]:)/, (_: string, pre: string, num: string, post: string) => {
        return `${pre}${parseInt(num) + anchorOffset}${post}`;
      });
    }

    return text;
  });

  // Splice range: first text line → last cue of last phrase (or last text line)
  const firstLine = textLines[0];
  const lastTextLine = textLines[textLines.length - 1];
  let lastLine = lastTextLine;
  // Scan forward from last text line to find last attached cue
  for (let i = lastTextLine + 1; i < lastBoundary; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith("> [")) {
      lastLine = i;
    } else if (trimmed === "" || trimmed.startsWith("//")) {
      continue; // skip blanks/comments between text and cues
    } else {
      break;
    }
  }

  const replacement = [combinedText, ...processedCues];
  lines.splice(firstLine, lastLine - firstLine + 1, ...replacement);
}

// --- Extracted dur=/pad= item resolvers ---

interface ItemContext {
  wi: {
    cueLineNum: number;
    phraseIdx: number;
    cue: ScriptRow["cues"][number];
    hasDur: boolean;
    hasPad: boolean;
    durMs: number;
    padStartMs: number;
  };
  phrase: CompilerTimeline["phrases"][number];
  anchor: CompilerTimeline["phrases"][number]["anchors"][number];
  effectiveStart: number;
  lines: string[];
  analysis: Analysis;
  warnings: NormalizeWarning[];
}

interface ItemResult {
  changed: number;
  combined: boolean;
}

function resolveDurItem(ctx: ItemContext): ItemResult {
  const { wi, anchor: _anchor, effectiveStart, lines: _lines, analysis, warnings: _warnings } = ctx;
  const effectiveEnd = effectiveStart + wi.durMs;
  const spannedPhraseIndices = findSpannedPhrases(effectiveStart, effectiveEnd, wi.phraseIdx, analysis.timeline);

  if (spannedPhraseIndices.length === 1) {
    return resolveDurSinglePhrase(ctx, effectiveEnd, spannedPhraseIndices[0]);
  }

  if (spannedPhraseIndices.length >= 2) {
    return resolveDurMultiPhrase(ctx, effectiveEnd, spannedPhraseIndices);
  }

  return { changed: 0, combined: false };
}

function resolveDurSinglePhrase(ctx: ItemContext, effectiveEnd: number, spannedIdx: number): ItemResult {
  const { wi, anchor, effectiveStart, lines, analysis, warnings } = ctx;
  const singlePhrase = analysis.timeline.phrases[spannedIdx];

  if (effectiveEnd > singlePhrase.endMs + 1000) {
    warnings.push({
      line: wi.cueLineNum,
      reason: `dur=${wi.durMs / 1000} spans beyond phrase boundary (effective end ${(effectiveEnd / 1000).toFixed(1)}s > phrase end ${(singlePhrase.endMs / 1000).toFixed(1)}s)`,
    });
    return { changed: 0, combined: false };
  }

  const firstTokenIdx = closestTokenByStart(singlePhrase.tokens, effectiveStart);
  const lastTokenIdx = closestTokenByEnd(singlePhrase.tokens, effectiveEnd);

  if (lastTokenIdx < firstTokenIdx) {
    warnings.push({
      line: wi.cueLineNum,
      reason: `computed range is backwards (first=${firstTokenIdx}, last=${lastTokenIdx})`,
    });
    return { changed: 0, combined: false };
  }

  const anchorTokenIdx = singlePhrase.tokens.findIndex((t) => t.startMs === anchor.startMs);

  // Single-word match — just strip dur=/pad=
  if (firstTokenIdx === anchorTokenIdx && lastTokenIdx === anchorTokenIdx && wi.padStartMs === 0) {
    const cueLineIdx = wi.cueLineNum - 1;
    lines[cueLineIdx] = removeTimingArgs(lines[cueLineIdx], "both");
    return { changed: 1, combined: false };
  }

  // Check overlap with other anchors
  const otherAnchors = singlePhrase.anchors.filter((a) => a.index !== wi.cue.anchor);
  const overlapsOther = otherAnchors.some((other) => {
    const otherTokenIdx = singlePhrase.tokens.findIndex((t) => t.startMs === other.startMs);
    if (otherTokenIdx < 0) return false;
    let otherLastIdx = otherTokenIdx;
    if (other.endMs != null) {
      otherLastIdx = singlePhrase.tokens.findIndex((t) => t.endMs === other.endMs);
      if (otherLastIdx < 0) otherLastIdx = otherTokenIdx;
    }
    return firstTokenIdx <= otherLastIdx && lastTokenIdx >= otherTokenIdx;
  });
  if (overlapsOther) {
    warnings.push({
      line: wi.cueLineNum,
      reason: `expanded range would overlap another anchor's bold markers`,
    });
    return { changed: 0, combined: false };
  }

  const phraseLineIdx = findPhraseLine(lines, wi.cueLineNum - 1);
  if (phraseLineIdx < 0) {
    warnings.push({ line: wi.cueLineNum, reason: "could not find phrase line for this cue" });
    return { changed: 0, combined: false };
  }

  lines[phraseLineIdx] = expandBoldInLine(
    lines[phraseLineIdx],
    singlePhrase.tokens,
    firstTokenIdx,
    lastTokenIdx,
    anchorTokenIdx,
  );
  lines[wi.cueLineNum - 1] = removeTimingArgs(lines[wi.cueLineNum - 1], "both");
  return { changed: 1, combined: false };
}

function resolveDurMultiPhrase(ctx: ItemContext, effectiveEnd: number, spannedPhraseIndices: number[]): ItemResult {
  const { wi, lines, analysis, warnings } = ctx;
  const lastPhrase = analysis.timeline.phrases[spannedPhraseIndices[spannedPhraseIndices.length - 1]];

  if (effectiveEnd > lastPhrase.endMs + 1000) {
    warnings.push({
      line: wi.cueLineNum,
      reason: `dur=${wi.durMs / 1000} spans beyond phrase boundary (effective end ${(effectiveEnd / 1000).toFixed(1)}s > phrase end ${(lastPhrase.endMs / 1000).toFixed(1)}s)`,
    });
    return { changed: 0, combined: false };
  }

  if (canCombineRange(spannedPhraseIndices, analysis.ast, analysis.timeline)) {
    const stripWhat = wi.hasPad ? ("both" as const) : ("dur" as const);
    combineNPhrases(spannedPhraseIndices, lines, wi.cueLineNum, stripWhat, analysis);
    return { changed: 1, combined: true };
  }

  warnings.push({
    line: wi.cueLineNum,
    reason: `dur= spans ${spannedPhraseIndices.length} phrases with incompatible directives`,
  });
  return { changed: 0, combined: false };
}

function resolvePadItem(ctx: ItemContext): ItemResult {
  const { wi, phrase: _phrase, anchor: _anchor, effectiveStart, lines: _lines, analysis, warnings: _warnings } = ctx;
  const spannedPhraseIndices = findSpannedPhrases(effectiveStart, effectiveStart, wi.phraseIdx, analysis.timeline);

  if (spannedPhraseIndices.length === 1 && spannedPhraseIndices[0] === wi.phraseIdx) {
    return resolvePadSamePhrase(ctx, spannedPhraseIndices);
  }

  if (spannedPhraseIndices.length >= 1 && spannedPhraseIndices[0] !== wi.phraseIdx) {
    return resolvePadCrossPhrase(ctx, spannedPhraseIndices);
  }

  return { changed: 0, combined: false };
}

function resolvePadSamePhrase(ctx: ItemContext, _spannedPhraseIndices: number[]): ItemResult {
  const { wi, phrase, anchor, effectiveStart, lines, warnings } = ctx;
  const targetTokenIdx = closestTokenByStart(phrase.tokens, effectiveStart);
  const anchorTokenIdx = phrase.tokens.findIndex((t) => t.startMs === anchor.startMs);

  if (targetTokenIdx === anchorTokenIdx) {
    // Same word — just strip pad=
    lines[wi.cueLineNum - 1] = removeTimingArgs(lines[wi.cueLineNum - 1], "pad");
    return { changed: 1, combined: false };
  }

  // Different word — move bold to target word, strip pad=
  const phraseLineIdx = findPhraseLine(lines, wi.cueLineNum - 1);
  if (phraseLineIdx < 0) {
    warnings.push({ line: wi.cueLineNum, reason: "could not find phrase line for this cue" });
    return { changed: 0, combined: false };
  }

  lines[phraseLineIdx] = expandBoldInLine(
    lines[phraseLineIdx],
    phrase.tokens,
    targetTokenIdx,
    targetTokenIdx,
    anchorTokenIdx,
  );
  lines[wi.cueLineNum - 1] = removeTimingArgs(lines[wi.cueLineNum - 1], "pad");
  return { changed: 1, combined: false };
}

function resolvePadCrossPhrase(ctx: ItemContext, spannedPhraseIndices: number[]): ItemResult {
  const { wi, lines, analysis, warnings } = ctx;
  const allIndices = [...new Set([...spannedPhraseIndices, wi.phraseIdx])].sort((a, b) => a - b);

  if (canCombineRange(allIndices, analysis.ast, analysis.timeline)) {
    combineNPhrases(allIndices, lines, wi.cueLineNum, "pad", analysis);
    return { changed: 1, combined: true };
  }

  warnings.push({
    line: wi.cueLineNum,
    reason: `pad= reaches across ${allIndices.length} phrases with incompatible directives`,
  });
  return { changed: 0, combined: false };
}

// --- Unified dur=/pad= resolution ---

function resolveDurPad(
  scriptText: string,
  transcript: TranscriptCaption[],
): { script: string; changed: number; warnings: NormalizeWarning[] } {
  let warnings: NormalizeWarning[] = [];
  let changed = 0;
  let current = scriptText;

  // Outer loop: re-analyze after each combine until no progress
  let madeProgress = true;
  while (madeProgress) {
    // Clear warnings each iteration — only final pass warnings are kept
    warnings = [];
    madeProgress = false;
    const analysis = analyze(current, transcript);
    const lines = current.split("\n");

    // Collect work items: cues with dur= or pad=
    interface WorkItem {
      cueLineNum: number; // 1-based
      phraseIdx: number;
      cue: ScriptRow["cues"][number];
      hasDur: boolean;
      hasPad: boolean;
      durMs: number;
      padStartMs: number;
    }

    const workItems: WorkItem[] = [];
    let phraseIdx = 0;

    for (const block of analysis.ast.blocks) {
      for (const item of block.items) {
        if (item.type !== "row") continue;
        const row = item;
        const phrase = analysis.timeline.phrases[phraseIdx];
        phraseIdx++;
        if (!phrase) continue;

        for (const cue of row.cues) {
          const args = parseCueArgs(cue.rawArgs);
          const hasDur = args.dur != null;
          const hasPad = args.pad != null;
          if (!hasDur && !hasPad) continue;

          const durMs = hasDur ? parseFloat(String(args.dur)) * 1000 : 0;
          const { padStart: padStartMs = 0 } = parsePad(args.pad);

          workItems.push({
            cueLineNum: cue.location.start.line,
            phraseIdx: phraseIdx - 1,
            cue,
            hasDur,
            hasPad,
            durMs,
            padStartMs,
          });
        }
      }
    }

    if (workItems.length === 0) break;

    // Process in reverse line order so splicing doesn't affect earlier items
    workItems.sort((a, b) => b.cueLineNum - a.cueLineNum);

    let didCombine = false;

    for (const wi of workItems) {
      if (didCombine) break; // re-analyze needed

      const phrase = analysis.timeline.phrases[wi.phraseIdx];
      if (!phrase) continue;

      const anchor = phrase.anchors.find((a) => a.index === wi.cue.anchor);
      if (!anchor) {
        warnings.push({ line: wi.cueLineNum, reason: `anchor [${wi.cue.anchor}] not found` });
        continue;
      }

      const effectiveStart = anchor.startMs + wi.padStartMs;
      const ctx: ItemContext = { wi, phrase, anchor, effectiveStart, lines, analysis, warnings };

      if (wi.hasDur) {
        const result = resolveDurItem(ctx);
        changed += result.changed;
        if (result.combined) {
          didCombine = true;
          madeProgress = true;
        }
      } else {
        const result = resolvePadItem(ctx);
        changed += result.changed;
        if (result.combined) {
          didCombine = true;
          madeProgress = true;
        }
      }
    }

    current = lines.join("\n");

    // If we combined, loop again to re-analyze; otherwise we're done
    if (!didCombine) break;
  }

  return { script: current, changed, warnings };
}

// --- Find which phrases a time range spans ---

function findSpannedPhrases(
  startMs: number,
  endMs: number,
  originPhraseIdx: number,
  timeline: CompilerTimeline,
): number[] {
  const indices: number[] = [];
  for (let i = 0; i < timeline.phrases.length; i++) {
    const p = timeline.phrases[i];
    // A phrase is spanned if the time range overlaps it
    if (endMs >= p.startMs - 500 && startMs <= p.endMs + 500) {
      indices.push(i);
    }
  }
  // Always include the origin phrase
  if (!indices.includes(originPhraseIdx)) indices.push(originPhraseIdx);
  indices.sort((a, b) => a - b);
  return indices;
}

// --- Strip redundant directives ---

function stripRedundantDirectives(scriptText: string, analysis: Analysis): { script: string; stripped: number } {
  const allRedundant = [...analysis.redundantDirectives, ...analysis.phrases.flatMap((p) => p.redundantDirectives)];
  if (allRedundant.length === 0) return { script: scriptText, stripped: 0 };

  // Standalone directives have line numbers; trailing directives need to be found by matching
  const removeLines = new Set<number>();

  // Standalone directives (have line numbers)
  for (const d of analysis.redundantDirectives) {
    removeLines.add(d.line - 1); // 0-based
  }

  // Trailing persistent cues — find their lines from the AST
  for (const phraseAnalysis of analysis.phrases) {
    if (phraseAnalysis.redundantDirectives.length === 0) continue;
    const redundantNames = new Set(phraseAnalysis.redundantDirectives.map((d) => d.name));

    // Walk AST to find the row for this phraseIdx and get cue locations
    let rowIdx = 0;
    for (const block of analysis.ast.blocks) {
      for (const item of block.items) {
        if (item.type !== "row") continue;
        if (rowIdx === phraseAnalysis.phraseIdx) {
          const row = item;
          for (const cue of row.cues) {
            if (cue.anchor === "^" && redundantNames.has(cue.verb)) {
              removeLines.add(cue.location.start.line - 1);
            }
          }
        }
        rowIdx++;
      }
    }
  }

  if (removeLines.size === 0) return { script: scriptText, stripped: 0 };

  const lines = scriptText.split("\n");
  const result = lines.filter((_, i) => !removeLines.has(i));

  return { script: result.join("\n"), stripped: removeLines.size };
}

// --- Strip unused bold anchors ---

/**
 * Strip unused anchors: bold and underline markers and rewrite segments that analysis marks as unused (an italic
 * phrase is a deck click, so it is always used).
 * After stripping, cue anchor indices are renumbered to match.
 */
export function stripUnusedAnchors(scriptText: string, analysis: Analysis): { script: string; stripped: number } {
  const lines = scriptText.split("\n");
  let stripped = 0;

  // Build lookup from phraseIdx → PhraseAnalysis
  const phraseMap = new Map(analysis.phrases.map((p) => [p.phraseIdx, p]));
  const phraseLineMap = buildPhraseLineMap(lines);
  let rowIdx = 0;

  for (const block of analysis.ast.blocks) {
    for (const item of block.items) {
      if (item.type !== "row") continue;

      const row = item;
      const phraseAnalysis = phraseMap.get(rowIdx);
      rowIdx++;

      if (!phraseAnalysis || phraseAnalysis.anchors.length === 0) continue;

      // Build anchor types from row.segments by pairing markers
      const anchorTypes: ("bold" | "rewrite" | "italic" | "underline")[] = [];
      {
        let inBold = false,
          inItalic = false,
          inUnderline = false;
        for (const seg of row.segments) {
          if (seg.type === "bold-marker") {
            if (!inBold) {
              inBold = true;
            } else {
              anchorTypes.push("bold");
              inBold = false;
            }
          } else if (seg.type === "italic-marker") {
            if (!inItalic) {
              inItalic = true;
            } else {
              anchorTypes.push("italic");
              inItalic = false;
            }
          } else if (seg.type === "underline-marker") {
            if (!inUnderline) {
              inUnderline = true;
            } else {
              anchorTypes.push("underline");
              inUnderline = false;
            }
          } else if (seg.type === "rewrite") {
            anchorTypes.push("rewrite");
          }
        }
      }

      // Build index mapping: old index → new index (after removing unused anchors)
      const indexMap = new Map<number, number>();
      let newIndex = 0;
      const removedBoldGroups = new Set<number>();
      const removedItalicGroups = new Set<number>();
      const removedUnderlineGroups = new Set<number>();
      const removedRewriteIndices = new Set<number>(); // 1-based anchor indices

      for (const anchor of phraseAnalysis.anchors) {
        if ((anchor.type === "bold" || anchor.type === "italic" || anchor.type === "underline") && !anchor.used) {
          // Count groups of this type up to this anchor
          let count = 0;
          for (let j = 0; j < anchor.index; j++) {
            if (anchorTypes[j] === anchor.type) count++;
          }
          if (anchor.type === "bold") removedBoldGroups.add(count - 1);
          else if (anchor.type === "italic") removedItalicGroups.add(count - 1);
          else removedUnderlineGroups.add(count - 1);
        } else if (anchor.type === "rewrite" && !anchor.used) {
          removedRewriteIndices.add(anchor.index);
        } else {
          newIndex++;
          indexMap.set(anchor.index, newIndex);
        }
      }

      const totalRemoved =
        removedBoldGroups.size + removedItalicGroups.size + removedUnderlineGroups.size + removedRewriteIndices.size;
      if (totalRemoved === 0) continue;
      stripped += totalRemoved;

      // Find the phrase line and strip removed anchors
      let phraseLineIdx = -1;
      if (row.cues.length > 0) {
        phraseLineIdx = findPhraseLine(lines, row.cues[0].location.start.line - 1);
      } else {
        // No cues — use the phrase line map built from script structure
        phraseLineIdx = phraseLineMap[rowIdx - 1] ?? -1;
      }

      if (phraseLineIdx < 0) continue;

      // Parse the phrase line and remove unused markers and rewrites
      const chunks = parseLine(lines[phraseLineIdx]);
      const result: string[] = [];
      let anchorNum = 0; // 1-based, tracks anchor-open and rewrite occurrences
      for (const chunk of chunks) {
        // Track anchor numbers for rewrite matching
        if (chunk.type === "bold-open" || chunk.type === "italic-open" || chunk.type === "underline-open") anchorNum++;
        if (chunk.type === "rewrite") {
          anchorNum++;
          if (removedRewriteIndices.has(anchorNum)) {
            // Replace [spoken|shown] with just the spoken text
            const pipeIdx = chunk.text.indexOf("|");
            result.push(chunk.text.substring(1, pipeIdx));
            continue;
          }
        }

        if ((chunk.type === "bold-open" || chunk.type === "bold-close") && removedBoldGroups.has(chunk.boldGroup!)) {
          continue;
        }
        if (
          (chunk.type === "italic-open" || chunk.type === "italic-close") &&
          removedItalicGroups.has(chunk.boldGroup!)
        ) {
          continue;
        }
        if (
          (chunk.type === "underline-open" || chunk.type === "underline-close") &&
          removedUnderlineGroups.has(chunk.boldGroup!)
        ) {
          continue;
        }
        result.push(chunk.text);
      }
      lines[phraseLineIdx] = result.join("");

      // Renumber cue anchor references
      for (const cue of row.cues) {
        if (cue.anchor === "^") continue; // phrase-start anchors don't renumber
        const newIdx = indexMap.get(cue.anchor);
        if (newIdx != null && newIdx !== cue.anchor) {
          const cueLineIdx = cue.location.start.line - 1;
          lines[cueLineIdx] = lines[cueLineIdx].replace(`> [${cue.anchor}]:`, `> [${newIdx}]:`);
        }
      }
    }
  }

  return { script: lines.join("\n"), stripped };
}

// --- Main normalize function ---

export function normalizeScript(scriptText: string, transcript: TranscriptCaption[]): NormalizeResult {
  let current = scriptText;
  let totalChanged = 0;

  // Phase 1: strip redundant directives
  const analysis2a = analyze(current, transcript);
  const dirs = stripRedundantDirectives(current, analysis2a);
  current = dirs.script;
  totalChanged += dirs.stripped;

  // Phase 3: resolve dur=/pad= (combines phrases + expands bold + strips params)
  const durPad = resolveDurPad(current, transcript);
  current = durPad.script;
  totalChanged += durPad.changed;

  // Phase 4: strip unused bold anchors (never an italic one: it clicks the deck)
  const analysis3 = durPad.changed > 0 || dirs.stripped > 0 ? analyze(current, transcript) : analysis2a;
  const { script: afterBold } = stripUnusedAnchors(current, analysis3);
  current = afterBold;

  return {
    script: current,
    changed: totalChanged,
    warnings: durPad.warnings,
  };
}

// --- Find the phrase line (text line before cue lines) ---

function findPhraseLine(lines: string[], cueLineIdx: number): number {
  for (let i = cueLineIdx - 1; i >= 0; i--) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith("> [")) continue;
    if (trimmed.startsWith("> ")) continue;
    if (trimmed === "") continue;
    return i;
  }
  return -1;
}
