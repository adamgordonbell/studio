/**
 * checked-clips.ts — whose text the Descript app checks against its media's words.
 *
 * Every clip of every kind of scene, struck ones and pinned layers included, but for the few
 * `textIsChecked` names. The whole check, ported, is lib/app-validate.ts `alignmentProblems`; this
 * is only its choice of clips, for the two checks that say more about each one (the
 * `tau-text-drift` rule and `validateDrift`). test/checked-clips.test.ts holds the three together.
 */

import type { DescriptDocument, MediaRef, Tau, AudioTau } from "./types.js";

export interface CheckedScene {
  id?: string;
  name?: string;
  timeline?: { superTau?: { taus?: Tau[] } };
}

/** One of the document's scene lists, by the layer name a finding gives it. */
export interface CheckedLayer {
  layer: "composition" | "transcript" | "sequenceScene" | "pin" | "restorable";
  scenes: CheckedScene[];
}

/** The document's scene lists the app checks that play no composition, by the layer name a finding gives them. */
export const scenesBelowCompositions = (doc: DescriptDocument): CheckedLayer[] => [
  { layer: "transcript", scenes: (doc.transcripts ?? []) as CheckedScene[] },
  { layer: "sequenceScene", scenes: (doc.sequenceScenes ?? []) as CheckedScene[] },
  { layer: "pin", scenes: (doc.pinScenes ?? []) as CheckedScene[] },
  { layer: "restorable", scenes: (doc.restorableScenes ?? []) as CheckedScene[] },
];

const GENERATED = new Set(["overdub", "lipSync", "ttsDub"]);

/**
 * Whether the app holds this clip's text to its media's words. Not when the media has no
 * transcript, the clip opts out (`ignoreAlignment`), it is a freeze frame, or it is typed text
 * voiced by generated speech. Being struck through or marked a script clip does not excuse it,
 * and nor does media whose transcript is empty: any words are then too many.
 */
export function textIsChecked(tau: Tau, ref: MediaRef | undefined): tau is AudioTau {
  const seg = tau.audioSegment as (NonNullable<Tau["audioSegment"]> & { isFreezeFrame?: boolean }) | undefined;
  if (!seg?.mediaRefId || !ref?.voiceover?.metadata?.alignment || tau.ignoreAlignment || seg.isFreezeFrame) return false;
  const speech = (tau as { overdubInfo?: { state?: string } }).overdubInfo;
  if (speech?.state !== undefined && speech.state !== "done") return false;
  return !((speech || GENERATED.has(ref.source ?? "")) && tau.text.string.length > 0);
}

/** A clip with its sound off holds no words, whatever its media says there. */
export const playsNoWords = (tau: Tau): boolean => tau.audioSegment?.channels === "video";
