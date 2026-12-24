/**
 * checked-clips.ts — is a clip's text the words its media says there? The one check, as the Descript app
 * makes it, for every clip of every kind of scene.
 *
 *   in      scenes with the media refs by id
 *   out     `textFault`: why the app would refuse one clip's text; `textFaults`: every clip it would refuse;
 *           `textProblems`: the same of a document, as keyed problems
 *   owns    whose text is checked (struck clips and pinned layers too), and the sentence that says how it differs
 *   not     the tokenizer, slice and pairing (lib/app-clips.ts); what a caller does about it: the app port
 *           (lib/app-validate.ts), the `tau-text-drift` rule, `validateDocumentDeep` and the commands
 *           that write words all ask here
 *
 * PURE: any layer can use it.
 */

import { clipsOf, hasWordChar, isScratchText, refLookup, segmentOf, type AppClip, type RawScene, type RefOf } from "./app-clips.js";
import type { DescriptDocument } from "./types.js";

/**
 * Whether the app holds this clip's text to its media's words. Not when the media has no transcript, the clip opts out (`ignoreAlignment`), it is a freeze frame, or
 * it is typed text voiced by generated speech. Being struck through or marked a script clip does not excuse
 * it, and nor does media whose transcript is empty: any words are then too many.
 */
export function textIsChecked({ tau, ref }: AppClip): boolean {
  if (tau.ignoreAlignment || segmentOf(tau)?.isFreezeFrame || !ref?.voiceover?.metadata?.alignment) return false;
  return !isScratchText(tau, ref) && (tau.overdubInfo?.state === undefined || tau.overdubInfo.state === "done");
}

/** Why the app would refuse this clip's text; undefined when it is its media's words, or is not held to
 *  them. A clip with its sound off holds no words, whatever its media says there. */
export function textFault(clip: AppClip): string | undefined {
  if (!textIsChecked(clip)) return undefined;
  const { tau } = clip;
  if (!clip.slice?.length && !hasWordChar(tau.text.string)) return undefined;
  return clip.slice ? clip.mismatch : "text on a clip that plays no sound";
}

/** One of the document's scene lists, by the layer name a finding gives it. */
export interface CheckedLayer {
  layer: "composition" | "transcript" | "sequenceScene" | "pin" | "restorable";
  scenes: readonly { id: string; name?: string }[];
}

/** The document's scene lists the app checks that play no composition. */
export const scenesBelowCompositions = (doc: DescriptDocument): CheckedLayer[] => [
  { layer: "transcript", scenes: doc.transcripts ?? [] },
  { layer: "sequenceScene", scenes: doc.sequenceScenes ?? [] },
  { layer: "pin", scenes: doc.pinScenes ?? [] },
  { layer: "restorable", scenes: (doc.restorableScenes ?? []) as CheckedLayer["scenes"] },
];

export interface TextFault {
  layer: CheckedLayer["layer"];
  scene: CheckedLayer["scenes"][number];
  clip: AppClip;
  why: string;
}

/** Every clip of these scenes whose text the app would refuse, in order. */
export const textFaults = (layers: readonly CheckedLayer[], refOf: RefOf): TextFault[] =>
  layers.flatMap(({ layer, scenes }) =>
    scenes.flatMap((scene) => {
      if (!(scene as { timeline?: { superTau?: { taus?: unknown } } }).timeline?.superTau?.taus) return [];
      return clipsOf(scene as RawScene, refOf).flatMap((clip) => {
        const why = textFault(clip);
        return why === undefined ? [] : [{ layer, scene, clip, why }];
      });
    }));

const SHOWN = 5;
/** A clip's words beside the ones it should have: `text[2] "a b" vs align[3] "a b c"`. */
export function faultWords({ clip }: Pick<TextFault, "clip">): string {
  const some = (ws: readonly { word: string }[]) => `[${ws.length}] "${ws.slice(0, SHOWN).map((w) => w.word).join(" ").toLowerCase()}${ws.length > SHOWN ? "…" : ""}"`;
  return `text${some(clip.words)} vs align${some(clip.slice ?? [])}`;
}

/** A clip whose text is not its words. `key` is the clip, whatever its words are now: an edit beside it
 *  changes those (`notBefore`, lib/no-new.ts). */
export interface TextProblem {
  layer: CheckedLayer["layer"];
  key: string;
  message: string;
}
export const textProblems = (doc: DescriptDocument): TextProblem[] =>
  textFaults([{ layer: "composition", scenes: doc.compositions ?? [] }, ...scenesBelowCompositions(doc)], refLookup(doc)).map((f) => ({
    layer: f.layer,
    key: `text:${f.scene.id}:${f.clip.tau.id}`,
    message: `Scene "${f.scene.name || f.scene.id.slice(0, 8)}" tau ${f.clip.tau.id.slice(0, 8)}: text/alignment drift — ${faultWords(f)}`,
  }));
