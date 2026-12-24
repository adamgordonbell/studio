/**
 * repair.ts — the edits that give a repeated id a new one, for the lint that finds them, and the one that
 * takes a mended write back.
 *
 *   in      the id two objects share; the parts to change (swap-parts.ts)
 *   out     the first object keeping it, every other with one of its own; the parts changed
 *   not     finding the repeats (lib/lint); clip ids (cli/fix-dup-tau-ids.ts)
 */
import { APP_IDS, walkIds } from "../../doc-references.js";
import { swapPartsIn } from "../swap-parts.js";
import type { ApplyCtx, Handler } from "../apply-context.js";

/** A new id for every object of `type` that has `id`, but the first in the order of the app's table: its
 *  compositions before the scenes and tracks. What names it by id still finds that one. */
function remintLater({ doc, ids }: ApplyCtx, edit: string, what: string, type: string, id: string): void {
  let seen = 0;
  walkIds(APP_IDS, doc, (decl, found, holder, key) => {
    if (decl.kind !== "entity" || decl.type !== type || found !== id) return;
    seen++;
    if (seen > 1) holder[key] = ids.fresh();
  });
  if (seen < 2) throw new Error(`${edit}: ${what} id ${id} occurs ${seen}× — nothing to repair (re-run the lint against current state)`);
}

export const remintDuplicateEffectIds: Handler<"remintDuplicateEffectIds"> = (ctx, edit) =>
  remintLater(ctx, edit.type, "effect", "effect", edit.effectId);

export const remintDuplicateCardLayerIds: Handler<"remintDuplicateCardLayerIds"> = (ctx, edit) =>
  remintLater(ctx, edit.type, "card layer", "cardLayer", edit.layerId);

export const swapParts: Handler<"swapParts"> = (ctx, edit) => {
  swapPartsIn(ctx.doc, edit.parts);
  ctx.stale();
};
