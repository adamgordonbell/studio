/**
 * lint/repairs.ts — which findings are mended without anyone choosing, and how: what `lint --fix` runs.
 *
 * "on-load" is not an edit. Reading the document puts it right (lib/load-heals.ts) before any edit and
 * whoever reads it; no row records it and no undo takes it back. Any save keeps it.
 *
 * A rule that is not here finds things a person has to judge, or that nothing here can mend.
 */
import type { Edit } from "../store/types.js";
import type { ResolvedProject } from "../types.js";
import type { LiveRule } from "./rule-names.js";
import type { Issue, Repair, Rule } from "./types.js";
import { compComponentsUnorderedRepair } from "./rules/comp-components-unordered.js";
import { compShortenGapsFlagRepair } from "./rules/comp-shorten-gaps-flag.js";
import { compVideoCardNoSourceRepair } from "./rules/comp-video-card-no-source.js";
import { docDuplicateCardLayerIdRepair } from "./rules/doc-duplicate-card-layer-id.js";
import { docDuplicateEffectIdRepair } from "./rules/doc-duplicate-effect-id.js";
import { seqAlignmentSourceSchemaRepair } from "./rules/seq-alignment-source-schema.js";
import { seqStoredVsRebuiltRepair } from "./rules/seq-stored-vs-rebuilt.js";
import { tauContiguousSplitRepair } from "./rules/tau-contiguous-split.js";
import { tauTextDriftRepair } from "./rules/tau-text-drift.js";
import { trackSpeakerChangeBreakRepair } from "./rules/track-speaker-change-break.js";

type Repairs = { readonly [N in LiveRule]?: Repair<N> | "on-load" };
const repairs = {
  "alignment-word-overlong": "on-load",
  "anchor-location-fractional": "on-load",
  "tau-text-drift": tauTextDriftRepair,
  "comp-shorten-gaps-flag": compShortenGapsFlagRepair,
  "doc-duplicate-effect-id": docDuplicateEffectIdRepair,
  "doc-duplicate-card-layer-id": docDuplicateCardLayerIdRepair,
  "seq-alignment-source-schema": seqAlignmentSourceSchemaRepair,
  "seq-stored-vs-rebuilt": seqStoredVsRebuiltRepair,
  "comp-components-unordered": compComponentsUnorderedRepair,
  "track-speaker-change-break": trackSpeakerChangeBreakRepair,
  "tau-contiguous-split": tauContiguousSplitRepair,
  "comp-video-card-no-source": compVideoCardNoSourceRepair,
} satisfies Repairs;
/** A rule that has a repair. */
export type RepairedRule = keyof typeof repairs;
export const REPAIRS: Repairs = repairs;

/** A rule's repair by edits, when it has one. */
export function repairOf<N extends LiveRule>({ name }: Pick<Rule<N>, "name">): Repair<N> | undefined {
  const r = REPAIRS[name];
  return r === "on-load" ? undefined : r;
}

/** The edits that mend these findings of the rule: none for one that is not fixable. Findings that ask for
 *  the same edit get it once, where the last of them asks (a re-merge follows every change to its tracks). */
export function repairEdits<N extends LiveRule>(rule: Pick<Rule<N>, "name">, project: ResolvedProject, issues: readonly Issue<N>[]): Edit[] {
  const fixable = issues.filter((i) => i.fixable);
  const edits = fixable.length ? (repairOf(rule)?.edits(project, fixable) ?? []) : [];
  const said = edits.map((e) => JSON.stringify(e));
  return edits.filter((_, i) => said.lastIndexOf(said[i]) === i);
}
