/**
 * lint/comp-view.ts — a composition as the rules read it.
 *
 * Every composition rule asks the same few things of a composition: what it is called on a finding,
 * its clips, where each clip starts, whether anyone has cut it, and what was removed between one
 * clip and the next. They are worked out here once per run and shared by every rule
 * (`inp.comps`, lint/inputs.ts), each on first read.
 */

import type { Composition, DescriptDocument, Tau } from "../types.js";
import { tauCompStarts } from "../coordinate-clock.js";
import { isCutComp } from "../cut-comp.js";
import { seamBeside, type Seam } from "../close-seam.js";

export class CompView {
  /** Its name on a finding, which is what places the row in the editor; "?" when it has none
   *  (lib/pick-comp.ts `cname` says the same). */
  readonly name: string;
  readonly taus: Tau[];
  #starts?: number[];
  #isCut?: boolean;
  #seams?: (Seam | null)[];

  constructor(readonly comp: Composition) {
    this.name = comp.name ?? "?";
    this.taus = comp.timeline?.superTau?.taus ?? [];
  }

  /** Where each clip starts, in composition time, one per clip (silences and speed counted). */
  get starts(): number[] {
    return (this.#starts ??= tauCompStarts(this.taus));
  }

  /** Someone has cut it: false for the composition an import makes (lib/cut-comp.ts). */
  get isCut(): boolean {
    return (this.#isCut ??= isCutComp(this.taus));
  }

  /** `seams[i]` is the seam from clip i to clip i + 1, null where the two do not play the same
   *  recording back to back. How small a `gap` counts as no cut is the rule's to say: a merge
   *  loses nothing up to 1 ms (tau-contiguous-split), and a cut is heard from 20 ms
   *  (tau-suspect-seam, tau-cut-sound), so a seam between the two is nobody's finding. */
  get seams(): readonly (Seam | null)[] {
    return (this.#seams ??= this.taus.slice(1).map((_, i) => seamBeside(this.taus, i, "end")));
  }
}

/** Every composition of a document, in order. */
export const compViews = (doc: DescriptDocument): CompView[] => (doc.compositions ?? []).map((c) => new CompView(c));
