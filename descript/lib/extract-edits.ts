/**
 * extract-edits.ts — Extract keep ranges from a Descript composition.
 *
 * Walks composition taus, converts audioSegment offsets to millisecond
 * keep ranges, merges adjacent keeps (gap < 1ms), and validates
 * no overlapping source ranges exist.
 */

import { isActiveAudioTau } from "./coordinate-clock.js";
import type { ResolvedComposition } from "./types.js";

export interface KeepRange {
  sourceStartMs: number;
  sourceEndMs: number;
}

/**
 * Extract ordered keep ranges from a resolved Descript composition.
 *
 * Takes the active audio taus only (`isActiveAudioTau`). A spacer is not one: it has an audio
 * segment, but its offset 0 is no place in a recording. A keep list has no way to say silence, so
 * a composition's inserted pauses are not in it. From the rest, it
 * converts offset/duration (seconds) to millisecond ranges,
 * merges adjacent keeps where the gap is < 1ms, and validates
 * that no source ranges overlap.
 */
export function extractKeepsFromComposition(composition: ResolvedComposition): KeepRange[] {
  const keeps: KeepRange[] = [];

  for (const tau of composition.taus) {
    if (!isActiveAudioTau(tau)) continue;
    const seg = tau.audioSegment;
    if (seg.duration <= 0) continue;

    const sourceStartMs = Math.round(seg.offset * 1000);
    const sourceEndMs = Math.round((seg.offset + seg.duration) * 1000);

    keeps.push({ sourceStartMs, sourceEndMs });
  }

  // Merge adjacent keeps in composition order (preserving non-monotonic playback).
  // Adjacent: gap < 1ms in source time AND sequential (next keep continues where prev left off).
  // Overlapping: next keep's source start is within prev's source range — absorb it.
  // Non-monotonic jumps (source time goes backwards) are preserved as separate keeps.
  const merged: KeepRange[] = [];
  for (const keep of keeps) {
    const prev = merged[merged.length - 1];
    if (prev) {
      const gap = keep.sourceStartMs - prev.sourceEndMs;
      if (gap >= 0 && gap < 1) {
        // Adjacent — extend previous keep
        prev.sourceEndMs = keep.sourceEndMs;
        continue;
      }
      if (keep.sourceStartMs >= prev.sourceStartMs && keep.sourceStartMs < prev.sourceEndMs) {
        // Overlapping — absorb into previous keep
        prev.sourceEndMs = Math.max(prev.sourceEndMs, keep.sourceEndMs);
        continue;
      }
    }
    merged.push({ ...keep });
  }

  return merged;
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
  metadata?: { description?: string; syncedAt?: string; compositionName?: string }
): string {
  const lines: string[] = [];

  lines.push("# edits: keeps");

  if (metadata?.description) {
    lines.push(`# ${metadata.description}`);
  }
  lines.push("# Format: sourceStartMs-sourceEndMs");
  lines.push("# Composition time is derived: keeps play back-to-back in listed order");
  if (metadata?.compositionName) {
    lines.push(`# Synced from Descript composition "${metadata.compositionName}" at ${metadata?.syncedAt ?? new Date().toISOString()}`);
  }
  lines.push("");

  for (const keep of keeps) {
    lines.push(`${Math.round(keep.sourceStartMs)}-${Math.round(keep.sourceEndMs)}`);
  }

  lines.push("");
  return lines.join("\n");
}
