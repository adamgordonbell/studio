/**
 * Rule: doc-duplicate-effect-id (assertion)
 *
 * Two effect objects anywhere in the document sharing one `id`. Descript's document
 * validator rejects it outright:
 *
 *   DocumentInvalidError: Multiple effect objects with the same id: <uuid>
 *     at [edit-document-m2]  {action: 'EDITOR/SCRIPT/REPLACE_TEXT'}
 *
 * WHY IT IS SO BAD OUT OF PROPORTION TO ITS SIZE. The check is DOCUMENT-level and runs
 * on the edit path, so one duplicated id anywhere bricks editing EVERYWHERE — every
 * composition, the sequence, and every track, all at once. And the message the user sees
 * carries none of that: the editor's error handler (chunk-5007/29863.js:2256) matches a
 * short list of named rejections first (NotSameMedia, NoComponentsOnGap, NoBlocked, …)
 * and otherwise falls through to a generic "There was an error changing the text. Please
 * try again." So the symptom is "nothing in the project can be edited" with no clue why.
 * The real exception only appears in the dev console — see docs/descript-errors.md.
 *
 * WHERE THEY COME FROM. Copying a composition: `copyComposition` remints the
 * composition id, timeline id, superTau id, every tau id, every track id and every
 * component id, and remaps tauAnchors — but until 2026-08-03 it did not touch effect
 * ids at all. A comp carrying any effect therefore produced a duplicate the moment it
 * was copied. Found on a real episode, where a `copy-composition` snapshot taken as a rollback
 * anchor duplicated 1 tau volume effect and 25 card transition effects, and locked the
 * whole project.
 *
 * The copy path is fixed, so this rule is defense-in-depth — and it is the only thing
 * that repairs documents already carrying a duplicate, since the copy that made one is
 * long since committed. Detection and repair share `lib/effects.ts` with the copy path,
 * so the set of places an effect can hide is defined once.
 *
 * FIX: remint every occurrence after the first. The first keeps its id so anything
 * referencing it by id still resolves; later ones are the accidental twins.
 */

import { defineRule, type Issue } from "../types.js";
import type { Edit } from "../../store/types.js";
import { eachEffect } from "../../effects.js";
import { duplicateIds } from "../inputs.js";

export interface DocDuplicateEffectIdPayload {
  effectId: string;
  occurrences: number;
}

export const docDuplicateEffectIdRule = defineRule({
  name: "doc-duplicate-effect-id",
  description:
    "Two effect objects share one id — Descript raises DocumentInvalidError on EVERY edit in the project (comps, sequence and tracks alike), behind a generic \"There was an error changing the text\" toast. Usually a composition copy that reused an effect id; fix remints the duplicates.",
  class: "assertion",

  check(inp) {
    const issues: Issue<"doc-duplicate-effect-id">[] = [];
    for (const { id, paths } of duplicateIds(inp, "doc-duplicate-effect-id:below-compositions", eachEffect)) {
      issues.push({
        rule: "doc-duplicate-effect-id",
        severity: "error",
        message:
          `effect id ${id} appears ${paths.length}× — Descript rejects every edit in the whole project ` +
          `("DocumentInvalidError: Multiple effect objects with the same id"); at ${paths.join(" and ")}`,
        location: `document (${paths.length} occurrences)`,
        fixable: true,
        data: { effectId: id, occurrences: paths.length },
      });
    }
    return issues;
  },

  fix(_project, issues) {
    const edits: Edit[] = [];
    for (const issue of issues) {
      const { effectId } = issue.data;
      // Keep the first, remint the rest — see the header note on id references.
      edits.push({ type: "remintDuplicateEffectIds", effectId });
    }
    return edits;
  },
});
