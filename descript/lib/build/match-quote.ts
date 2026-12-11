/**
 * match-quote.ts — Text-to-text matching layer.
 *
 * Given a draft paragraph and a full recording transcript, find the
 * matching passage(s) using an LLM. Returns exact transcript words
 * or null if the content was never spoken.
 *
 * Two-level embedding search narrows the transcript to ~400-600 words,
 * then an LLM identifies the exact passage boundaries.
 *
 * This is the bottom layer of the build-composition pipeline —
 * no timestamps, no Descript types, just strings.
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import Anthropic from "@anthropic-ai/sdk";
import { loadStudioEnv } from "../env.js";
import { embedTexts, cosineSim, hashText, getLLMCache } from "../embed-utils.js";
import type { AlignmentWord, AudioTime, MatchResult, SpeakerAlignment } from "../types.js";
import { asAudioTime, asConfidence } from "../types.js";

let _client: Anthropic | null = null;
function getClient() {
  if (!_client) {
    loadStudioEnv(); // ANTHROPIC_API_KEY from the env files when the shell did not export it
    _client = new Anthropic();
  }
  return _client;
}

// Debug traces live in the studio cache ($STUDIO_CACHE, or ~/.studio-cache), not the repo
const LOG_DIR = path.join(process.env.STUDIO_CACHE ?? path.join(os.homedir(), ".studio-cache"), "logs", "match-quote");

// ── Content-addressable LLM cache (shared SQLite DB with build-composition) ─

interface CachedResponse {
  thinking: string;
  text: string;
  cached: boolean;  // true if read from cache; false if real API call
}

// Cache hit/miss counters — operational telemetry, not part of MatchPath.
// Orchestrator drains via `flushLLMCacheStats()` at end of build.
let _llmCacheHits = 0;
let _llmCacheMisses = 0;
function noteLLMCacheHit(cached: boolean): void {
  if (cached) _llmCacheHits++;
  else _llmCacheMisses++;
}
export function flushLLMCacheStats(): { hits: number; misses: number } {
  const stats = { hits: _llmCacheHits, misses: _llmCacheMisses };
  _llmCacheHits = 0;
  _llmCacheMisses = 0;
  return stats;
}

/** Call Claude with content-addressable caching. Identical inputs → cached result. */
async function cachedCreate(
  params: Anthropic.MessageCreateParams & { thinking?: { type: "enabled"; budget_tokens: number } },
): Promise<CachedResponse> {
  // Hash all inputs that affect the response
  const promptHash = hashText(JSON.stringify({
    model: params.model, system: params.system, messages: params.messages,
    max_tokens: params.max_tokens, thinking: params.thinking, temperature: params.temperature,
  }));
  const model = params.model as string;

  // Read cache — open/close quickly to avoid holding lock during API calls
  {
    const db = getLLMCache();
    const cached = db.prepare(
      "SELECT text_response, thinking_response FROM llm_calls WHERE prompt_hash = ? AND model = ?",
    ).get(promptHash, model) as { text_response: string | null; thinking_response: string | null } | undefined;
    if (cached) {
      db.prepare("UPDATE llm_calls SET last_used = ? WHERE prompt_hash = ? AND model = ?").run(Date.now(), promptHash, model);
    }
    db.close();

    if (cached) {
      return { text: cached.text_response ?? "", thinking: cached.thinking_response ?? "", cached: true };
    }
  }

  console.log(`   [LLM] Cache miss — calling ${model}...`);
  const response = await getClient().messages.create(params as Anthropic.MessageCreateParamsNonStreaming);

  let thinking = "";
  let text = "";
  for (const block of response.content) {
    if (block.type === "thinking") {
      thinking += (block as { type: "thinking"; thinking: string }).thinking;
    } else if (block.type === "text") {
      text += block.text;
    }
  }
  text = text.trim();

  // Write cache — open/close quickly
  {
    const db = getLLMCache();
    db.prepare(
      "INSERT OR REPLACE INTO llm_calls (prompt_hash, model, text_response, thinking_response, last_used) VALUES (?, ?, ?, ?, ?)",
    ).run(promptHash, model, text, thinking, Date.now());
    db.close();
  }

  return { thinking, text, cached: false };
}

let callIndex = 0;
let runTimestamp: string | null = null;

function logCall(
  draftText: string,
  transcript: string,
  system: string,
  thinking: string,
  result: string,
  model: string,
  durationMs: number,
): void {
  if (!runTimestamp) {
    runTimestamp = new Date().toISOString().replace(/[:.]/g, "-").substring(0, 19);
  }
  const runDir = path.join(LOG_DIR, runTimestamp);
  fs.mkdirSync(runDir, { recursive: true });

  const idx = String(callIndex++).padStart(3, "0");
  const preview = draftText.substring(0, 40).replace(/[^a-zA-Z0-9]+/g, "-").replace(/-+$/, "");
  const file = path.join(runDir, `${idx}-${preview}.md`);
  const content = [
    `# match-quote call ${idx}`,
    `- model: ${model}`,
    `- duration: ${(durationMs / 1000).toFixed(1)}s`,
    `- timestamp: ${new Date().toISOString()}`,
    "",
    "## System",
    "```",
    system,
    "```",
    "",
    "## Draft",
    "```",
    draftText,
    "```",
    "",
    "## Transcript",
    `(${transcript.split(/\s+/).length} words)`,
    "```",
    transcript,
    "```",
    "",
    "## Thinking",
    "```",
    thinking,
    "```",
    "",
    "## Result",
    "```",
    result,
    "```",
    "",
  ].join("\n");
  fs.writeFileSync(file, content);
}

const SYSTEM = `You are a transcript matcher for video post-production.

You receive a polished "draft" paragraph and a raw "transcript" from a recording session. Your job: find the transcript passage(s) where the speaker said the content from the draft, and return them verbatim.

## How recording sessions work

The speaker records multiple takes — they say something, then re-record it. The transcript contains ALL takes sequentially. The last COMPLETE take is the keeper. Sometimes the speaker re-records just the opening or a single phrase — that's a partial re-take. A partial re-take replaces only the content it covers; it doesn't invalidate the earlier complete take for the rest of the paragraph.

## Output format

Respond with YAML following this exact structure:

\`\`\`yaml
phrases:
  - draft_phrase: "semantic unit from the draft"
    meaning: "what this phrase is saying"
    candidates:
      - position: early|mid|late
        words: "exact verbatim transcript words"
      - position: early|mid|late
        words: "exact verbatim transcript words"
    best: 0  # index — prefer latest take

result:
  # explain merge/split reasoning here
  - "<verbatim passage 1>"
  - "<verbatim passage 2, only if tangent separates them>"
\`\`\`

## Principles

- Select the LAST take for each phrase — latest position wins
- Result passages must be exact contiguous runs of transcript words, copied character-for-character
- Prefer fewer, longer passages — merge adjacent matches, split only when there's a real tangent between them
- The draft is a polished version of what the speaker said. Repetitions, stutters, and false starts in the transcript ("bring, bring", "I, I", "there's a, there's an") and standalone fillers ("um", "uh", "like") that are *not* in the draft are still part of the same utterance — return the messy transcript verbatim, *including* the filler. Don't reject a match because the draft is cleaner than the transcript.
- Return \`result: NONE\` only if the content was never spoken (scripted narration, topic-only overlap, factually different — e.g. "three models" when the speaker said "two")`;

