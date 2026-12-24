/**
 * lint/payloads.ts — each rule's `Issue.data`, by rule name.
 *
 * Issue and Rule look a rule's payload up here, so a consumer that narrows on `issue.rule`
 * reads typed fields, and a rule that changes its payload breaks its consumers at compile
 * time. Every LiveRule must have an entry (types.ts indexes this by LiveRule; test/rule-payloads
 * holds the keys to the name list). A rule with no payload maps to `undefined`.
 *
 * Type-only imports: nothing here reaches the browser bundle.
 */

import type { AlignmentSuspectGapPayload } from "./rules/alignment-suspect-gap.js";
import type { AlignmentWordOverlongPayload } from "./rules/alignment-word-overlong.js";
import type { AnchorLocationFractionalPayload } from "./rules/anchor-location-fractional.js";
import type { CompComponentsUnorderedPayload } from "./rules/comp-components-unordered.js";
import type { CompDraftMissingPayload } from "./rules/comp-draft-missing.js";
import type { CompShortenGapsFlagPayload } from "./rules/comp-shorten-gaps-flag.js";
import type { CompVideoCardNoSourcePayload } from "./rules/comp-video-card-no-source.js";
import type { DocDuplicateCardLayerIdPayload } from "./rules/doc-duplicate-card-layer-id.js";
import type { DocDuplicateEffectIdPayload } from "./rules/doc-duplicate-effect-id.js";
import type { DocDuplicateMarkerIdPayload } from "./rules/doc-duplicate-marker-id.js";
import type { DocDuplicateSceneIdPayload } from "./rules/doc-duplicate-scene-id.js";
import type { SeqAlignmentSourceSchemaPayload } from "./rules/seq-alignment-source-schema.js";
import type { SeqBreaksNotOursPayload } from "./rules/seq-breaks-not-ours.js";
import type { SeqStoredVsRebuiltPayload } from "./rules/seq-stored-vs-rebuilt.js";
import type { SeqSoloWordDroppedPayload } from "./rules/seq-solo-word-dropped.js";
import type { SeqTranscriptDriftPayload } from "./rules/seq-transcript-drift.js";
import type { TauContiguousSplitPayload } from "./rules/tau-contiguous-split.js";
import type { TauCrosstalkPayload } from "./rules/tau-crosstalk.js";
import type { TauFillerPayload } from "./rules/tau-filler.js";
import type { TauIdUniquePayload } from "./rules/tau-id-unique.js";
import type { TrackDurationDriftPayload } from "./rules/track-duration-drift.js";
import type { TrackClipUnprovenPayload } from "./rules/track-clip-unproven.js";
import type { TrackSpeakerChangeBreakPayload } from "./rules/track-speaker-change-break.js";
import type { TauOverhangPayload } from "./rules/tau-overhang.js";
import type { TauPertrackSourcePayload } from "./rules/tau-pertrack-source.js";
import type { TauCutSoundPayload } from "./rules/tau-cut-sound.js";
import type { TauSilencePayload } from "./rules/tau-silence.js";
import type { TauStrikePayload } from "./rules/tau-strike.js";
import type { TauSuspectGapPayload } from "./rules/tau-suspect-gap.js";
import type { TauSuspectSeamPayload } from "./rules/tau-suspect-seam.js";
import type { TauSuspectSliverPayload } from "./rules/tau-suspect-sliver.js";
import type { TauTextDriftPayload } from "./rules/tau-text-drift.js";
import type { TauTightSeamPayload } from "./rules/tau-tight-seam.js";
import type { TauTrimCandidatePayload } from "./rules/tau-trim-candidate.js";
import type { TrackSyncPayload } from "./rules/track-sync.js";

export interface RulePayloads {
  "alignment-suspect-gap": AlignmentSuspectGapPayload;
  "alignment-word-overlong": AlignmentWordOverlongPayload;
  "anchor-location-fractional": AnchorLocationFractionalPayload;
  "comp-components-unordered": CompComponentsUnorderedPayload;
  "comp-draft-missing": CompDraftMissingPayload;
  "comp-shorten-gaps-flag": CompShortenGapsFlagPayload;
  "comp-video-card-no-source": CompVideoCardNoSourcePayload;
  "doc-duplicate-card-layer-id": DocDuplicateCardLayerIdPayload;
  "doc-duplicate-effect-id": DocDuplicateEffectIdPayload;
  "doc-duplicate-marker-id": DocDuplicateMarkerIdPayload;
  "doc-duplicate-scene-id": DocDuplicateSceneIdPayload;
  "seq-alignment-source-schema": SeqAlignmentSourceSchemaPayload;
  "seq-breaks-not-ours": SeqBreaksNotOursPayload;
  "seq-stored-vs-rebuilt": SeqStoredVsRebuiltPayload | undefined; // none when the tracks could not be re-derived
  "seq-text-unpairable": undefined;
  "seq-transcript-drift": SeqTranscriptDriftPayload;
  "seq-solo-word-dropped": SeqSoloWordDroppedPayload;
  "tau-contiguous-split": TauContiguousSplitPayload;
  "tau-crosstalk": TauCrosstalkPayload;
  "tau-filler": TauFillerPayload | undefined; // none on the truncated-labeling row
  "tau-id-unique": TauIdUniquePayload;
  "track-duration-drift": TrackDurationDriftPayload;
  "track-clip-unproven": TrackClipUnprovenPayload;
  "track-speaker-change-break": TrackSpeakerChangeBreakPayload;
  "tau-overhang": TauOverhangPayload;
  "tau-pertrack-source": TauPertrackSourcePayload;
  "tau-cut-sound": TauCutSoundPayload;
  "tau-silence": TauSilencePayload;
  "tau-strike": TauStrikePayload;
  "tau-suspect-gap": TauSuspectGapPayload;
  "tau-suspect-seam": TauSuspectSeamPayload;
  "tau-suspect-sliver": TauSuspectSliverPayload;
  "tau-text-drift": TauTextDriftPayload;
  "tau-tight-seam": TauTightSeamPayload;
  "tau-trim-candidate": TauTrimCandidatePayload;
  "track-sync": TrackSyncPayload;
}

type SomePayload = NonNullable<RulePayloads[keyof RulePayloads]>;
type KeysOf<T> = T extends unknown ? keyof T : never;
type FieldIn<T, K extends PropertyKey> = T extends unknown ? (K extends keyof T ? T[K] : never) : never;

/** Every field any rule's payload has, each optional and typed as the rules that file it type
 *  it. For code that handles findings of every rule at once (the problems panel's row, a
 *  finding's identity): it reads what is there, and a rule changing a field's type still
 *  breaks that reader. */
export type PayloadFields = { [K in KeysOf<SomePayload>]?: FieldIn<SomePayload, K> };
