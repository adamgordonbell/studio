/**
 * llm-match.ts — the LLM tier: find a draft line on the tape by what it says, not its words.
 *
 * Off unless the build is asked for it (`--llm-match`), because it costs a call per line. This
 * file is everything the tier needs and nothing else knows: the API client and its key, the
 * prompt, the embedding pre-filter that narrows the transcript to ~400-600 words, the response
 * cache and the debug log. The matcher sees one function, `findPassagesByLlm`, through the
 * `FindPassages` type in match-cascade.ts.
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import Anthropic from "@anthropic-ai/sdk";
import { loadStudioEnv } from "../env.js";
import { embedTexts, cosineSim, hashText, getLLMCache } from "../embed-utils.js";
import { findUniqueSubstringMatch } from "./match-quote.js";
import type { FindPassages } from "./match-cascade.js";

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
// The build (cli/plan-build.ts) drains it via `flushLLMCacheStats()`.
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
 * The LLM tier: the build's `FindPassages` when `--llm-match` asks for it.
 *
 * A verbatim line said once is answered without a call. Otherwise route the draft
 * to a store whose chunk size matches its length (short/medium/long) and do
 * a single cosine top-K pass with a per-store threshold. Retrieved chunks
 * are padded with surrounding context before being sent to the LLM, so a
 * short retrieval still gives the model enough context to verify the match.
 *
 * `gapBreaks` are rendered as [...] breaks in the LLM prompt ONLY; embedding chunks and
 * substring index math stay on the plain text so word indices keep lining up.
 */
export const findPassagesByLlm: FindPassages = async (draftText, { transcript, gapBreaks }) => {
  const allWords = transcript.split(/\s+/);

  // ── Substring fast path ──
  // Unique verbatim match anywhere: highest-confidence shortcut. Catches
  // pull-quotes the human copied verbatim from the transcript. (In the cascade
  // uniqueSubstring already ran on the same input; the pre-warm asks about every line.)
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
    return { passages: [uniqueMatch] };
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
  return { passages };
};
