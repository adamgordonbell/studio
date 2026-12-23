/**
 * speaker-route.ts — which recording each draft speaker's lines are looked for in.
 *
 * In: the project's sequences, tracks and voices, the draft's segments, and `--speakers`. Out: a
 * `SpeakerRoute` per draft speaker (`speakerKey`). With `--speakers` nothing leaves the machine;
 * without it the speakers' lines are compared with the tape by embedding (a network call).
 *
 * Knows nothing of where a line is on the tape, or of clips.
 */

import type { RefT } from "../clock-types.js";
import { cosineSim, embedTexts } from "../embed-utils.js";
import { isQuote, speakerKey, type ScriptSegment } from "../script.js";
import { asSpeakerId } from "../types.js";
import type { AlignmentChunk, AlignmentWord, ResolvedSequence, ResolvedTrack, ResolvedVoiceMap, SpeakerRoute } from "../types.js";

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
export function chunkAlignment(words: AlignmentWord<RefT>[]): AlignmentChunk[] {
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

const SAMPLES_PER_SPEAKER = 8;
const MAPPING_CONFIDENCE_THRESHOLD = 0.5;

/** A speaker of a recording a draft speaker could be: a route before anyone is given it. */
type Candidate = Omit<SpeakerRoute, "confidence" | "compositionText">;
type Routes = Map<string, SpeakerRoute>;

/**
 * Which recording each draft speaker's lines are looked for in, by `speakerKey` (the narrator
 * included). With `--speakers` the names given decide and nobody else is mapped; without it the
 * speakers' lines are compared with the tape, and a speaker that leaves unmapped goes by voice name.
 */
export async function discoverSpeakerMapping(
  sequences: ResolvedSequence[],
  tracks: ResolvedTrack[],
  segments: ScriptSegment[],
  voiceMap?: ResolvedVoiceMap,
  speakerOverrides?: Map<string, string>,
): Promise<Routes> {
  const candidates = routeCandidates(sequences, tracks);
  if (candidates.length === 0) throw new Error("No tracks with alignment data found");
  if (speakerOverrides && speakerOverrides.size > 0 && voiceMap) return routesByOverride(candidates, voiceMap, speakerOverrides);
  const routes = await routesByEmbedding(candidates, sampleLines(segments));
  if (voiceMap) addRoutesByVoiceName(routes, voiceMap, segments);
  return routes;
}

/**
 * Each speaker of each sequence, its times native to the combined mediaRef; with no sequence, each
 * track.
 */
function routeCandidates(sequences: ResolvedSequence[], tracks: ResolvedTrack[]): Candidate[] {
  if (sequences.length === 0) {
    return tracks.map((track) => ({
      sequenceName: track.scene.name || "unnamed",
      mediaRefId: track.mediaRef.id,
      alignment: track.alignment,
      chunks: chunkAlignment(track.alignment),
    }));
  }
  const candidates: Candidate[] = [];
  for (const sequence of sequences) {
    const { alignment } = sequence;
    const mediaRefId = sequence.mediaRef.id;
    const allChunks = chunkAlignment(alignment);
    console.log(
      `   Sequence: "${sequence.transcript.name}" (mediaRefId=${mediaRefId.substring(0, 8)}, ${sequence.tracks.length} tracks, ${alignment.length} words, ${allChunks.length} chunks)`,
    );
    const chunksBySpeaker = new Map<string, AlignmentChunk[]>();
    for (const chunk of allChunks) {
      const sid = chunk.speakerId || "unknown";
      if (!chunksBySpeaker.has(sid)) chunksBySpeaker.set(sid, []);
      chunksBySpeaker.get(sid)!.push(chunk);
    }
    for (const [speakerId, chunks] of chunksBySpeaker) {
      candidates.push({ sequenceName: speakerId.substring(0, 8), mediaRefId, alignment, chunks, speakerId: asSpeakerId(speakerId) });
    }
  }
  return candidates;
}

/** Voice name (lower case) → the speaker id the alignment's words carry: `speakerId`, else the voice's own id. */
function speakerIdsByName(voiceMap: ResolvedVoiceMap): Map<string, string> {
  return new Map(voiceMap.voices.filter((v) => v.name).map((v) => [v.name.toLowerCase(), v.speakerId || v.id]));
}

/** `--speakers`: each draft speaker is the voice it was given. One that can't be found is said and left
 *  out; one in more than one sequence is looked for in the last of them, which is said too. */
function routesByOverride(candidates: Candidate[], voiceMap: ResolvedVoiceMap, overrides: Map<string, string>): Routes {
  const idByName = speakerIdsByName(voiceMap);
  const routes: Routes = new Map();
  for (const [draftSpeaker, voiceName] of overrides) {
    const speakerId = idByName.get(voiceName.toLowerCase());
    if (!speakerId) {
      console.log(`   WARN: --speakers "${draftSpeaker}:${voiceName}" — no voice named "${voiceName}"`);
      continue;
    }
    const found = candidates.filter((c) => c.speakerId === speakerId);
    const cand = found.at(-1);
    if (!cand) {
      console.log(`   WARN: --speakers "${draftSpeaker}:${voiceName}" — voice found but no candidate for speakerId`);
      continue;
    }
    if (found.length > 1) {
      const wordsIn = (c: Candidate) => `${c.mediaRefId.substring(0, 8)} (${c.alignment.filter((w) => w.speaker?.speakerId === speakerId).length} words)`;
      console.log(`   WARN: "${voiceName}" talks in ${found.length} sequences: ${found.map(wordsIn).join(", ")}. The lines of "${draftSpeaker}" are looked for in the last only`);
    }
    routes.set(draftSpeaker, { ...cand, confidence: 1.0 });
    console.log(`   [OVERRIDE] "${draftSpeaker}" -> "${cand.sequenceName}" (voice: "${voiceName}")`);
  }
  return routes;
}

/** Why a build may not go on with these routes: a quoted speaker whose lines are like nobody's on the tape
 *  was given the least unlike recording, and what is found there is somebody else. Not the narrator: a
 *  narration not recorded yet is like nothing on the tape, and its lines go in as text. */
export function unsureRoutes(routes: ReadonlyMap<string, SpeakerRoute>, segments: readonly ScriptSegment[]): string | null {
  const quoted = new Set<string>(segments.filter(isQuote).map(speakerKey));
  const unsure = [...routes].filter(([speaker, r]) => quoted.has(speaker) && r.confidence < MAPPING_CONFIDENCE_THRESHOLD);
  if (unsure.length === 0) return null;
  const guesses = unsure.map(([speaker, r]) => `"${speaker}" (best guess "${r.sequenceName}", likeness ${r.confidence.toFixed(2)})`);
  return `the draft's lines of ${guesses.join(", ")} are like nobody's in the recording. Say whose voice each speaker is: --speakers "${unsure.map(([s]) => `${s}:<voice>`).join(",")}"`;
}

/** Up to SAMPLES_PER_SPEAKER lines of each draft speaker, spread over the draft; short lines say too little. */
function sampleLines(segments: ScriptSegment[]): Map<string, string[]> {
  const lines = new Map<string, string[]>();
  for (const seg of segments) {
    if (seg.type !== "speech" || seg.text.length < 30) continue;
    const key = speakerKey(seg);
    if (!lines.has(key)) lines.set(key, []);
    lines.get(key)!.push(seg.text);
  }
  const samples = new Map<string, string[]>();
  for (const [speaker, texts] of lines) {
    const step = Math.max(1, Math.floor(texts.length / SAMPLES_PER_SPEAKER));
    samples.set(speaker, texts.filter((_, i) => i % step === 0).slice(0, SAMPLES_PER_SPEAKER));
  }
  return samples;
}

/** Each sampled speaker goes to the candidate whose chunks are closest to its lines. A network call. */
async function routesByEmbedding(candidates: Candidate[], samples: Map<string, string[]>): Promise<Routes> {
  const sampleTexts = [...samples.values()].flat();
  const chunkTexts = candidates.flatMap((c) => c.chunks.map((chunk) => chunk.text));
  console.log(`   Mapping: ${samples.size} speakers x ${candidates.length} candidates`);
  console.log(`   Embedding ${sampleTexts.length} samples + ${chunkTexts.length} chunks...`);
  const embeddings = await embedTexts([...sampleTexts, ...chunkTexts]);
  let at = 0;
  const take = (n: number) => embeddings.slice(at, (at += n));
  const bySpeaker = [...samples].map(([speaker, texts]) => ({ speaker, lines: take(texts.length) }));
  const byCandidate = candidates.map((cand) => ({ cand, chunks: take(cand.chunks.length) }));

  const routes: Routes = new Map();
  for (const { speaker, lines } of bySpeaker) {
    const scores = byCandidate
      .map(({ cand, chunks }) => {
        // each line's best chunk, averaged
        let total = 0;
        for (const line of lines) {
          let best = -1;
          for (const chunk of chunks) {
            const sim = cosineSim(line, chunk);
            if (sim > best) best = sim;
          }
          total += best;
        }
        return { cand, avgSim: total / lines.length };
      })
      .sort((a, b) => b.avgSim - a.avgSim);
    const [best, second] = scores;
    const margin = second ? best.avgSim - second.avgSim : best.avgSim;
    routes.set(speaker, { ...best.cand, confidence: best.avgSim });
    const tag = best.avgSim >= MAPPING_CONFIDENCE_THRESHOLD ? "OK" : "LOW";
    const allScores = scores.map((s) => `${s.cand.sequenceName}: ${s.avgSim.toFixed(3)}`).join(", ");
    console.log(
      `   [${tag}] "${speaker}" -> "${best.cand.sequenceName}" (${best.avgSim.toFixed(3)}, margin: ${margin.toFixed(3)})  [${allScores}]`,
    );
  }
  return routes;
}

/**
 * A speaker with only short quotes was not sampled, so the embedding left it out. When its name is a
 * voice already mapped under another speaker ("host" when the narrator claimed the host's voice), it
 * shares that route.
 */
function addRoutesByVoiceName(routes: Routes, voiceMap: ResolvedVoiceMap, segments: ScriptSegment[]): void {
  const bySpeakerId = new Map([...routes.values()].filter((r) => r.speakerId).map((r) => [r.speakerId as string, r]));
  const idByName = speakerIdsByName(voiceMap);
  for (const seg of segments) {
    if (!isQuote(seg)) continue;
    const speaker = speakerKey(seg);
    const route = bySpeakerId.get(idByName.get(speaker) ?? "");
    if (routes.has(speaker) || !route) continue;
    routes.set(speaker, { ...route, confidence: 1 });
    console.log(`   [NAME] "${speaker}" -> "${route.sequenceName}" (voice name match, no samples)`);
  }
}