// ── Few-shot example 1: Take selection ───────────────────────────────────────
// Real data from a published podcast narration recording.
// Teaches: 4 takes of the same content, pick the LAST complete take.
// Also shows realistic recording patterns: filler words, false starts,
// incomplete takes, and interleaved content from other paragraphs.

const EXAMPLE_USER = `Draft:
Have you ever felt like you just didn't fit in? Like everyone else got the manual for how to be a person, and you're still searching for the table of contents?

Transcript:
Hi, this is Co Recursive, and I'm Adam Gordon Bell. Each episode is the story of a piece of software being built. Have you ever felt like you didn't fit in like everyone else got the manual, uh, for how to be a person and you're still searching for the table of content? I remember my first job outta school. The technical problems were tough. I had to work on this giant messy internal inventory and ordering system with complicated reports and endless data entry workflows. And it was, it was overwhelming.
[...]
Have you ever felt like you didn't fit in like everyone else got the manual for how to be a person? Have you ever felt like you don't fit in like everyone else got some manual for? For how to be a person, for how to socialize and you're still searching for the table of contents? I remember my first job outta school. The technical problems were tough. I, I had to work in this giant messy internal inventory and ordering system. It had complicated reports and endless data entry workflows, and it, it was just overwhelming.
[...]
Have you ever felt like you didn't fit in like everyone else got the manual for how to be a person and you were still searching for the table of contents? I have at times for sure. I remember my first job outta school.`;

const EXAMPLE_RESPONSE = `\`\`\`yaml
phrases:
  - draft_phrase: "Have you ever felt like you just didn't fit in? Like everyone else got the manual for how to be a person, and you're still searching for the table of contents?"
    meaning: "feeling of not fitting in, everyone else has the playbook"
    candidates:
      - position: early
        words: "Have you ever felt like you didn't fit in like everyone else got the manual, uh, for how to be a person and you're still searching for the table of content?"
        # first take — has "uh" filler, says "content" not "contents"
      - position: mid
        words: "Have you ever felt like you didn't fit in like everyone else got the manual for how to be a person?"
        # second take — drops "searching for the table of contents"
      - position: mid
        words: "Have you ever felt like you don't fit in like everyone else got some manual for? For how to be a person, for how to socialize and you're still searching for the table of contents?"
        # third take — stumble on "manual for? For" but complete
      - position: late
        words: "Have you ever felt like you didn't fit in like everyone else got the manual for how to be a person and you were still searching for the table of contents?"
        # fourth take — clean and complete
    best: 3  # latest take, clean and complete

result:
  # Four takes across the recording session. Take 1 has filler ("uh") and wrong
  # ending ("content" not "contents"). Take 2 is incomplete — drops the table of
  # contents part. Take 3 has a stumble. Take 4 is the last and cleanest.
  - "Have you ever felt like you didn't fit in like everyone else got the manual for how to be a person and you were still searching for the table of contents?"
\`\`\``;

// ── Few-shot example 2: Partial re-take ──────────────────────────────────────
// Real data from a published podcast narration recording.
// Teaches: when the latest take is PARTIAL (only covers the opening), pick the
// latest COMPLETE take instead. Also shows boundary precision — start and end
// exactly where the matching content does.

const RETAKE_EXAMPLE_USER = `Draft:
John grew up on computers. He and his friends built their own rigs and spent hours on bulletin boards, then AOL chatrooms, and eventually IRC. That's where the hacking mischief started—he landed an admin account on the school's Novell system, installed keyloggers, and got into the usual bit of teenage trouble.

Transcript:
John grew up on computers. He and his friends built their own rigs and, and they spent hours on bulletin boards in the a OL and the chat rooms. And eventually IRCI. And then that's where his hacking mischief started. He landed an admin account on his school's novea system, installed key loggers and you know, he got into the usual amount of teenage computer kid trouble. He grew up in a strict conservative family, and at 17 he went off to a Christian college.
[...]
John grew up on computers. He and his friends built their own rigs. They spent hours on bulletin boards and then a OL chat rooms and eventually IRC, and that's where the hacking mischief started. You know, he got an admin account on the school novella system. He installed key loggers and he got into the usual amount of teenage trouble. He grew up in a strict conservative family, and at 17 he went off to a Christian college. Then almost out of nowhere he decided to reinvent himself as a drug dealer.
[...]
John grew up on computers. He and his friends built their own rigs and spent hours on bulletin boards and then a OL chat rooms and eventually IRC`;

const RETAKE_EXAMPLE_RESPONSE = `\`\`\`yaml
phrases:
  - draft_phrase: "John grew up on computers. He and his friends built their own rigs and spent hours on bulletin boards, then AOL chatrooms, and eventually IRC"
    meaning: "John's early computing — building rigs, BBS, AOL, IRC"
    candidates:
      - position: early
        words: "John grew up on computers. He and his friends built their own rigs and, and they spent hours on bulletin boards in the a OL and the chat rooms. And eventually IRCI."
        # first take — has filler "and, and", says "IRCI" not "IRC"
      - position: mid
        words: "John grew up on computers. He and his friends built their own rigs. They spent hours on bulletin boards and then a OL chat rooms and eventually IRC,"
        # second take — clean
      - position: late
        words: "John grew up on computers. He and his friends built their own rigs and spent hours on bulletin boards and then a OL chat rooms and eventually IRC"
        # third take — also clean but STOPS HERE, doesn't continue to hacking

  - draft_phrase: "That's where the hacking mischief started—he landed an admin account on the school's Novell system, installed keyloggers, and got into the usual bit of teenage trouble"
    meaning: "hacking mischief — school admin account, keyloggers"
    candidates:
      - position: early
        words: "And then that's where his hacking mischief started. He landed an admin account on his school's novea system, installed key loggers and you know, he got into the usual amount of teenage computer kid trouble."
      - position: mid
        words: "and that's where the hacking mischief started. You know, he got an admin account on the school novella system. He installed key loggers and he got into the usual amount of teenage trouble."
      - position: late
        # take 3 stopped at "IRC" — never got to the hacking part
        candidates: []
    best: 1  # take 3 is PARTIAL (only covers first half), so pick take 2

result:
  # Take 3 (late) only re-records the opening — it stops at "IRC" and never
  # reaches the hacking content. This is a partial re-take, not a full one.
  # Take 2 (mid) is the last COMPLETE take covering the full paragraph.
  # Both phrases are adjacent in take 2 with no tangent between → MERGE.
  - "John grew up on computers. He and his friends built their own rigs. They spent hours on bulletin boards and then a OL chat rooms and eventually IRC, and that's where the hacking mischief started. You know, he got an admin account on the school novella system. He installed key loggers and he got into the usual amount of teenage trouble."
\`\`\``;

