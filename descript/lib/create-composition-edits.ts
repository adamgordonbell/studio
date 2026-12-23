/**
 * create-composition-edits.ts — Compute store-layer edits for creating a composition.
 *
 * Bridge between create-composition logic and the store Edit pattern.
 * Does NOT mutate the project — returns Edit[] for applyEdits to apply.
 */

import { asRef } from "./clock-types.js";
import type { ResolvedProject, ResolvedSequence, ResolvedTrack } from "./types.js";
import type { Edit } from "./store/types.js";
import { renderFormattedWords } from "./text/formatted-word.js";

export interface CreateCompositionStats {
  sequenceName: string;
  compositionName: string;
  duration: number;
  created: boolean;
}

export function computeCreateCompositionEdits(
  project: ResolvedProject,
  options: { sequenceName?: string; compositionName?: string; text?: string },
): { edits: Edit[]; stats: CreateCompositionStats } {
  const sequences = project.sequences;

  // Resolve which sequence to use (same logic as createCompositionFromSequence)
  let sequence: ResolvedSequence;
  if (sequences.length === 0) {
    throw new Error("No sequences found in project");
  } else if (options.sequenceName) {
    const query = options.sequenceName.toLowerCase();
    const idx = parseInt(query, 10);
    if (!isNaN(idx) && idx >= 0 && idx < sequences.length) {
      sequence = sequences[idx];
    } else {
      const match = sequences.find(
        (s) => s.transcript.name?.toLowerCase() === query,
      ) || sequences.find(
        (s) => s.transcript.name?.toLowerCase().includes(query),
      );
      if (!match) {
        const names = sequences.map((s, i) => `  ${i}. ${s.transcript.name || "unnamed"}`).join("\n");
        throw new Error(`No sequence matching "${options.sequenceName}". Available:\n${names}`);
      }
      sequence = match;
    }
  } else if (sequences.length === 1) {
    sequence = sequences[0];
  } else {
    const names = sequences.map((s, i) => `  ${i}. ${s.transcript.name || "unnamed"}`).join("\n");
    throw new Error(`Multiple sequences found. Use --sequence to pick one:\n${names}`);
  }

  const seqName = sequence.transcript.name || "unnamed";
  const duration = sequence.mediaRef.audio?.duration ?? 0;
  const compositionName = options.compositionName || seqName;

  const stats: CreateCompositionStats = {
    sequenceName: seqName,
    compositionName,
    duration,
    created: false,
  };

  // Detect duplicate-audio tracks (same recording, different cameras)
  const primaryTrack = findPrimaryTrack(sequence);

  // Pull transcript text from pre-computed formattedWords
  let transcriptText: string;
  if (options.text) {
    transcriptText = options.text;
  } else {
    if (primaryTrack) {
      console.log(`   Using single-track transcript: "${primaryTrack.transcript.name}" (duplicate audio detected)`);
    }
    const words = primaryTrack?.formattedWords ?? sequence.formattedWords;
    transcriptText = words.length > 0 ? renderFormattedWords(words) : "\n";
  }

  // When using a primary track (duplicate audio), reference its mediaRefId
  const mediaRefId = primaryTrack?.mediaRef.id ?? sequence.mediaRef.id;

  const edits: Edit[] = [
    {
      type: "addComposition",
      name: compositionName,
      specs: [
        {
          mediaRefId,
          offset: asRef(0),
          duration,
          text: transcriptText,
        },
      ],
      registerInFolder: true,
      addCardBoundary: true,
    },
  ];

  stats.created = true;
  return { edits, stats };
}

// ─── Duplicate track detection ──────────────────────────────────────────────

function firstWords(track: ResolvedTrack, n: number): string {
  const taus = track.transcript.timeline?.superTau?.taus || [];
  const text = taus.map((t) => t.text?.string || "").join("");
  return text.replace(/\s+/g, " ").trim().split(" ").slice(0, n).join(" ").toLowerCase();
}

function findPrimaryTrack(sequence: ResolvedSequence): ResolvedTrack | null {
  const tracks = sequence.tracks;
  if (tracks.length <= 1) return null;

  const sampleSize = 20;
  const firstTrackWords = firstWords(tracks[0], sampleSize);
  if (!firstTrackWords) return null;

  const allMatch = tracks.every((t) => firstWords(t, sampleSize) === firstTrackWords);
  return allMatch ? tracks[0] : null;
}
