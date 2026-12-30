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
import type { CompMusicGapPayload } from "./rules/comp-music-gap.js";
import type { CompMusicLevelPayload } from "./rules/comp-music-level.js";
import type { CompMusicRepeatsPayload } from "./rules/comp-music-repeats.js";
import type { CompVideoCardNoSourcePayload } from "./rules/comp-video-card-no-source.js";
import type { DocDuplicateIdPayload } from "./rules/doc-duplicate-id.js";
import type { SeqAlignmentSourceSchemaPayload } from "./rules/seq-alignment-source-schema.js";
import type { SeqBreaksNotOursPayload } from "./rules/seq-breaks-not-ours.js";
import type { SeqStoredVsRebuiltPayload } from "./rules/seq-stored-vs-rebuilt.js";
import type { SeqTranscriptDriftPayload } from "./rules/seq-transcript-drift.js";
import type { TauContiguousSplitPayload } from "./rules/tau-contiguous-split.js";
import type { TauCrosstalkPayload } from "./rules/tau-crosstalk.js";
import type { TauFillerPayload } from "./rules/tau-filler.js";
import type { TrackDurationDriftPayload } from "./rules/track-duration-drift.js";
import type { TrackSpeakerChangeBreakPayload } from "./rules/track-speaker-change-break.js";
import type { TauPertrackSourcePayload } from "./rules/tau-pertrack-source.js";
import type { TauCutSoundPayload } from "./rules/tau-cut-sound.js";
import type { TauRoomHolePayload } from "./rules/tau-room-hole.js";
import type { TauRoomNoisePayload } from "./rules/tau-room-noise.js";
import type { TauSilencePayload } from "./rules/tau-silence.js";
import type { TauStrikePayload } from "./rules/tau-strike.js";
import type { TauSuspectGapPayload } from "./rules/tau-suspect-gap.js";
import type { TauSuspectSeamPayload } from "./rules/tau-suspect-seam.js";
import type { TauSuspectSliverPayload } from "./rules/tau-suspect-sliver.js";
import type { TauTextDriftPayload } from "./rules/tau-text-drift.js";
import type { TauRunOnPayload } from "./rules/tau-run-on.js";
import type { TauTightSeamPayload } from "./rules/tau-tight-seam.js";
import type { TrackSyncPayload } from "./rules/track-sync.js";

export interface RulePayloads {
  "alignment-suspect-gap": AlignmentSuspectGapPayload;
  "alignment-word-overlong": AlignmentWordOverlongPayload;
  "anchor-location-fractional": AnchorLocationFractionalPayload;
  "comp-components-unordered": CompComponentsUnorderedPayload;
  "comp-draft-missing": CompDraftMissingPayload;
  "comp-music-gap": CompMusicGapPayload;
  "comp-music-level": CompMusicLevelPayload;
  "comp-music-repeats": CompMusicRepeatsPayload;
  "comp-video-card-no-source": CompVideoCardNoSourcePayload;
  "doc-duplicate-id": DocDuplicateIdPayload;
  "seq-alignment-source-schema": SeqAlignmentSourceSchemaPayload;
  "seq-breaks-not-ours": SeqBreaksNotOursPayload;
  "seq-stored-vs-rebuilt": SeqStoredVsRebuiltPayload | undefined; // none when the tracks could not be re-derived
  "seq-text-unpairable": undefined;
  "seq-transcript-drift": SeqTranscriptDriftPayload;
  "tau-contiguous-split": TauContiguousSplitPayload;
  "tau-crosstalk": TauCrosstalkPayload;
  "tau-filler": TauFillerPayload | undefined; // none on the truncated-labeling row
  "track-duration-drift": TrackDurationDriftPayload;
  "track-speaker-change-break": TrackSpeakerChangeBreakPayload;
  "tau-pertrack-source": TauPertrackSourcePayload;
  "tau-cut-sound": TauCutSoundPayload;
  "tau-room-hole": TauRoomHolePayload;
  "tau-room-noise": TauRoomNoisePayload;
  "tau-run-on": TauRunOnPayload;
  "tau-silence": TauSilencePayload;
  "tau-strike": TauStrikePayload;
  "tau-suspect-gap": TauSuspectGapPayload;
  "tau-suspect-seam": TauSuspectSeamPayload;
  "tau-suspect-sliver": TauSuspectSliverPayload;
  "tau-text-drift": TauTextDriftPayload;
  "tau-tight-seam": TauTightSeamPayload;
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