// ── Few-shot example 3: NONE case ────────────────────────────────────────────
// Teaches: topic overlap is NOT enough — draft must match SPECIFIC spoken content.

const NONE_EXAMPLE_USER = `Draft:
I can see exactly what changed. It's two lines of SQL — the table name and the column type. That's it. Same database, same schema, different column. Approve, migrate.

Transcript:
so now I need to migrate the users table to add this new field and the way I do that is I just run the migration tool it connects to my staging database first which is great because I can test it there before production and um let me show you the actual migration running here so it takes about thirty seconds to do the schema change and then it validates that everything looks good OK great that worked lets move on to the API changes I need to make to support this new field`;

const NONE_EXAMPLE_RESPONSE = `\`\`\`yaml
phrases:
  - draft_phrase: "I can see exactly what changed. It's two lines of SQL — the table name and the column type"
    meaning: "inspecting a small SQL diff showing specific changes"
    candidates: []
    # The transcript mentions migrating and schema changes, but the speaker never
    # narrates a diff or describes specific SQL lines. Topic overlap only.

  - draft_phrase: "Same database, same schema, different column. Approve, migrate."
    meaning: "summarizing the change as minimal and approving it"
    candidates: []
    # The speaker runs a migration live but never summarizes it this way.
    # This is scripted narration written to go over a visual (the diff).

result: NONE
  # The transcript covers the same TOPIC (database migration) but the speaker
  # never said this content. They narrated the live process — they didn't
  # narrate a diff view. This draft is a scripted voiceover written after recording.
\`\`\``;

// ── Few-shot example 4: Filler-cleanup case ─────────────────────────────────
// Teaches: when the draft cleans up repetitions/false starts/fillers from the
// transcript, the passage MUST include the messy filler verbatim — that's what
// was actually said. NONE only when the speaker truly never said the content.

const CLEANUP_EXAMPLE_USER = `Draft:
We gotta bring receipts. I feel like that's what's going on.

Transcript:
yeah we gotta bring, bring receipts and like that's important uh, I, I feel like that's um what's going on basically`;

const CLEANUP_EXAMPLE_RESPONSE = `\`\`\`yaml
phrases:
  - draft_phrase: "We gotta bring receipts."
    meaning: "asserting we need evidence"
    candidates:
      - position: early
        words: "we gotta bring, bring receipts"
    best: 0
    # Transcript has "bring, bring" — speaker stuttered. Same utterance.

  - draft_phrase: "I feel like that's what's going on."
    meaning: "expressing a hunch about the situation"
    candidates:
      - position: late
        words: "I, I feel like that's um what's going on"
    best: 0
    # Transcript has "I, I" false-start and an "um" filler. Same utterance.

result:
  # Two passages, separated by a tangent ("and like that's important uh,").
  # Each passage is the messy verbatim transcript run, including the
  # repetitions and fillers the draft cleaned up.
  - "we gotta bring, bring receipts"
  - "I, I feel like that's um what's going on"
\`\`\``;

