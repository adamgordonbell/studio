/**
 * copy-composition-edits.ts — Compute store-layer edits for copying a composition.
 *
 * Bridge between copy-composition logic and the store Edit pattern.
 * Does NOT mutate the project — returns Edit[] for applyEdits to apply.
 */

import type { ResolvedProject } from "./types.js";
import type { Edit } from "./store/types.js";

export interface CopyCompositionStats {
  sourceComposition: string;
  newComposition: string;
  tauCount: number;
  trackComponentsRemapped: number;
  copied: boolean;
}

export function computeCopyCompositionEdits(
  _project: ResolvedProject,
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

  const stats: CopyCompositionStats = {
    sourceComposition: sourceCompositionName,
    newComposition: newName || `${sourceCompositionName} (copy)`,
    tauCount: 0,      // will be determined at apply time
    trackComponentsRemapped: 0, // will be determined at apply time
    copied: true,
  };

  return { edits, stats };
}
