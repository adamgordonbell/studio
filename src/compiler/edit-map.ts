/**
 * EditMap: maps between source time and composition time
 * for ordered keep ranges that may be non-monotonic in source time.
 *
 * Keep ranges are listed in composition order, so segments can be reordered
 * (e.g., play 60-80s first, then 10-30s). A `cuts=` drop list becomes one too (fromDrops).
 *
 * Pure logic, no I/O.
 */

import type { TranscriptCaption } from "./resolve.js";
import type { DropRange } from "./cuts.js";

export interface KeepRange {
  sourceStartMs: number;
  sourceEndMs: number;
  compositionStartMs: number;
  compositionEndMs: number;
}

export interface TimeMap {
  readonly keeps: KeepRange[];
  compositionDuration(): number;
  compositionToSource(compositionMs: number): number;
  sourceToComposition(sourceMs: number): number | null;
  applyToTranscript(captions: TranscriptCaption[]): TranscriptCaption[];
}

/** EditMap: time-mapping engine for ordered keep ranges. */
export class EditMap implements TimeMap {
  readonly keeps: KeepRange[];

  constructor(keeps: { sourceStartMs: number; sourceEndMs: number }[]) {
    let compositionCursor = 0;
    this.keeps = keeps.map((k) => {
      const dur = k.sourceEndMs - k.sourceStartMs;
      const range: KeepRange = {
        sourceStartMs: k.sourceStartMs,
        sourceEndMs: k.sourceEndMs,
        compositionStartMs: compositionCursor,
        compositionEndMs: compositionCursor + dur,
      };
      compositionCursor += dur;
      return range;
    });
  }

  static fromDrops(drops: DropRange[], sourceDurationMs: number): EditMap {
    // Build keep ranges from gaps between drops
    const sorted = [...drops].sort((a, b) => a.startMs - b.startMs);
    const keeps: { sourceStartMs: number; sourceEndMs: number }[] = [];
    let cursor = 0;
    for (const drop of sorted) {
      if (drop.startMs > cursor) {
        keeps.push({ sourceStartMs: cursor, sourceEndMs: drop.startMs });
      }
      cursor = Math.max(cursor, drop.endMs);
    }
    if (cursor < sourceDurationMs) {
      keeps.push({ sourceStartMs: cursor, sourceEndMs: sourceDurationMs });
    }
    return new EditMap(keeps);
  }

  /** Parse an edits file: lines of `startMs-endMs` with required `# edits: keeps` header. */
  static parseEditsFile(content: string): EditMap {
    const lines = content.split("\n");

    // Find first non-blank line and validate header
    const firstNonBlank = lines.find((l) => l.trim() !== "");
    if (!firstNonBlank?.trim().startsWith("# edits:")) {
      throw new Error("Missing '# edits: keeps' header — is this a .cuts file?");
    }

    const keeps: { sourceStartMs: number; sourceEndMs: number }[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const match = /^(\d+)-(\d+)$/.exec(trimmed);
      if (!match) {
        console.warn(`  Warning: ignoring invalid edits line: "${trimmed}"`);
        continue;
      }
      keeps.push({
        sourceStartMs: parseInt(match[1], 10),
        sourceEndMs: parseInt(match[2], 10),
      });
    }

    return new EditMap(keeps);
  }

  compositionDuration(): number {
    const last = this.keeps[this.keeps.length - 1];
    return last ? last.compositionEndMs : 0;
  }

  compositionToSource(compositionMs: number): number {
    for (const k of this.keeps) {
      if (compositionMs >= k.compositionStartMs && compositionMs < k.compositionEndMs) {
        return k.sourceStartMs + (compositionMs - k.compositionStartMs);
      }
    }
    const last = this.keeps[this.keeps.length - 1];
    if (last && compositionMs >= last.compositionEndMs) {
      return last.sourceEndMs;
    }
    return 0;
  }

  sourceToComposition(sourceMs: number): number | null {
    for (const k of this.keeps) {
      if (sourceMs >= k.sourceStartMs && sourceMs < k.sourceEndMs) {
        return k.compositionStartMs + (sourceMs - k.sourceStartMs);
      }
    }
    const last = this.keeps[this.keeps.length - 1];
    if (sourceMs === last?.sourceEndMs) {
      return last.compositionEndMs;
    }
    return null;
  }

  /**
   * Per-time samples of the recording (face bounds, …) in composition time: one copy for each keep that plays it
   * (a stretch played twice has its samples twice), none for the parts the cut leaves out, in composition order
   * even when the keeps play the recording out of order. Each is stamped with its keep's composition range.
   */
  samplesToComposition<T extends { timeMs: number }>(samples: T[]): (T & { keepMs: [number, number] })[] {
    const out: (T & { keepMs: [number, number] })[] = [];
    // keeps are in composition order and their composition ranges are disjoint, so keep by keep, each keep's
    // samples sorted, is composition order
    const sorted = [...samples].sort((a, b) => a.timeMs - b.timeMs);
    for (const k of this.keeps) {
      const keepMs: [number, number] = [k.compositionStartMs, k.compositionEndMs];
      for (const s of sorted) {
        if (s.timeMs < k.sourceStartMs) continue;
        if (s.timeMs >= k.sourceEndMs) break;
        out.push({ ...s, timeMs: k.compositionStartMs + (s.timeMs - k.sourceStartMs), keepMs });
      }
    }
    return out;
  }

  /** Remap transcript captions through keeps. Words in gaps are dropped. Output is in composition order. */
  applyToTranscript(captions: TranscriptCaption[]): TranscriptCaption[] {
    const result: TranscriptCaption[] = [];

    // Iterate keeps in composition order (outer), then find matching captions (inner).
    // This ensures output order matches composition order even for non-monotonic keeps.
    // Include a word if its midpoint falls within the keep — words at keep boundaries
    // are audible in the composition even if Whisper thinks they started/ended outside.
    for (const k of this.keeps) {
      for (const cap of captions) {
        const midpoint = (cap.startMs + cap.endMs) / 2;
        if (midpoint >= k.sourceStartMs && midpoint < k.sourceEndMs) {
          // Clamp word timing to keep boundaries
          const clampedStart = Math.max(cap.startMs, k.sourceStartMs);
          const clampedEnd = Math.min(cap.endMs, k.sourceEndMs);
          const offsetStart = clampedStart - k.sourceStartMs;
          const offsetEnd = clampedEnd - k.sourceStartMs;
          result.push({
            ...cap,
            startMs: k.compositionStartMs + offsetStart,
            endMs: k.compositionStartMs + offsetEnd,
            timestampMs: k.compositionStartMs + offsetStart,
          });
        }
      }
    }

    return result;
  }
}
