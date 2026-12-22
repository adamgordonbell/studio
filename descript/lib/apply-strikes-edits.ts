/**
 * apply-strikes-edits.ts — the generic composition strike-out path.
 *
 * Two halves of one round trip (see reference/remove-retakes/):
 *
 * - `buildStrikeMarkdown` — dump a composition as strike-ready markdown. The
 *   exact `toMappedSegments(chronological: true)` structure, NOT the coalesced
 *   `dump --comp` output: `diffStrikethrough`'s word-count walk needs the
 *   segment words to line up 1:1 with the composition taus.
 * - `computeApplyStrikesEdits` — take that markdown back with `~~strikethrough~~`
 *   added by an LLM (or a human) OUTSIDE the program, and turn the struck spans
 *   into blocked-tau replaceTau edits. Blocked, not deleted: muted + skipped,
 *   reversible, visible as strikethrough in Descript.
 *
 * The contract for the external step: add `~~` markers only — change no other
 * words. A tau whose words drifted is SKIPPED (reported in stats), never
 * misplaced; a drift early in the file can cascade skips downstream, so a
 * large skip count means "re-dump and re-strike", not "force it".
 *
 * Prompt-agnostic: retake removal (reference/remove-retakes/) is the first
 * consumer; future editorial passes (like/right fillers, tangents) reuse the
 * same two commands with a different prompt.
 */

import { toMappedSegments, type MappedSegment } from "./script-convert.js";
import { scriptToMarkdown, markdownToScript, flattenInternalParagraphs } from "./script.js";
import { diffStrikethrough, type StrikeSkip } from "./strikethrough-edits.js";
import { extractWords } from "./text/formatted-word.js";
import { renderedDuration } from "./coordinate-clock.js";
import type { Edit } from "./store/types.js";
import type { ResolvedProject, ResolvedComposition } from "./types.js";

export interface StrikeDumpStats {
  compositionName: string;
  segments: number;
  taus: number;
  words: number;
}

export interface ApplyStrikesStats {
  compositionName: string;
  /** ~~…~~ regions found in the struck file. */
  strikeRegions: number;
  tausBefore: number;
  /** replaceTau edits emitted (taus that gained blocked spans). */
  tausEdited: number;
  /** Struck taus the diff refused (word drift / no alignment) — see module doc. */
  skipped: StrikeSkip[];
  blockedWords: number;
  blockedSeconds: number;
  /** Speech words in the struck file (markers stripped) vs in the composition —
   *  a mismatch means the external step changed words, not just added ~~. */
  wordsIn: number;
  wordsComp: number;
}

function findComp(project: ResolvedProject, compositionName?: string): ResolvedComposition {
  const query = compositionName?.toLowerCase();
  const comp = query
    ? project.compositions.find((c) => c.composition.name?.toLowerCase() === query) ??
      project.compositions.find((c) => c.composition.name?.toLowerCase().includes(query))
    : undefined;
  if (!comp) {
    const names = project.compositions.map((c) => c.composition.name || "unnamed").join(", ");
    throw new Error(
      compositionName
        ? `No composition matching "${compositionName}". Available: ${names}`
        : `No composition specified (--composition <name>). Available: ${names}`,
    );
  }
  return comp;
}

/**
 * Build the mapped-segment list both halves of the round trip walk.
 * chronological: true — diffStrikethrough's linear walk needs source-time
 * order with overlap-split (backchannels interleave). Single-speaker comps
 * drop the speaker labels (same optimization the old clean op made).
 */
export function buildStrikeMapped(
  project: ResolvedProject,
  comp: ResolvedComposition,
): MappedSegment[] {
  const mapped = toMappedSegments(comp, project.sequences, project.voiceMap, { chronological: true });
  const speakers = new Set(
    mapped.map((m) => m.segment).filter((s) => s.type === "speech" && s.speaker).map((s) => s.speaker),
  );
  if (speakers.size === 1) {
    for (const m of mapped) {
      if (m.segment.type === "speech") delete m.segment.speaker;
    }
  }
  return mapped;
}

const speechWords = (segs: { type: string; text: string }[]): number =>
  segs.filter((s) => s.type === "speech").reduce((n, s) => n + extractWords(s.text.replace(/~~/g, "")).length, 0);

/** Dump a composition as strike-ready markdown (the exact diffable structure). */
export function buildStrikeMarkdown(
  project: ResolvedProject,
  options: { compositionName?: string },
): { markdown: string; stats: StrikeDumpStats } {
  const comp = findComp(project, options.compositionName);
  const mapped = buildStrikeMapped(project, comp);
  const script = { segments: mapped.map((m) => m.segment) };
  // Flatten in-tau \n breaks into blank-line paragraphs so structure reads
  // plainly; the apply side re-derives mapped from the live comp, so this
  // only affects what the external editor sees.
  const markdown = scriptToMarkdown(flattenInternalParagraphs(script));
  return {
    markdown,
    stats: {
      compositionName: comp.composition.name || "unnamed",
      segments: script.segments.length,
      taus: comp.taus.length,
      words: speechWords(script.segments),
    },
  };
}

/** Turn externally-struck markdown back into blocked-tau edits. */
export function computeApplyStrikesEdits(
  project: ResolvedProject,
  options: { compositionName?: string; struckMarkdown: string },
): { edits: Edit[]; stats: ApplyStrikesStats } {
  const comp = findComp(project, options.compositionName);
  const mapped = buildStrikeMapped(project, comp);
  const editedScript = markdownToScript(options.struckMarkdown);

  const strikeRegions = Math.floor((options.struckMarkdown.match(/~~/g)?.length ?? 0) / 2);
  const skipped: StrikeSkip[] = [];
  const edits = strikeRegions > 0
    ? diffStrikethrough(mapped, editedScript.segments, project.sequenceWordsById, skipped)
    : [];

  let blockedWords = 0;
  let blockedSeconds = 0;
  for (const e of edits) {
    if (e.type !== "replaceTau") continue;
    for (const t of e.newTaus) {
      if (!t.isBlocked) continue;
      blockedWords += extractWords(t.text ?? "").length;
      blockedSeconds += renderedDuration(t);
    }
  }

  return {
    edits,
    stats: {
      compositionName: comp.composition.name || "unnamed",
      strikeRegions,
      tausBefore: comp.taus.length,
      tausEdited: edits.length,
      skipped,
      blockedWords,
      blockedSeconds,
      wordsIn: speechWords(editedScript.segments),
      wordsComp: speechWords(mapped.map((m) => m.segment)),
    },
  };
}
