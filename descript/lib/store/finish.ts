/**
 * finish.ts — what every batch of edits ends with, whatever the edits were.
 *
 *   in      the document the edits are done with, still the batch's own to write (a draft, or a
 *           clone)
 *   out     the same document, with a card on the start of every composition that has clips and no
 *           card, and the repairs a load makes already made
 *   owns    the order of those steps, the same for both ways to apply
 *   not     the edits; anchors (anchors.ts), which are re-placed first
 */
import { videoCardLayer, defaultVideoScene } from "../script-convert.js";
import { DocIds } from "../doc-ids.js";
import { healDocument } from "../load-heals.js";
import type { DescriptDocument } from "../types.js";
import { makeCard } from "./make.js";

/**
 * The repairs belong here and not to the resolve that follows: a clip the batch moved can make a
 * long word safe to cut (load-heals.ts), and once a shared apply is over, that word is still the
 * object the document before the edits holds.
 */
export function finishBatch(doc: DescriptDocument): void {
  ensureCompositionStartCards(doc);
  healDocument(doc);
}

/**
 * Heal Descript's "composition has tau but no card" invariant on every composition.
 *
 * Descript's client requires each composition's FIRST card boundary component to be anchored
 * to the composition's FIRST tau (location 0, time 0) — see the `oA` validator in the
 * decompiled source (reference/.../chunk-5007/14891.js:298-304). A composition with taus but
 * an empty (or mis-ordered) cards track loads + plays fine but throws `DocumentInvalidError:
 * Composition has tau but no card` the moment you edit text in the Descript UI. Our builders
 * normally add the start card (addComposition's `addCardBoundary`), but some compositions
 * (e.g. ones built without that flag) lack it; once we commit an edit to such a composition it
 * stays un-editable in Descript. This makes every committed composition satisfy the invariant.
 *
 * Scope: heals only the observed failure mode — a composition with taus but an EMPTY cards
 * track ("tau but no card"). A composition that already has card boundaries is left untouched
 * (reordering existing cards is out of scope and risks disturbing intentional structure); if
 * such a comp's first card isn't at the start, validateDocumentDeep flags it instead. Idempotent
 * — a pure no-op for any composition that already has a card.
 */
function ensureCompositionStartCards(doc: DescriptDocument): void {
  const ids = new DocIds(doc);
  for (const comp of doc.compositions ?? []) {
    const taus = comp.timeline?.superTau?.taus;
    if (!taus || taus.length === 0) continue;
    const cardsTrack = comp.timeline?.cards;
    if (!cardsTrack) continue; // cards track structurally absent — a deeper issue, leave to the validator
    const components = (cardsTrack.components ??= []);
    if (components.length > 0) continue; // already has card(s) — don't reorder/disturb them
    // Deterministic ids (seeded off the anchor tau) so a card-less comp heals to the SAME
    // card on every apply and on both client + server — otherwise the fresh randomUUID makes
    // the optimistic-apply hash-confirm mismatch on every edit (R4). Anchor tau is stable.
    const seed = comp.id + "|" + taus[0].id;
    const mint = (tag: string) => ids.mint(`${seed}|${tag}`);
    const card = makeCard(taus[0].id, 0.001, mint);
    // A VIDEO composition renders picture only through its cards' layers: a bare start card
    // is a scene with no video that has to be re-picked in the UI (a real video project,
    // 2026-09-26). Same deterministic-id contract for the layer and its effects.
    if (comp.isVideo) {
      const scene = defaultVideoScene(doc);
      if (scene) {
        card.layers = [
          videoCardLayer(comp.id, scene.id, {
            source: scene.videoMetadata,
            canvas: comp.videoMetadata,
            mintId: (tag) => mint("layer|" + tag),
          }),
        ];
      }
    }
    components.push(card);
  }
}
