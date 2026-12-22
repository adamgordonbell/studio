/**
 * copy-composition-edits.ts — Compute store-layer edits for copying a composition.
 *
 * Bridge between copy-composition logic and the store Edit pattern.
 * Does NOT mutate the project — returns Edit[] for applyEdits to apply.
 */

import type { Composition, ResolvedProject } from "./types.js";
import type { Edit } from "./store/types.js";

export interface CopyCompositionStats {
  sourceComposition: string;
  newComposition: string;
  tauCount: number;
  trackComponentsRemapped: number;
  copied: boolean;
}

/** The composition a copy is made of: the one named `query`, else the first whose name contains
 *  it, case ignored. */
export function compositionToCopy(compositions: Composition[], query: string): Composition | undefined {
  const q = query.toLowerCase();
  return compositions.find((c) => c.name?.toLowerCase() === q) ?? compositions.find((c) => c.name?.toLowerCase().includes(q));
}

/** What a copy of `source` is called when no name is given. */
export const copyName = (source: { name?: string }): string => `${source.name || "unnamed"} (copy)`;

/** `stats` names the composition matched and the copy as they will be, whatever part of the name
 *  was typed. */
export function computeCopyCompositionEdits(
  project: ResolvedProject,
  sourceCompositionName: string,
  newName?: string,
): { edits: Edit[]; stats: CopyCompositionStats } {
  const edits: Edit[] = [
    {
      type: "copyComposition",
      sourceCompositionName,
      newName,
    },
  ];

  // no match: applyEdits refuses the edit, listing the names
  const source = compositionToCopy(project.doc.compositions ?? [], sourceCompositionName) ?? { name: sourceCompositionName };
  const stats: CopyCompositionStats = {
    sourceComposition: source.name || "unnamed",
    newComposition: newName || copyName(source),
    tauCount: 0,      // will be determined at apply time
    trackComponentsRemapped: 0, // will be determined at apply time
    copied: true,
  };

  return { edits, stats };
}
