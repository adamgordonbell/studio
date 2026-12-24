/**
 * gate-damage.ts — a small document for each rule of the save gate, broken in the way that rule finds.
 */
import { asTrack } from "../lib/clock-types.js";
import { makeTau } from "../lib/doc-helpers.js";
import type { GateRule } from "../lib/lint/index.js";
import type { DescriptDocument } from "../lib/types.js";
import { clipsOf, compOf, FIXTURES, HOST, SEQ } from "./edit-table-fixtures.js";

export interface Damaged {
  rule: GateRule;
  make: () => DescriptDocument;
  /** what a save does about it when the project had it already */
  old: "refused" | "let by";
  /** can the rule's repair mend it, when an edit made it */
  mends: boolean;
  /** can a Repair of the project; left out, as `mends` */
  repairs?: true;
}

const but = (damage: (doc: DescriptDocument) => void) => (): DescriptDocument => {
  const doc = whole();
  damage(doc);
  return doc;
};
const metaOf = (doc: DescriptDocument) => doc.mediaLibrary.mediaRefs.find((r) => r.id === SEQ)!.voiceover!.metadata!;

/** The same, with nothing wrong: a video composition with cards. */
export const whole = (): DescriptDocument => {
  const doc = FIXTURES.cards();
  // the host's track in two clips, so that one of them can lack words
  const { taus } = doc.sequenceScenes!.find((s) => s.id === "seq-host")!.timeline.superTau;
  const said = taus[0].text.string, at = said.indexOf("Kilo");
  const clip = (id: string, offset: number, text: string) => ({ ...makeTau({ text, mediaRefId: HOST, offset: asTrack(offset), duration: 10 }), id });
  taus.splice(0, 1, clip("seq-host-clip", 0, said.slice(0, at)), clip("seq-host-rest", 10, said.slice(at)));
  (metaOf(doc).alignmentSource as { tauId: string }[])[2].tauId = "seq-host-rest";
  return doc;
};

export const DAMAGE: Readonly<Record<string, Damaged>> = {
  "a track clip that lacks a word": {
    rule: "tau-text-drift", old: "let by", mends: true,
    make: but((d) => { d.sequenceScenes!.find((s) => s.id === "seq-host")!.timeline.superTau.taus[1].text.string = "Kilo lima november oscar.\n"; }),
  },
  "a composition's clip that says another word": {
    rule: "tau-text-drift", old: "let by", mends: false,
    make: but((d) => { clipsOf(d)[0].text.string = "Zulu bravo, charlie delta echo.\n"; }),
  },
  "one layer on two cards": {
    rule: "doc-duplicate-id", old: "refused", mends: true,
    make: but((d) => { const [, b, c] = compOf(d).timeline.cards!.components as { layers: { id: string }[]; layoutInfo: object }[]; c.layers[0].id = b.layers[0].id; c.layoutInfo = structuredClone(b.layoutInfo); }),
  },
  "two clips of one id": {
    rule: "doc-duplicate-id", old: "refused", mends: false, repairs: true,
    make: but((d) => { clipsOf(d)[3].id = clipsOf(d)[1].id; }),
  },
  "cards the wrong way round": {
    rule: "comp-components-unordered", old: "refused", mends: true,
    make: but((d) => { const { components } = compOf(d).timeline.cards!; components.push(...components.splice(1, 1)); }),
  },
  "a video card with no picture": {
    rule: "comp-video-card-no-source", old: "refused", mends: true,
    make: but((d) => { Object.assign(compOf(d).timeline.cards!.components[1], { layers: [], layoutInfo: undefined }); (compOf(d) as { storyboardCues?: unknown }).storyboardCues = []; }),
  },
  "words that name a clip that is gone": {
    rule: "seq-alignment-source-schema", old: "let by", mends: true,
    make: but((d) => { (metaOf(d).alignmentSource as { tauId: string }[])[0].tauId = "gone"; }),
  },
};
