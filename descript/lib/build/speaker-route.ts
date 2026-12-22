/**
 * speaker-route.ts — which recording each draft speaker's lines are looked for in.
 *
 * In: the project's sequences, tracks and voices, the draft's segments, and `--speakers`. Out: a
 * `SpeakerRoute` per draft speaker (`speakerKey`). With `--speakers` nothing leaves the machine;
 * without it the speakers' lines are compared with the tape by embedding (a network call).
 *
 * Knows nothing of where a line is on the tape, or of clips.
 */

import { cosineSim, embedTexts } from "../embed-utils.js";
import { isQuote, speakerKey, type ScriptSegment } from "../script.js";
import { asSpeakerId } from "../types.js";
import type {
  AlignmentChunk,
  AlignmentWord,
  ResolvedSequence,
  ResolvedTrack,
  ResolvedVoiceMap,
  SpeakerId,
  SpeakerRoute,
} from "../types.js";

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
    if (seg.type === "speech" && seg.text.length >= 30) {
      const key = speakerKey(seg);
      if (!speakerSegments.has(key)) speakerSegments.set(key, []);
      speakerSegments.get(key)!.push(seg.text);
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
      if (!isQuote(seg)) continue;
      const key = speakerKey(seg);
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
