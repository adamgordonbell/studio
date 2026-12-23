/**
 * Rule: doc-duplicate-card-layer-id
 *
 * Two card layers anywhere in the document sharing one `id`. Descript rejects the whole
 * document at load:
 *
 *   [initial-invalid-document] DocumentInvalidError: Multiple cardLayer objects with the same id: <uuid>
 *
 * and every edit in the project then fails behind "There was an error changing the text" —
 * the same blast radius as doc-duplicate-effect-id, one position over.
 *
 * WHERE THEY COME FROM. `copyComposition` did not remint `cards.components[].layers[].id`
 * until 2026-09-26. Found on a real video project: copy-composition full2 → full3 duplicated all
 * 22 card layers, and every clone of the project inherited the lock.
 *
 * FIX: remint every occurrence after the first, so the original keeps its id.
 */

import { defineRule, type Issue, type Repair } from "../types.js";
import { eachCardLayer } from "../../card-layers.js";
import { duplicateIds } from "../inputs.js";

export interface DocDuplicateCardLayerIdPayload {
  layerId: string;
  occurrences: number;
}

export const docDuplicateCardLayerIdRule = defineRule({
  name: "doc-duplicate-card-layer-id",
  description:
    "Two card layers share one id — Descript rejects the whole document at load (DocumentInvalidError: Multiple cardLayer objects with the same id) and every edit in the project fails. Usually a composition copy; fix remints the duplicates.",

  check(inp) {
    const issues: Issue<"doc-duplicate-card-layer-id">[] = [];
    for (const { id, paths } of duplicateIds(inp, "doc-duplicate-card-layer-id:below-compositions", eachCardLayer)) {
      issues.push({
        rule: "doc-duplicate-card-layer-id",
        severity: "error",
        message:
          `card layer id ${id} appears ${paths.length}× — Descript rejects the whole project ` +
          `("DocumentInvalidError: Multiple cardLayer objects with the same id"); at ${paths.join(" and ")}`,
        location: `document (${paths.length} occurrences)`,
        fixable: true,
        data: { layerId: id, occurrences: paths.length },
      });
    }
    return issues;
  },
});

export const docDuplicateCardLayerIdRepair: Repair<"doc-duplicate-card-layer-id"> = {
  on: "project",
  edits: (_project, issues) => issues.map(({ data: { layerId } }) => ({ type: "remintDuplicateCardLayerIds", layerId })),
};
