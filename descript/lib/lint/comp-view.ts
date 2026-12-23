/**
 * lint/comp-view.ts — a composition as the rules read it.
 *
 * Every composition rule asks the same few things of a composition: what it is called on a finding,
 * its clips, where each clip starts, whether anyone has cut it, and what was removed between one
 * clip and the next. They are worked out here once per run and shared by every rule
 * (`inp.comps`, lint/inputs.ts), each on first read.
 */

import type { Composition, DescriptDocument, Tau } from "../types.js";
import { type CompT } from "../clock-types.js";
import { holdsRecordedText, type ActiveAudioTau, compPlaces, type PlacedClip } from "../coordinate-clock.js";
import { isCutComp } from "../cut-comp.js";
import { isHeard, type HeardTau } from "../heard.js";
import { seamBeside, type Seam } from "../close-seam.js";

/** s — one clip this long on a sequence is the sequence itself, not a piece of it. */
const WHOLE_SEQUENCE_MIN = 60;

/** A clip that cites a recording, and where the composition has it. */
export interface RecordedClip<T extends ActiveAudioTau = ActiveAudioTau> {
  readonly tau: T;
  /** its audio: the span `offset .. offset + duration` of the recording it cites */
  readonly a: T["audioSegment"];
  /** its place in the composition's list, `taus` */
  readonly index: number;
  /** composition time, as `starts` counts it */
  readonly start: CompT;
  readonly end: CompT;
}

/** A clip the listener hears. */
export type HeardClip = RecordedClip<HeardTau>;

/** Where a heard clip meets the clip that plays right beside it, both on one recording. */
export interface PlayedSeam extends Seam {
  /** the clip on the other side; null when it is muted, so nothing is heard there */
  readonly beside: HeardClip | null;
  /** struck clips stand between the two. The list still holds them, so an edge cannot move out
   *  over them as it can over removed audio: taking back a strike is how that material returns. */
  readonly overStruck: boolean;
}

export class CompView {
  /** Its name on a finding, which is what places the row in the editor; "?" when it has none
   *  (lib/pick-comp.ts `cname` says the same). */
  readonly name: string;
  readonly taus: Tau[];
  #places?: PlacedClip<CompT>[];
  #heard?: HeardClip[];
  #recorded?: RecordedClip[];
  #byIndex?: Map<number, HeardClip>;
  #isCut?: boolean;

  constructor(readonly comp: Composition) {
    this.name = comp.name ?? "?";
    this.taus = comp.timeline?.superTau?.taus ?? [];
  }

  get id(): string {
    return this.comp.id;
  }

  /** Each clip where it stands in composition time (silences and speed counted), one per clip. */
  get places(): readonly PlacedClip<CompT>[] {
    return (this.#places ??= compPlaces(this.taus));
  }
  /** Where each clip starts. */
  get starts(): CompT[] {
    return this.places.map((p) => p.start);
  }

  /**
   * The clips a listener hears, in order: what a rule about the SOUND of a composition walks. A
   * struck or muted clip is not among them, nor one with no length (lib/heard.ts).
   */
  get heard(): readonly HeardClip[] {
    return (this.#heard ??= this.recorded.filter((c): c is HeardClip => isHeard(c.tau) && c.a.duration > 0));
  }

  /** Every clip of a recording, struck and muted ones included: what a rule about the clips
   *  themselves walks (which are struck, which are leftovers of a trim). */
  get recorded(): readonly RecordedClip[] {
    return (this.#recorded ??= this.places.flatMap(({ tau, start, end }, index) => {
      if (!holdsRecordedText(tau) || tau.audioSegment.offset == null || tau.audioSegment.duration == null) return [];
      return [{ tau, a: tau.audioSegment, index, start, end }];
    }));
  }

  get #heardAt(): ReadonlyMap<number, HeardClip> {
    return (this.#byIndex ??= new Map(this.heard.map((c) => [c.index, c])));
  }

  /** Someone has cut it: false for the composition an import makes (lib/cut-comp.ts). */
  get isCut(): boolean {
    return (this.#isCut ??= isCutComp(this.taus));
  }

  /** It plays a sequence from end to end, as the composition an import makes for the sequence does:
   *  it holds one clip that long on a sequence's own audio. Not cut, but not a lone recording. */
  isWholeSequence(isSequence: (mediaRefId: string) => boolean): boolean {
    return this.heard.some(({ a }) => a.duration >= WHOLE_SEQUENCE_MIN && isSequence(a.mediaRefId));
  }

  /** The seam at one edge of a heard clip, null where what plays there is not the same recording. A
   *  struck clip takes no time in the app, so the seam runs over it to the next clip that plays; a
   *  silence is heard as one, so it ends the search. How small a `gap` counts as no cut is the
   *  rule's to say: a merge loses nothing up to 1 ms (tau-contiguous-split), and a cut is heard
   *  from 20 ms (tau-suspect-seam, tau-cut-sound), so a seam between the two is nobody's finding. */
  seamAt(clip: HeardClip, edge: "start" | "end"): PlayedSeam | null {
    const step = edge === "start" ? -1 : 1;
    let j = clip.index + step;
    while (this.taus[j]?.isBlocked) j += step;
    if (!this.taus[j]) return null;
    const seam = edge === "start" ? seamBeside([this.taus[j], clip.tau], 1, edge) : seamBeside([clip.tau, this.taus[j]], 0, edge);
    return seam && { ...seam, beside: this.#heardAt.get(j) ?? null, overStruck: j !== clip.index + step };
  }
}

/** Every composition of a document, in order. */
export const compViews = (doc: DescriptDocument): CompView[] => (doc.compositions ?? []).map((c) => new CompView(c));
