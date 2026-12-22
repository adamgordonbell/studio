/**
 * copy-composition-edits.ts — Compute store-layer edits for copying a composition.
 *
 * Bridge between copy-composition logic and the store Edit pattern.
 * Does NOT mutate the project — returns Edit[] for applyEdits to apply.
 */

import type { ResolvedProject } from "./types.js";
import type { Edit } from "./store/types.js";
import { requireComposition } from "./pick-comp.js";

export interface CopyCompositionStats {
  sourceComposition: string;
  newComposition: string;
  tauCount: number;
  trackComponentsRemapped: number;
  copied: boolean;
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

  const source = requireComposition(project.doc.compositions ?? [], sourceCompositionName);
  const stats: CopyCompositionStats = {
    sourceComposition: source.name || "unnamed",
    newComposition: newName || copyName(source),
    tauCount: 0,      // will be determined at apply time
    trackComponentsRemapped: 0, // will be determined at apply time
    copied: true,
  };

  return { edits, stats };
}
