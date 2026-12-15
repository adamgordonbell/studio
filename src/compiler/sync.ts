// Motion Script — sync
// Aligns script.md words to transcript.json using LCS-based matching.
// Handles insertions, deletions, and word corrections while preserving timings.

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { EditMap } from "./edit-map.js";
import { parseCutsFile } from "./cuts.js";
import { getOutDir } from "../paths";
import { resolveMedia, scriptFor, projectDirOf } from "../project";
import { isHeaderLine } from "./header-line";

interface Caption {
  text: string;
  startMs: number;
  endMs: number;
  timestampMs: number;
  confidence: number;
}

type AlignOp =
  | { type: "match"; scriptIdx: number; transcriptIdx: number }
  | { type: "insert"; scriptIdx: number }
  | { type: "delete"; transcriptIdx: number };

// Normalize a word for comparison: lowercase, strip punctuation
export function normalizeWord(word: string): string {
  return word.toLowerCase().replace(/[^a-z0-9']/g, "");
}

// Extract spoken words from script.md
// Strips: VIDEO directive, > lines (visual), // comments, ** bold, _italic_ and __underline__ markers
// Handles [spoken|shown] by taking the "spoken" side
export function extractSpokenWords(script: string): string[] {
  const lines = script.split("\n");
  const audioLines: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();

    if (!trimmed) continue;
    if (isHeaderLine(trimmed)) continue; // a header line (msm.peggy HeaderLine)
    if (trimmed.startsWith(">")) continue;
    if (trimmed.startsWith("//")) continue;

    audioLines.push(trimmed);
  }

  let text = audioLines.join(" ");

  // Handle inline rewrites [spoken|shown] → extract "spoken"
  text = text.replace(/\[([^|]*)\|[^\]]*\]/g, "$1");

  // Strip bold, italic and underline markers, code markers and *keyword* stars. Every `_` is an italic or underline
  // marker to the grammar (msm.peggy), so none is a spoken character; kept, a corrected word showed it in captions.
  text = text.replace(/\*\*/g, "");
  text = text.replace(/\*/g, "");
  text = text.replace(/_/g, "");
  text = text.replace(/`/g, "");

  return text.split(/\s+/).filter((w) => w.length > 0);
}

// Extract words from transcript tokens
function extractTranscriptWords(captions: Caption[]): string[] {
  return captions.map((c) => c.text.trim()).filter((w) => w.length > 0);
}

// Compute LCS alignment between script words and transcript words.
// Returns alignment ops in order: match, insert (in script only), delete (in transcript only).
function computeAlignment(scriptWords: string[], transcriptWords: string[]): AlignOp[] {
  const m = scriptWords.length;
  const n = transcriptWords.length;

  // Build LCS table
  // dp[i][j] = length of LCS of scriptWords[0..i-1] and transcriptWords[0..j-1]
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (normalizeWord(scriptWords[i - 1]) === normalizeWord(transcriptWords[j - 1])) {
        dp[i][j] = dp[i - 1][j - 1] + 1;
      } else {
        dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1]);
      }
    }
  }

  // Backtrack to produce alignment ops
  const ops: AlignOp[] = [];
  let i = m;
  let j = n;

  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && normalizeWord(scriptWords[i - 1]) === normalizeWord(transcriptWords[j - 1])) {
      ops.push({ type: "match", scriptIdx: i - 1, transcriptIdx: j - 1 });
      i--;
      j--;
    } else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
      ops.push({ type: "delete", transcriptIdx: j - 1 });
      j--;
    } else {
      ops.push({ type: "insert", scriptIdx: i - 1 });
      i--;
    }
  }

  ops.reverse();
  return ops;
}

// Average word duration for edge-case timing interpolation
const DEFAULT_WORD_DURATION_MS = 300;

// Build a new caption array from alignment ops
export function applyAlignment(ops: AlignOp[], scriptWords: string[], captions: Caption[]): Caption[] {
  const result: Caption[] = [];

  for (let opIdx = 0; opIdx < ops.length; opIdx++) {
    const op = ops[opIdx];

    if (op.type === "match") {
      // Copy caption with timing, update text if spelling differs
      const caption = { ...captions[op.transcriptIdx] };
      const hadLeadingSpace = caption.text.startsWith(" ");
      const prefix = hadLeadingSpace || result.length > 0 ? " " : "";
      caption.text = prefix + scriptWords[op.scriptIdx];
      result.push(caption);
    } else if (op.type === "insert") {
      // Word exists in script but not transcript — interpolate timing
      const caption = interpolateTiming(ops, opIdx, scriptWords, captions);
      result.push(caption);
    }
    // type === "delete": word exists in transcript but not script — skip it
  }

  return result;
}

// Interpolate timing for an inserted word by looking at neighboring matched words
function interpolateTiming(ops: AlignOp[], insertIdx: number, scriptWords: string[], captions: Caption[]): Caption {
  const op = ops[insertIdx];
  if (op.type !== "insert") throw new Error("Expected insert op");

  // Find the nearest matched word before and after this insert
  let prevMatch: AlignOp | null = null;
  let nextMatch: AlignOp | null = null;

  for (let i = insertIdx - 1; i >= 0; i--) {
    if (ops[i].type === "match") {
      prevMatch = ops[i];
      break;
    }
  }
  for (let i = insertIdx + 1; i < ops.length; i++) {
    if (ops[i].type === "match") {
      nextMatch = ops[i];
      break;
    }
  }

  // Count consecutive inserts in this gap (to split time evenly)
  let gapStart = insertIdx;
  while (gapStart > 0 && ops[gapStart - 1].type === "insert") gapStart--;
  let gapEnd = insertIdx;
  while (gapEnd < ops.length - 1 && ops[gapEnd + 1].type === "insert") gapEnd++;

  const gapSize = gapEnd - gapStart + 1;
  const posInGap = insertIdx - gapStart;

  let startMs: number;
  let endMs: number;

  if (prevMatch && nextMatch) {
    // Interpolate between neighbors
    const prevEnd = captions[(prevMatch as { type: "match"; transcriptIdx: number }).transcriptIdx].endMs;
    const nextStart = captions[(nextMatch as { type: "match"; transcriptIdx: number }).transcriptIdx].startMs;
    const gapDuration = nextStart - prevEnd;
    const sliceDuration = gapDuration / gapSize;
    startMs = prevEnd + posInGap * sliceDuration;
    endMs = startMs + sliceDuration;
  } else if (prevMatch) {
    // Insert at end — use default duration
    const prevEnd = captions[(prevMatch as { type: "match"; transcriptIdx: number }).transcriptIdx].endMs;
    startMs = prevEnd + posInGap * DEFAULT_WORD_DURATION_MS;
    endMs = startMs + DEFAULT_WORD_DURATION_MS;
  } else if (nextMatch) {
    // Insert at start — work backwards from next match
    const nextStart = captions[(nextMatch as { type: "match"; transcriptIdx: number }).transcriptIdx].startMs;
    endMs = nextStart - (gapSize - posInGap - 1) * DEFAULT_WORD_DURATION_MS;
    startMs = endMs - DEFAULT_WORD_DURATION_MS;
    if (startMs < 0) startMs = 0;
  } else {
    // No matches at all — shouldn't happen in practice
    startMs = posInGap * DEFAULT_WORD_DURATION_MS;
    endMs = startMs + DEFAULT_WORD_DURATION_MS;
  }

  const prefix = posInGap > 0 || prevMatch ? " " : "";

  return {
    text: prefix + scriptWords[op.scriptIdx],
    startMs: Math.round(startMs),
    endMs: Math.round(endMs),
    timestampMs: Math.round(startMs),
    confidence: 0,
  };
}

export type { Caption };

// Sliding window rejection: if any window of WINDOW_SIZE ops has
// more than MAX_CHANGE_RATIO non-match ops, the edit is too large.
const WINDOW_SIZE = 10;
const MAX_CHANGE_RATIO = 0.5;

interface BadWindow {
  startIdx: number;
  endIdx: number;
  changes: number;
  ratio: number;
  // Sample words from the window for error reporting
  words: string[];
}

// Find the worst window — the one with the highest change ratio.
// Returns null if all windows are within threshold.
function findBadWindow(ops: AlignOp[], scriptWords: string[], captions: Caption[]): BadWindow | null {
  if (ops.length < WINDOW_SIZE) return null;

  let worstRatio = 0;
  let worstIdx = -1;

  for (let i = 0; i <= ops.length - WINDOW_SIZE; i++) {
    let changes = 0;
    for (let j = i; j < i + WINDOW_SIZE; j++) {
      if (ops[j].type !== "match") changes++;
    }
    const ratio = changes / WINDOW_SIZE;
    if (ratio > worstRatio) {
      worstRatio = ratio;
      worstIdx = i;
    }
  }

  if (worstRatio <= MAX_CHANGE_RATIO) return null;

  // Collect words from the worst window for error context
  const words: string[] = [];
  for (let j = worstIdx; j < worstIdx + WINDOW_SIZE; j++) {
    const op = ops[j];
    if (op.type === "match") {
      words.push(scriptWords[op.scriptIdx]);
    } else if (op.type === "insert") {
      words.push(`+${scriptWords[op.scriptIdx]}`);
    } else {
      words.push(`-${captions[op.transcriptIdx].text.trim()}`);
    }
  }

  return {
    startIdx: worstIdx,
    endIdx: worstIdx + WINDOW_SIZE,
    changes: Math.round(worstRatio * WINDOW_SIZE),
    ratio: worstRatio,
    words,
  };
}

export function syncResult(scriptWords: string[], captions: Caption[]) {
  const transcriptWords = extractTranscriptWords(captions);
  const ops = computeAlignment(scriptWords, transcriptWords);

  const matches = ops.filter((o) => o.type === "match").length;
  const inserts = ops.filter((o) => o.type === "insert").length;
  const deletes = ops.filter((o) => o.type === "delete").length;

  let corrections = 0;
  for (const op of ops) {
    if (op.type === "match") {
      const sw = scriptWords[op.scriptIdx];
      const tw = captions[op.transcriptIdx].text.trim();
      if (sw !== tw) corrections++;
    }
  }

  const badWindow = findBadWindow(ops, scriptWords, captions);

  return { ops, matches, inserts, deletes, corrections, badWindow };
}

// --- CLI entry point ---

/**
 * Derive composition transcript from source-transcript.json + EditMap.
 * Returns the captions to use for sync (composition time).
 * If source-transcript.json exists and edits= is referenced, applies EditMap.
 * If only transcript.json exists (legacy), returns it directly.
 */
export function loadCompositionTranscript(projectDir: string): Caption[] {
  const outDir = getOutDir(projectDir);
  const sourceTranscriptPath = path.join(outDir, "source-transcript.json");
  const transcriptPath = path.join(outDir, "transcript.json");
  const scriptPath = scriptFor(projectDir);

  if (existsSync(sourceTranscriptPath)) {
    const sourceTranscript = JSON.parse(readFileSync(sourceTranscriptPath, "utf-8")) as Caption[];

    // Discover edit maps from VIDEO declarations in script.md
    let editsFile: string | undefined;
    let cutsFile: string | undefined;
    if (existsSync(scriptPath)) {
      const scriptText = readFileSync(scriptPath, "utf-8");
      const editsMatch = /^VIDEO\s+(?:\w+\s+)?\S+\s+.*?edits=(\S+)/m.exec(scriptText);
      if (editsMatch) editsFile = resolveMedia(projectDir, editsMatch[1]);
      const cutsMatch = /^VIDEO\s+(?:\w+\s+)?\S+\s+.*?cuts=(\S+)/m.exec(scriptText);
      if (cutsMatch) cutsFile = resolveMedia(projectDir, cutsMatch[1]);
    }

    if (editsFile) {
      const editsPath = path.resolve(projectDir, editsFile);
      if (!existsSync(editsPath)) {
        throw new Error(`Cannot sync: edits file ${editsFile} not found`);
      }
      const editMap = EditMap.parseEditsFile(readFileSync(editsPath, "utf-8"));
      return editMap.applyToTranscript(sourceTranscript) as Caption[];
    }

    // cuts= (drop ranges) — same derivation compile uses in pipeline.ts
    if (cutsFile) {
      const cutsPath = path.resolve(projectDir, cutsFile);
      if (!existsSync(cutsPath)) {
        throw new Error(`Cannot sync: cuts file ${cutsFile} not found`);
      }
      const drops = parseCutsFile(readFileSync(cutsPath, "utf-8"));
      const sourceDurationMs = sourceTranscript.length > 0 ? sourceTranscript[sourceTranscript.length - 1].endMs : 0;
      return EditMap.fromDrops(drops, sourceDurationMs).applyToTranscript(sourceTranscript) as Caption[];
    }

    // No edits — source transcript IS the composition transcript
    return sourceTranscript;
  }

  // Legacy path: no source-transcript.json
  if (existsSync(transcriptPath)) {
    return JSON.parse(readFileSync(transcriptPath, "utf-8")) as Caption[];
  }

  throw new Error(`Missing transcript: neither ${sourceTranscriptPath} nor ${transcriptPath} found`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const scriptPath = process.argv[2];
  if (!scriptPath) {
    console.error("Usage: npx tsx src/compiler/sync.ts <script.md>");
    process.exit(1);
  }
  const projectDir = projectDirOf(scriptPath);
  const transcriptPath = path.join(getOutDir(projectDir), "transcript.json");

  const script = readFileSync(path.resolve(scriptPath), "utf-8");
  const captions = loadCompositionTranscript(projectDir);

  const scriptWords = extractSpokenWords(script);

  console.log(`Script words: ${scriptWords.length}`);
  console.log(`Transcript tokens: ${captions.length}`);

  const { ops, matches, inserts, deletes, corrections, badWindow } = syncResult(scriptWords, captions);

  console.log(`Alignment: ${matches} matched, ${inserts} inserted, ${deletes} deleted`);

  if (badWindow) {
    console.error(
      `\nToo many changes in one region: ${badWindow.changes}/${WINDOW_SIZE} ops are insertions/deletions (${(badWindow.ratio * 100).toFixed(0)}%).`,
    );
    console.error(`Window: ${badWindow.words.join("  ")}`);
    console.error("\nEdit smaller sections, or re-run init to generate a new script from the transcript.");
    process.exit(1);
  }

  if (inserts === 0 && deletes === 0 && corrections === 0) {
    console.log("\nTranscript is already in sync.");
    process.exit(0);
  }

  for (const op of ops) {
    if (op.type === "match") {
      const sw = scriptWords[op.scriptIdx];
      const tw = captions[op.transcriptIdx].text.trim();
      if (sw !== tw) {
        console.log(`  Corrected: "${tw}" → "${sw}"`);
      }
    } else if (op.type === "insert") {
      console.log(`  Inserted: "${scriptWords[op.scriptIdx]}"`);
    } else {
      console.log(`  Deleted: "${captions[op.transcriptIdx].text.trim()}"`);
    }
  }

  const newCaptions = applyAlignment(ops, scriptWords, captions);
  writeFileSync(transcriptPath, JSON.stringify(newCaptions, null, 2));
  console.log(
    `\nSynced transcript: ${corrections} corrected, ${inserts} inserted, ${deletes} deleted → ${transcriptPath}`,
  );
}
