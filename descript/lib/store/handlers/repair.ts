/**
 * repair.ts — the edits that give a repeated id a new one, for the lints that find them.
 *
 *   in      the id two objects share
 *   out     the first object keeping it, every other with one of its own
 *   not     finding the repeats (lib/lint); clip ids (cli/fix-dup-tau-ids.ts)
 */
import { eachEffect } from "../../effects.js";
import { eachCardLayer } from "../../card-layers.js";
import type { Handler } from "../apply-context.js";

/**
 * Re-id every effect object sharing `effectId` except the first one found.
 *
 * Document order decides which survives, so the outcome is deterministic and the ORIGINAL
 * keeps its id — anything referencing that effect by id still resolves, and only the
 * accidental copies move. Walks the whole document rather than the compositions list
 * because effects hang off taus, scenes and compositions alike.
 */
export const remintDuplicateEffectIds: Handler<"remintDuplicateEffectIds"> = (ctx, edit) => {
  const { doc, ids } = ctx;
  let seen = 0;
  eachEffect(doc, "doc", (effect) => {
    if (effect.id !== edit.effectId) return;
    seen++;
    if (seen > 1) effect.id = ids.fresh();
  });
  if (seen < 2) {
    throw new Error(
      `remintDuplicateEffectIds: effect id ${edit.effectId} occurs ${seen}× — nothing to repair (re-run the lint against current state)`,
    );
  }
};

/** Re-id every card layer sharing `layerId` except the first one found — as
 *  remintDuplicateEffectIds, for "Multiple cardLayer objects with the same id". */
export const remintDuplicateCardLayerIds: Handler<"remintDuplicateCardLayerIds"> = (ctx, edit) => {
  const { doc, ids } = ctx;
  let seen = 0;
  eachCardLayer(doc, "doc", (layer) => {
    if (layer.id !== edit.layerId) return;
    seen++;
    if (seen > 1) layer.id = ids.fresh();
  });
  if (seen < 2) {
    throw new Error(
      `remintDuplicateCardLayerIds: card layer id ${edit.layerId} occurs ${seen}× — nothing to repair (re-run the lint against current state)`,
    );
  }
};
