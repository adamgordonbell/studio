/**
 * extract-edits.ts — what a Descript composition plays of one source, as keep ranges.
 *
 * A keep is a stretch of the source, in ms. The list says neither which source it is on nor when a
 * keep plays, so it is made for one source at a time (composition-source.ts has a composition's sources).
 */

import { compPlaces, isActiveAudioTau, type ActiveAudioTau } from "./coordinate-clock.js";
import type { ResolvedComposition, Tau } from "./types.js";

export interface KeepRange {
  sourceStartMs: number;
  sourceEndMs: number;
  /** when it starts in the composition */
  compStartMs: number;
}

/** The clips a keep list is made of, and when each plays. A spacer is not one: it has an audio segment, but its
 *  offset 0 is no place in a recording. A keep list has no way to say silence, so an inserted pause is not in it.
 *  A muted clip is one: its picture plays. */
export const keptClips = (composition: Pick<ResolvedComposition, "taus">): { tau: ActiveAudioTau; atMs: number }[] =>
  compPlaces<Tau>(composition.taus).flatMap(({ tau, start }) => (isActiveAudioTau(tau) && tau.audioSegment.duration > 0 ? [{ tau, atMs: Math.round(start * 1000) }] : []));

/** Rounding can put a clip's start this far before the end of the clip it carries on from. */
const ROUNDING_MS = 2;

/**
 * What the composition plays of the media in `refs`, in composition order. A clip that carries on from the one
 * before it is the same keep. One that goes back, even by a word, is a keep of its own: that stretch plays twice.
 */
export function extractKeeps(composition: Pick<ResolvedComposition, "taus">, refs: ReadonlySet<string>): KeepRange[] {
  const keeps: KeepRange[] = [];
  let last = -1; // the clip the last keep ends with
  keptClips(composition).forEach(({ tau: { audioSegment: seg }, atMs }, i) => {
    if (!refs.has(seg.mediaRefId ?? "")) return;
    const sourceStartMs = Math.round(seg.offset * 1000);
    const sourceEndMs = Math.round((seg.offset + seg.duration) * 1000);
    const prev = keeps.at(-1);
    const back = prev ? prev.sourceEndMs - sourceStartMs : -1;
    // clips of another source between them: two keeps, each with its own place in the composition
    if (prev && last === i - 1 && back >= 0 && back <= ROUNDING_MS && sourceEndMs >= prev.sourceEndMs) prev.sourceEndMs = sourceEndMs;
    else keeps.push({ sourceStartMs, sourceEndMs, compStartMs: atMs });
    last = i;
  });
  return keeps;
}

/** How long a cut plays. */
export const keptSeconds = (keeps: readonly KeepRange[]): number => keeps.reduce((sum, k) => sum + (k.sourceEndMs - k.sourceStartMs), 0) / 1000;

/** The file a track's keep list is written to. */
export const editsFileName = (track: string): string => `${track.replace(/[^a-zA-Z0-9._-]/g, "-")}.edits.msm`;

export interface EditsMeta {
  description?: string;
  syncedAt?: string;
  compositionName?: string;
  /** say after each keep when it plays, for a list that is one of several */
  positions?: boolean;
}

/**
 * Format keep ranges as `.edits.msm` file content.
 *
 * The output starts with the required `# edits: keeps` header
 * and lists one `sourceStartMs-sourceEndMs` per line.
 * An optional metadata object adds comment lines (description, sync timestamp).
 */
export function formatEditsFile(
  keeps: KeepRange[],
  metadata?: EditsMeta,
): string {
  const lines: string[] = [];

  lines.push("# edits: keeps");

  if (metadata?.description) {
    lines.push(`# ${metadata.description}`);
  }
  lines.push("# Format: sourceStartMs-sourceEndMs");
  lines.push("# Composition time is derived: keeps play back-to-back in listed order");
  if (metadata?.positions) {
    lines.push("# One of several sources: `# at` is when, in ms, the composition plays the keep. Other sources play between them");
  }
  if (metadata?.compositionName) {
    lines.push(`# Synced from Descript composition "${metadata.compositionName}" at ${metadata?.syncedAt ?? new Date().toISOString()}`);
  }
  lines.push("");

  for (const keep of keeps) {
    lines.push(`${keep.sourceStartMs}-${keep.sourceEndMs}${metadata?.positions ? ` # at ${keep.compStartMs}` : ""}`);
  }

  lines.push("");
  return lines.join("\n");
}