/** Parse the YAML result block from the model's response. */
function parseResultYaml(text: string): string[] | null {
  if (/result:\s*NONE/i.test(text)) return null;

  const passages: string[] = [];
  const resultSection = text.match(/result:\s*\n([\s\S]*?)(?:\n```|$)/);
  if (resultSection) {
    const lines = resultSection[1].split("\n");
    let current = "";
    for (const line of lines) {
      if (line.match(/^\s*#/)) continue;
      const itemMatch = line.match(/^\s*-\s*"(.*)"\s*$/);
      const itemMatchSingle = line.match(/^\s*-\s*'(.*)'\s*$/);
      const itemMatchUnquoted = line.match(/^\s*-\s*(.+)$/);
      if (itemMatch) {
        if (current) passages.push(current);
        current = itemMatch[1];
      } else if (itemMatchSingle) {
        if (current) passages.push(current);
        current = itemMatchSingle[1];
      } else if (itemMatchUnquoted) {
        if (current) passages.push(current);
        current = itemMatchUnquoted[1].replace(/^["']|["']$/g, "");
      } else if (current && line.match(/^\s+\S/)) {
        current += " " + line.trim();
      }
    }
    if (current) passages.push(current);
  }

  const cleaned = passages
    .map((s) => s.trim())
    .filter((s) => s && s.toUpperCase() !== "NONE");
  return cleaned.length > 0 ? cleaned : null;
}

// ─── Embedding pre-filter + narrowed LLM ──────────────────────────────────

interface TextChunk {
  text: string;
  wordStart: number;
  wordEnd: number;
}

/** Chunk transcript into overlapping windows (word-level). */
function chunkTranscript(transcript: string, windowSize: number, stride: number): TextChunk[] {
  const words = transcript.split(/\s+/);
  const chunks: TextChunk[] = [];
  for (let i = 0; i < words.length; i += stride) {
    const end = Math.min(i + windowSize, words.length);
    chunks.push({
      text: words.slice(i, end).join(" "),
      wordStart: i,
      wordEnd: end,
    });
    if (end === words.length) break;
  }
  return chunks;
}

interface MergedSpan {
  text: string;
  wordStart: number;
  wordEnd: number;
}

/** Merge overlapping/adjacent chunks into contiguous spans, preserving order. */
function mergeChunks(chunks: TextChunk[], allWords: string[]): MergedSpan[] {
  if (chunks.length === 0) return [];

  // Sort by position in transcript
  const sorted = [...chunks].sort((a, b) => a.wordStart - b.wordStart);

  // Merge overlapping ranges
  const ranges: { start: number; end: number }[] = [];
  let cur = { start: sorted[0].wordStart, end: sorted[0].wordEnd };
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].wordStart <= cur.end) {
      cur.end = Math.max(cur.end, sorted[i].wordEnd);
    } else {
      ranges.push(cur);
      cur = { start: sorted[i].wordStart, end: sorted[i].wordEnd };
    }
  }
  ranges.push(cur);

  return ranges.map((r) => ({
    text: allWords.slice(r.start, r.end).join(" "),
    wordStart: r.start,
    wordEnd: r.end,
  }));
}

// Per-size embedding stores. Short queries embed best against short chunks,
// long queries against long chunks. Mismatched scales dilute the cosine
// score and bury the right chunk in the top-K. We route by draft length.
//
// Each store has its own threshold because score distributions differ:
// short chunks pack tighter so scores skew higher.
type StoreConfig = {
  name: string;
  windowSize: number;
  stride: number;
  topK: number;
  threshold: number;
  contextPad: number; // words to expand each retrieved chunk before LLM
  // Optional fine-refinement pass: after coarse top-K, score finer chunks
  // WITHIN the top regions and keep only those — narrows the LLM's view.
  // Long queries benefit; short queries (already small chunks) skip this.
  fine?: { windowSize: number; stride: number; topK: number };
};

const STORE_SHORT: StoreConfig = {
  name: "short",
  windowSize: 30,
  stride: 15,
  topK: 8,
  threshold: 0.35, // starting value — calibrate from eval data
  contextPad: 30, // expand by 30 words each side so LLM has context to verify
};

const STORE_MEDIUM: StoreConfig = {
  name: "medium",
  windowSize: 80,
  stride: 40,
  topK: 8,
  threshold: 0.30,
  contextPad: 20,
};

const STORE_LONG: StoreConfig = {
  name: "long",
  windowSize: 300,
  stride: 150,
  topK: 5,
  threshold: 0.30,
  contextPad: 0,
  fine: { windowSize: 80, stride: 40, topK: 8 },
};

/** Route a draft query to the store whose chunk size best matches its length. */
function pickStore(draftWordCount: number): StoreConfig {
  if (draftWordCount < 10) return STORE_SHORT;
  if (draftWordCount < 50) return STORE_MEDIUM;
  return STORE_LONG;
}

/**
 * Textual adjacency in a speaker-filtered corpus is NOT temporal adjacency:
 * consecutive kept words of one speaker can sit minutes apart in real time
 * (the other speaker holds the timeline in between, and cross-talk dedup can
 * remove a speaker's own dominated words). Observed: one speaker's corpus read
 * "...or something it all adds up Out of those three..." as adjacent text,
 * the LLM returned those 8 words as one passage, and the exact-substring
 * locator stamped a tau spanning 83s of real time — swallowing 6 of the other speaker's
 * lines. Guard both sides: the locator rejects matches with an internal
 * word-to-word gap above this threshold, and the LLM prompt renders such
 * gaps as visible [...] breaks.
 */
export const MAX_INTRA_MATCH_GAP_SECONDS = 3;

/**
 * Occupancy probe for gap classification: returns true when any alignment
 * word (ANY speaker, full combined timeline) overlaps the open interval
 * (gapStart, gapEnd). Built once per build from the combined alignment —
 * see `makeGapOccupancy`.
 */
export type GapOccupancy = (gapStart: number, gapEnd: number) => boolean;

/**
 * Ceiling for an UNOCCUPIED gap (crosstalk-gate mute / dead air inside one
 * speaker's utterance). Observed: the dominance gate mutes the partner's bleed
 * mid-line, leaving 3–5s of empty timeline inside a single spoken sentence;
 * those lines are legitimate placements (the tau plays the silence, which
 * silence-trim / refine-loud-cuts handle downstream). Occupied gaps (the
 * other speaker holds the timeline — the cross-speaker stitching hazard) stay
 * capped at MAX_INTRA_MATCH_GAP_SECONDS regardless.
 */
export const MAX_UNOCCUPIED_GAP_SECONDS = 15;

/**
 * Build a GapOccupancy probe from a full (all-speaker) alignment. Words are
 * sorted by startTime once; each probe is a binary search + short scan.
 */
export function makeGapOccupancy(allWords: readonly { startTime: number; endTime: number }[]): GapOccupancy {
  const sorted = [...allWords].sort((a, b) => a.startTime - b.startTime);
  const starts = sorted.map((w) => w.startTime);
  const EPS = 0.05;
  return (gapStart, gapEnd) => {
    // first word with startTime >= gapStart - could still overlap from before;
    // scan a small back-window since word durations are short.
    let lo = 0, hi = starts.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (starts[mid] < gapStart - 30) lo = mid + 1; else hi = mid; }
    for (let i = lo; i < sorted.length && sorted[i].startTime < gapEnd - EPS; i++) {
      if (sorted[i].endTime > gapStart + EPS && sorted[i].startTime < gapEnd - EPS) return true;
    }
    return false;
  };
}

/**
 * Word indices `i` where a temporal discontinuity (> threshold) separates
 * word i from word i+1. Computed on the same word list the transcript
 * string is built from, so indices line up 1:1.
 */
export function computeGapBreaks(
  words: readonly { startTime: number; endTime: number }[],
  thresholdSeconds: number = MAX_INTRA_MATCH_GAP_SECONDS,
): Set<number> {
  const breaks = new Set<number>();
  for (let i = 0; i + 1 < words.length; i++) {
    if (words[i + 1].startTime - words[i].endTime > thresholdSeconds) breaks.add(i);
  }
  return breaks;
}

/**
 * True when the matched word range [startIdx, endIdx] crosses a fatal temporal gap.
 *
 * Without `gapOccupied`, any gap > MAX_INTRA_MATCH_GAP_SECONDS is fatal (legacy
 * behavior). With it, a gap is fatal only when the combined timeline is OCCUPIED
 * inside it (the other speaker's words — the cross-speaker stitching hazard) or when an
 * empty gap exceeds MAX_UNOCCUPIED_GAP_SECONDS (dead air / distinct takes).
 */
function hasInternalGap(
  alignment: AlignmentWord[],
  startIdx: number,
  endIdx: number,
  gapOccupied?: GapOccupancy,
): boolean {
  for (let i = startIdx; i < endIdx; i++) {
    const gap = alignment[i + 1].startTime - alignment[i].endTime;
    if (gap > MAX_INTRA_MATCH_GAP_SECONDS) {
      if (!gapOccupied) return true;
      if (gap > MAX_UNOCCUPIED_GAP_SECONDS) return true;
      if (gapOccupied(alignment[i].endTime, alignment[i + 1].startTime)) return true;
    }
  }
  return false;
}

/**
 * Clamp an LLM-returned passage to the draft's own boundary words.
 *
 * The prompt asks for the messy verbatim transcript run for the draft's
 * content — fillers and false starts INSIDE the run are wanted. But the
 * model sometimes keeps transcribing past where the draft stops when the
 * speaker's next words feel like "the same unbroken utterance" (observed:
 * draft ended "...at the company a", passage continued "Is it A Corp? ...
 * Acme Corp", widening the tau 10s over the next two dialogue lines).
 *
 * Strategy: locate the draft's last K words inside the passage (in order,
 * tolerating a few interleaved fillers) and cut everything after them;
 * symmetric for the head. No-op when the boundary words aren't found (e.g.
 * a multi-passage piece that doesn't contain the draft's ends, or a
 * paraphrase) — clamping only ever removes text it can anchor.
 */
const CLAMP_ANCHOR_WORDS = 3;
const CLAMP_FILLER_TOLERANCE = 2;

export function clampPassageToDraft(draftText: string, passage: string): string {
  const draftWords = draftText.split(/\s+/).map(normalizeWord).filter(Boolean);
  if (draftWords.length === 0) return passage;
  const pTokens = passage.split(/\s+/).filter(Boolean);
  const pNorm = pTokens.map(normalizeWord);
  const K = Math.min(CLAMP_ANCHOR_WORDS, draftWords.length);

  // Tail: collect every place the draft's final K words appear in order.
  // The tail anchor can legitimately re-occur (observed: "...at the company A"
  // then later "The big company A Corp"), so among candidates pick the one
  // whose resulting passage length is closest to the draft's — a faithful
  // passage is the draft plus a few fillers, an over-capture is much longer.
  const tail = draftWords.slice(draftWords.length - K);
  const tailCandidates: number[] = [];
  for (let j = pNorm.length - 1; j >= K - 1; j--) {
    if (pNorm[j] !== tail[K - 1]) continue;
    let ti = K - 2;
    let pi = j - 1;
    let ok = true;
    while (ti >= 0) {
      let gap = 0;
      while (pi >= 0 && pNorm[pi] !== tail[ti] && gap < CLAMP_FILLER_TOLERANCE + 1) {
        pi--;
        gap++;
      }
      if (pi < 0 || pNorm[pi] !== tail[ti]) {
        ok = false;
        break;
      }
      pi--;
      ti--;
    }
    if (ok) tailCandidates.push(j);
  }

  // Head: find the FIRST place the draft's opening K words appear in order.
  const head = draftWords.slice(0, K);
  let headStart = -1;
  for (let i = 0; i + K - 1 < pNorm.length && headStart === -1; i++) {
    if (pNorm[i] !== head[0]) continue;
    let hi = 1;
    let pi = i + 1;
    let ok = true;
    while (hi < K) {
      let gap = 0;
      while (pi < pNorm.length && pNorm[pi] !== head[hi] && gap < CLAMP_FILLER_TOLERANCE + 1) {
        pi++;
        gap++;
      }
      if (pi >= pNorm.length || pNorm[pi] !== head[hi]) {
        ok = false;
        break;
      }
      pi++;
      hi++;
    }
    if (ok) headStart = i;
  }

  const start = headStart === -1 ? 0 : headStart;
  let end = pTokens.length - 1;
  if (tailCandidates.length > 0) {
    let bestDiff = Infinity;
    for (const j of tailCandidates) {
      if (j < start) continue;
      const diff = Math.abs(j - start + 1 - draftWords.length);
      // Ties keep the longer passage (later end).
      if (diff < bestDiff || (diff === bestDiff && j > end)) {
        bestDiff = diff;
        end = j;
      }
    }
    if (bestDiff === Infinity) end = pTokens.length - 1;
  }
  if (start > end) return passage; // anchors crossed — don't guess
  if (start === 0 && end === pTokens.length - 1) return passage;
  return pTokens.slice(start, end + 1).join(" ");
}

/** Lowercase, drop punctuation, collapse whitespace. Used for substring matching. */
function normalizeForSubstringMatch(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, " ").trim();
}

/**
 * Map a normalized-text byte index back to the original transcript words for
 * a phrase of `draftWordCount` words.
 */
function transcriptSliceFromNormIndex(
  transcript: string,
  normTranscript: string,
  normCharIdx: number,
  draftWordCount: number,
): string | null {
  const wordsBefore = normTranscript.slice(0, normCharIdx).split(" ").filter(Boolean).length;
  const allWords = transcript.split(/\s+/);
  const matched = allWords.slice(wordsBefore, wordsBefore + draftWordCount);
  return matched.length > 0 ? matched.join(" ") : null;
}

/**
 * If `draftText` appears verbatim exactly once in `transcript` (after normalization),
 * return the matching transcript words. Otherwise null.
 *
 * Catches conversational beats and verbatim pull-quotes that the embedding pre-filter
 * misses (low semantic signal on short queries). Multi-occurrence (retake, common
 * phrase) falls through to null — the caller should defer to embedding+LLM, which
 * knows to pick the latest take.
 */
export function findUniqueSubstringMatch(draftText: string, transcript: string): string | null {
  const normDraft = normalizeForSubstringMatch(draftText);
  const draftWordCount = normDraft.split(" ").filter(Boolean).length;
  if (draftWordCount === 0) return null;

  const normTranscript = normalizeForSubstringMatch(transcript);
  const firstIdx = normTranscript.indexOf(normDraft);
  if (firstIdx === -1) return null;
  if (normTranscript.indexOf(normDraft, firstIdx + 1) !== -1) return null;

  return transcriptSliceFromNormIndex(transcript, normTranscript, firstIdx, draftWordCount);
}

/**
 * V2: Per-size embedding search + narrowed LLM.
 *
 * Substring fast paths catch verbatim cases first. Otherwise route the draft
 * to a store whose chunk size matches its length (short/medium/long) and do
 * a single cosine top-K pass with a per-store threshold. Retrieved chunks
 * are padded with surrounding context before being sent to the LLM, so a
 * short retrieval still gives the model enough context to verify the match.
 */
/**
 * Match-tier tags describing what happened to a segment during matching.
 * Single source of truth: `MATCH_PATH_INFO` below holds the display label
 * and description for each tag. The `MatchPath` type and the keys of
 * `BuildCompositionStats.matchPaths` are both derived from this table.
 *
 * Order of `MATCH_PATHS` is the order rows appear in the build summary.
 */
export const MATCH_PATHS = [
  "time-anchor",
  "next-line",
  "unique-substring",
  "llm",
  "anchor-rescue",
  "gap-bridge",
  "skip-narration",
  "no-mapping",
] as const;

export type MatchPath = (typeof MATCH_PATHS)[number];

export const MATCH_PATH_INFO: Record<MatchPath, { label: string; description: string }> = {
  "time-anchor":      { label: "Time anchor",      description: "Step 0 — draft {@t} anchor, nearest occurrence in its window, free" },
  "next-line":        { label: "Next-line",        description: "Tier 0 — localized verbatim, free" },
  "unique-substring": { label: "Unique substring", description: "Tier 2a — verbatim pull-quote, free" },
  "llm":              { label: "LLM",              description: "Tier 2c+d — embedding pre-filter + LLM extract" },
  "anchor-rescue":    { label: "Anchor rescue",    description: "post-pass — fragment placed between matched neighbors" },
  "gap-bridge":       { label: "Gap bridge",       description: "post-pass — dominated cross-talk fragment placed as the gap between its neighbours" },
  "skip-narration":   { label: "Skip-narration",   description: "--skip-narration mode → script clip" },
  "no-mapping":       { label: "No mapping",       description: "no speaker mapping → missed" },
};

export function newMatchPathCounters(): Record<MatchPath, number> {
  const counters = {} as Record<MatchPath, number>;
  for (const p of MATCH_PATHS) counters[p] = 0;
  return counters;
}

/**
 * Result of running the matchQuoteV2 cascade (substring →
 * embedding pre-filter → LLM). Discriminated by whether a passage was found.
 *
 * - `passages` non-null: matched, with the responsible `path` tag.
 * - `passages` null: not found; `reason` distinguishes the embedding pre-filter
 *   reject ("embedding-none") from an LLM-judged NONE ("llm-none"). These are
 *   non-match telemetry, deliberately *not* members of `MatchPath`.
 */
export type MatchQuoteResult =
  | { passages: string[]; path: MatchPath; reason?: undefined }
  | { passages: null; reason: "embedding-none" | "llm-none" };

export async function matchQuoteV2(
  draftText: string,
  transcript: string,
  // Word indices (into `transcript`'s whitespace tokens) followed by a
  // temporal discontinuity — see computeGapBreaks. Rendered as [...] breaks
  // in the LLM prompt ONLY; embedding chunks and substring index math stay
  // on the plain text so word indices keep lining up.
  gapBreaks?: ReadonlySet<number>,
): Promise<MatchQuoteResult> {
  const allWords = transcript.split(/\s+/);

  // ── Substring fast path ──
  // Unique verbatim match anywhere: highest-confidence shortcut. Catches
  // pull-quotes the human copied verbatim from the transcript. (When called
  // via the cascade's llmExtract Step, this duplicates Tier 2a's check —
  // the cascade already ran uniqueSubstring on the same input. Kept for the
  // pre-warm path which calls matchQuoteV2 directly.)
  const uniqueMatch = findUniqueSubstringMatch(draftText, transcript);
  if (uniqueMatch !== null) {
    logCall(
      draftText,
      `[unique-substring match: ${uniqueMatch.split(/\s+/).length} words]`,
      SYSTEM,
      "",
      uniqueMatch,
      "substring",
      0,
    );
    return { passages: [uniqueMatch], path: "unique-substring" };
  }

  // ── Embedding search: route to per-size store ──
  const draftWordCount = draftText.split(/\s+/).filter(Boolean).length;
  const store = pickStore(draftWordCount);

  const chunks = chunkTranscript(transcript, store.windowSize, store.stride);
  const embTexts = [draftText, ...chunks.map((c) => c.text)];
  const embs = await embedTexts(embTexts);
  const quoteEmb = embs[0];

  const scored = chunks.map((chunk, i) => ({
    chunk,
    score: cosineSim(quoteEmb, embs[i + 1]),
  }));
  scored.sort((a, b) => b.score - a.score);

  const topScore = scored[0].score;

  // Early NONE — per-store threshold
  if (topScore < store.threshold) {
    logCall(
      draftText,
      `[embedding NONE — store=${store.name} (chunk=${store.windowSize}w) top score ${topScore.toFixed(3)} < ${store.threshold}]`,
      SYSTEM,
      "",
      "NONE (embedding pre-filter)",
      "embedding",
      0,
    );
    return { passages: null, reason: "embedding-none" };
  }

  // Take top-K coarse chunks, optionally pad with surrounding context, merge into regions
  const topChunks: TextChunk[] = scored.slice(0, store.topK).map((s) => {
    const start = Math.max(0, s.chunk.wordStart - store.contextPad);
    const end = Math.min(allWords.length, s.chunk.wordEnd + store.contextPad);
    return {
      text: allWords.slice(start, end).join(" "),
      wordStart: start,
      wordEnd: end,
    };
  });
  const regionSpans = mergeChunks(topChunks, allWords);

  // Optional fine refinement: re-chunk inside the top regions and keep top-K
  // fine chunks. Used for long queries where coarse retrieval alone gives the
  // LLM too much surrounding context and dilutes focus.
  let finalSpans = regionSpans;
  if (store.fine) {
    const fineChunks: TextChunk[] = [];
    for (const region of regionSpans) {
      const spanWords = region.text.split(/\s+/);
      for (let i = 0; i < spanWords.length; i += store.fine.stride) {
        const end = Math.min(i + store.fine.windowSize, spanWords.length);
        fineChunks.push({
          text: spanWords.slice(i, end).join(" "),
          wordStart: region.wordStart + i,
          wordEnd: region.wordStart + end,
        });
        if (end === spanWords.length) break;
      }
    }
    const fineEmbs = await embedTexts(fineChunks.map((c) => c.text));
    const fineScored = fineChunks.map((chunk, i) => ({
      chunk,
      score: cosineSim(quoteEmb, fineEmbs[i]),
    }));
    fineScored.sort((a, b) => b.score - a.score);
    const fineTop = fineScored.slice(0, store.fine.topK).map((s) => s.chunk);
    finalSpans = mergeChunks(fineTop, allWords);
  }

  // Render temporal discontinuities inside each span as [...] breaks so the
  // LLM never mistakes a speaker-filtered corpus's textual adjacency for one
  // continuous utterance (observed: "it all adds up Out of those three").
  const spanPromptText = (s: MergedSpan): string => {
    if (!gapBreaks) return s.text;
    const parts: string[] = [];
    for (let i = s.wordStart; i < s.wordEnd; i++) {
      parts.push(allWords[i]);
      if (i < s.wordEnd - 1 && gapBreaks.has(i)) parts.push("\n[...]\n");
    }
    return parts.join(" ");
  };
  const narrowedTranscript = finalSpans.map(spanPromptText).join("\n[...]\n");
  const narrowedWordCount = finalSpans.reduce((n, s) => n + s.text.split(/\s+/).length, 0);

  // LLM call with narrowed context
  const model = "claude-sonnet-4-6";
  const start = Date.now();
  const { thinking, text, cached } = await cachedCreate({
    model,
    max_tokens: 16000,
    thinking: { type: "enabled", budget_tokens: 10000 },
    temperature: 1, // required with extended thinking, but cache makes it deterministic
    system: SYSTEM,
    messages: [
      { role: "user", content: EXAMPLE_USER },
      { role: "assistant", content: EXAMPLE_RESPONSE },
      { role: "user", content: RETAKE_EXAMPLE_USER },
      { role: "assistant", content: RETAKE_EXAMPLE_RESPONSE },
      { role: "user", content: NONE_EXAMPLE_USER },
      { role: "assistant", content: NONE_EXAMPLE_RESPONSE },
      { role: "user", content: CLEANUP_EXAMPLE_USER },
      { role: "assistant", content: CLEANUP_EXAMPLE_RESPONSE },
      {
        role: "user",
        content: `Draft:\n${draftText}\n\nTranscript (${narrowedWordCount} words, best-matching sections from ${allWords.length}-word recording):\n${narrowedTranscript}`,
      },
    ],
  });
  const durationMs = Date.now() - start;

  logCall(
    draftText,
    `[narrowed: ${narrowedWordCount}w from ${allWords.length}w, top=${topScore.toFixed(3)}]\n${narrowedTranscript}`,
    SYSTEM,
    thinking,
    text,
    model,
    durationMs,
  );

  const passages = parseResultYaml(text);
  noteLLMCacheHit(cached);
  if (passages === null) {
    return { passages: null, reason: "llm-none" };
  }
  return { passages, path: "llm" };
}

// ─── Tier helpers: text → timestamps ────────────────────────────────────────
//
// Below this line: tier helpers that turn draft text + an alignment slice
// into a MatchResult. Strategies in `match-cascade.ts` wrap these; the
// cascade orchestrator (`locateOne`) drives the order.

/**
 * Normalize a word for fuzzy comparison: lowercase, strip punctuation
 * except apostrophes.
 */
export function normalizeWord(w: string): string {
  return (w || "").toLowerCase().replace(/[^a-z0-9']/g, "");
}

/**
 * Hyphens (and en/em dashes) are WORD BOUNDARIES on both sides of matching.
 * The STT glues compounds into one token ("best-known", "tic-tac-toe") while
 * drafts write the words separately — normalizeWord's strip would yield
 * "bestknown", unmatchable word-by-word (observed: "perhaps the best known"
 * matcher NONE against the transcript's "best-known"). The dump/audit tokenizers already
 * split on hyphens; this brings the build-side draft text in line. The
 * alignment-word side splits in build-composition's matching corpus.
 */
export function splitHyphens(text: string): string {
  return text.replace(/[-–—]+/g, " ");
}

/**
 * Score how well two words match (0-1).
 * Exact = 1, prefix/suffix = 0.8, edit-distance based otherwise.
 */
export function wordSimilarity(a: string, b: string): number {
  a = normalizeWord(a);
  b = normalizeWord(b);
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.startsWith(b) || b.startsWith(a)) return 0.8;
  if (Math.abs(a.length - b.length) > 3) return 0;
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 0;
  let dist = 0;
  for (let i = 0; i < maxLen; i++) {
    if (a[i] !== b[i]) dist++;
  }
  return Math.max(0, 1 - dist / maxLen);
}

/**
 * Normalize a passage to its space-joined alphanumeric form for substring
 * search, and return both the joined string and the per-word array. Returns
 * null when the passage normalizes to empty.
 */
function normalizePassage(passage: string): { passageNorm: string; pWords: string[] } | null {
  const pWords = passage.split(/\s+/).map(normalizeWord).filter(Boolean);
  if (pWords.length === 0) return null;
  return { passageNorm: pWords.join(" "), pWords };
}

/**
 * Phase 1 — verbatim substring search inside the alignment.
 *
 * Builds normalized strings (case + punctuation insensitive, apostrophes
 * preserved) for both passage and alignment, then `indexOf` to find
 * occurrences. With `preferredTime`, scans all occurrences and picks the one
 * whose audio start-time is closest. Without, returns the first occurrence.
 *
 * Returns null if the passage isn't found verbatim.
 */
export function findExactSubstring(
  passage: string,
  alignment: AlignmentWord[],
  preferredTime?: AudioTime,
  gapOccupied?: GapOccupancy,
): MatchResult | null {
  if (!passage || alignment.length === 0) return null;
  const norm = normalizePassage(passage);
  if (!norm) return null;
  const { passageNorm } = norm;

  const normWords = alignment.map((w) => normalizeWord(w.word));
  const joined = normWords.join(" ");

  const occurrences: { startWordIdx: number; endWordIdx: number; startTime: number }[] = [];
  let scanFrom = 0;
  while (true) {
    const pos = joined.indexOf(passageNorm, scanFrom);
    if (pos < 0) break;
    const startWordIdx = pos === 0 ? 0 : joined.substring(0, pos).split(" ").length - 1;
    const matchedStr = joined.substring(pos, pos + passageNorm.length);
    const endWordIdx = startWordIdx + matchedStr.split(" ").length - 1;
    // Textually contiguous ≠ temporally contiguous (speaker-filtered corpus):
    // skip occurrences that stitch words across a real-time gap. A later
    // occurrence may be tight, so keep scanning.
    if (!hasInternalGap(alignment, startWordIdx, endWordIdx, gapOccupied)) {
      occurrences.push({
        startWordIdx,
        endWordIdx,
        startTime: alignment[startWordIdx].startTime,
      });
      if (preferredTime === undefined) break;
    }
    scanFrom = pos + 1;
  }

  if (occurrences.length === 0) return null;

  let chosen = occurrences[0];
  if (preferredTime !== undefined && occurrences.length > 1) {
    chosen = occurrences.reduce((best, occ) =>
      Math.abs(occ.startTime - preferredTime) < Math.abs(best.startTime - preferredTime) ? occ : best,
    );
  }

  return {
    startTime: asAudioTime(alignment[chosen.startWordIdx].startTime),
    endTime: asAudioTime(alignment[chosen.endWordIdx].endTime),
    confidence: asConfidence(1.0),
  };
}

/**
 * Phase 2 — Smith-Waterman fuzzy local alignment with pointer-matrix
 * traceback for precise boundaries.
 *
 * Handles contractions ("it's" vs "it is"), missing/extra fillers ("uh",
 * "you know"), and minor STT noise. Word similarity: exact = 1.0,
 * apostrophe-strip-equal = 0.9, prefix-match = 0.7, otherwise 0.
 *
 * Pointer encoding: 0 = stop, 1 = diag (match), 2 = up (extra alignment
 * word — gap in passage), 3 = left (passage word with no alignment match).
 *
 * Returns null when best confidence falls below 0.5.
 */
export function smithWatermanFuzzy(
  passage: string,
  alignment: AlignmentWord[],
  gapOccupied?: GapOccupancy,
): MatchResult | null {
  if (!passage || alignment.length === 0) return null;
  const norm = normalizePassage(passage);
  if (!norm) return null;
  const { pWords } = norm;

  const normWords = alignment.map((w) => normalizeWord(w.word));
  const n = normWords.length;
  const m = pWords.length;

  const wsim = (a: string, b: string): number => {
    if (a === b) return 1;
    if (a.replace(/'/g, "") === b.replace(/'/g, "")) return 0.9;
    if (a.length >= 2 && b.length >= 2 && (a.startsWith(b) || b.startsWith(a))) return 0.7;
    return 0;
  };

  const MATCH_SCORE = 2;
  const MISMATCH_PENALTY = -2;
  const GAP_PENALTY = -1;

  const ptr = new Uint8Array((n + 1) * (m + 1));
  let bestCell = { score: 0, ai: 0, pj: 0 };
  let prev = new Float32Array(m + 1);
  let curr = new Float32Array(m + 1);

  for (let i = 1; i <= n; i++) {
    curr.fill(0);
    const aw = normWords[i - 1];

    for (let j = 1; j <= m; j++) {
      const sim = wsim(aw, pWords[j - 1]);
      const matchScore = prev[j - 1] + (sim > 0 ? MATCH_SCORE * sim : MISMATCH_PENALTY);
      const gapAlign = curr[j - 1] + GAP_PENALTY;
      const gapPassage = prev[j] + GAP_PENALTY;

      const best = Math.max(0, matchScore, gapAlign, gapPassage);
      curr[j] = best;

      let p: number;
      if (best <= 0) p = 0;
      else if (best === matchScore) p = 1;
      else if (best === gapPassage) p = 2;
      else p = 3;
      ptr[i * (m + 1) + j] = p;

      if (best > bestCell.score) {
        bestCell = { score: best, ai: i, pj: j };
      }
    }

    [prev, curr] = [curr, prev];
  }

  const maxPossible = m * MATCH_SCORE;
  const confidence = Math.min(1, bestCell.score / maxPossible);
  if (confidence < 0.5) return null;

  const endWordIdx = bestCell.ai - 1;

  // Traceback: walk pointers backward to find the first diag (match) cell.
  let startWordIdx = endWordIdx;
  let ti = bestCell.ai;
  let tj = bestCell.pj;
  while (ti > 0 && tj > 0) {
    const p = ptr[ti * (m + 1) + tj];
    if (p === 0) break;
    if (p === 1) {
      startWordIdx = ti - 1;
      ti--;
      tj--;
    } else if (p === 2) {
      ti--;
    } else {
      tj--;
    }
  }

  // Same temporal-contiguity rule as findExactSubstring: a fuzzy match that
  // stitches words across a real-time gap is not a placeable utterance.
  if (hasInternalGap(alignment, startWordIdx, endWordIdx, gapOccupied)) return null;

  return {
    startTime: asAudioTime(alignment[startWordIdx].startTime),
    endTime: asAudioTime(alignment[endWordIdx].endTime),
    confidence: asConfidence(confidence),
  };
}

/**
 * Convert a verbatim passage into a MatchResult: try exact substring first
 * (confidence 1.0), then Smith-Waterman fuzzy (confidence ≥ 0.5). With
 * `preferredTime`, exact-match disambiguates multi-occurrences by audio-time
 * proximity. SW fuzzy doesn't use the hint — it operates on the alignment
 * passed in, which callers (e.g. Tier 0) typically pre-slice.
 */
export function passageToTimestamps(
  passage: string,
  alignment: SpeakerAlignment,
  preferredTime?: AudioTime,
  gapOccupied?: GapOccupancy,
): MatchResult | null {
  return (
    findExactSubstring(passage, alignment, preferredTime, gapOccupied) ??
    smithWatermanFuzzy(passage, alignment, gapOccupied)
  );
}

/**
 * Tier 0 — localized verbatim "next-line" shortcut.
 *
 * Slice alignment to `[priorEnd, priorEnd + 60s]` and search for the draft
 * text in that window. Window starts strictly at priorEnd, so SW fuzzy can't
 * lock onto an earlier local optimum (the "backward-wrap" wrong-occurrence
 * mode, seen three times in one interview). Verbatim substring is preferred
 * (confidence 1.0); fuzzy admitted at threshold 0.95 to absorb STT noise /
 * contractions / fillers. Below 0.95 falls through to later tiers.
 */
export const NEXT_LINE_WINDOW_SECONDS = 60;
export const NEXT_LINE_FUZZY_THRESHOLD = 0.95;

export function tryNextLineMatch(
  matchText: string,
  alignment: SpeakerAlignment,
  priorEnd: AudioTime | undefined,
): MatchResult | null {
  if (priorEnd === undefined) return null;
  const windowEnd = priorEnd + NEXT_LINE_WINDOW_SECONDS;
  const sliced = alignment.filter((w) => w.startTime >= priorEnd && w.startTime < windowEnd) as SpeakerAlignment;
  if (sliced.length === 0) return null;

  const result = passageToTimestamps(matchText, sliced);
  if (!result || result.confidence < NEXT_LINE_FUZZY_THRESHOLD) return null;
  return result;
}



/**
 * Immediate-retake preference for recorded narration. A narrator who says a line, then says the
 * same words again right away, means the second one ("last complete take wins"). The exact tier's
 * time-proximity disambiguation picks the copy nearest the previous clip — i.e. the FIRST of a
 * back-to-back pair — so after matching, hop forward while the same normalized words start again
 * within `windowSec` of the current copy's end. Single-passage matches only; returns the input
 * unchanged when there is no immediate retake. Also trims a restart inside the match (see below).
 * `hop: false` keeps the trim but never moves to a later take — for a `{@t}`-anchored line, whose
 * anchor already says which take it is (`descript pin`).
 */
export function preferImmediateRetake(
  match: MatchResult,
  alignment: AlignmentWord[],
  windowSec = 6,
  opts?: { hop?: boolean },
): MatchResult {
  if (match.llmSegments && match.llmSegments.length > 1) return match;
  const norm = alignment.map((w) => normalizeWord(w.word));
  const idx = alignment.findIndex((w) => w.startTime >= match.startTime - 0.02);
  if (idx < 0) return match;
  let end = idx;
  while (end < alignment.length && alignment[end].endTime <= match.endTime + 0.02) end++;
  // Restart INSIDE the match ("then she wants to change standup — currently the team don't — then
  // she wants to change standup, typing in…"): the fuzzy tier spans both, and assembly plays the
  // abandoned start. If the match's opening words recur within `windowSec` inside the span, start there.
  const P = 4;
  if (end - idx > 2 * P) {
    const head = norm.slice(idx, idx + P).join(" ");
    let restart = idx;
    for (let j = idx + P; j + P <= end && alignment[j].startTime - alignment[idx].startTime <= windowSec * 2; j++) {
      if (norm.slice(j, j + P).join(" ") === head) restart = j;
    }
    if (restart !== idx) {
      const startTime = alignment[restart].startTime as AudioTime;
      return { ...match, startTime, llmSegments: match.llmSegments?.length === 1 ? [{ ...match.llmSegments[0], startTime }] : match.llmSegments };
    }
  }
  const n = end - idx;
  if (n < 3 || opts?.hop === false) return match;
  // Compare with word breaks removed: the transcriber splits words differently across takes
  // ("stand up" in one, "standup" in the next).
  const key = norm.slice(idx, end).join("");
  /** End index (exclusive) of a run starting at j whose joined words equal `key`, else -1. */
  const runAt = (j: number): number => {
    let acc = "";
    for (let k = j; k < alignment.length; k++) {
      acc += norm[k];
      if (acc === key) return k + 1;
      if (acc.length >= key.length || !key.startsWith(acc)) return -1;
    }
    return -1;
  };
  let cur = { start: idx, end };
  for (;;) {
    const curEndTime = alignment[cur.end - 1].endTime;
    let next = -1;
    let nextEnd = -1;
    for (let j = cur.end; j < alignment.length && alignment[j].startTime - curEndTime <= windowSec; j++) {
      const e = runAt(j);
      if (e > 0) { next = j; nextEnd = e; break; }
    }
    if (next < 0) break;
    cur = { start: next, end: nextEnd };
  }
  if (cur.start === idx) return match;
  const startTime = alignment[cur.start].startTime as AudioTime;
  const endTime = alignment[cur.end - 1].endTime as AudioTime;
  return {
    ...match,
    startTime,
    endTime,
    llmSegments: match.llmSegments ? [{ startTime, endTime }] : undefined,
  };
}
