/**
 * id-types.ts — the two ways a recording track is named, as distinct string types
 * (docs/coordinate-system.md, "Track names and media ref ids").
 *
 *   TrackName   the speaker's display name, lowercased ("host", "guest"). Keys the per-track
 *               scene clocks, label files, per-speaker energy and a finding's per-track spans.
 *   TrackRefId  a track's own media ref id (`ResolvedTrack.mediaRef.id`): the edit target of
 *               redact / restore / setTrackWords (`trackMediaRefId`).
 *   SeqRefId    a sequence's combined media ref id (`ResolvedSequence.mediaRef.id`): the
 *               target of rebuildSequenceAlignment and the other sequence-level edits.
 *
 * And, on the draft's side:
 *
 *   SpeakerKey  the speaker a draft line is read as (`speakerKey` in script.ts): the name on its
 *               label lowercased, or "narrator". Two lines are one speaker's when their keys match.
 *
 * A clip's `audioSegment.mediaRefId` can be either ref kind, so it stays a plain string.
 *
 * Plain strings at runtime. An `as*` marker is the only way a bare string becomes one, so
 * every claim is greppable. Type-only imports keep this safe for the browser bundle.
 */

declare const idBrand: unique symbol;

export type TrackName = string & { readonly [idBrand]: "track-name" };

/** Claim a string is a track name (resolved from the voice map, read from a label file or a
 *  request body). */
export const asTrackName = (s: string): TrackName => s as TrackName;

export type TrackRefId = string & { readonly [idBrand]: "track-ref" };
export type SeqRefId = string & { readonly [idBrand]: "sequence-ref" };

/** Claim a string is a track's media ref id (a request body, a fixture). */
export const asTrackRefId = (s: string): TrackRefId => s as TrackRefId;
/** Claim a string is a sequence's media ref id (a ref found to carry trackSceneIds). */
export const asSeqRefId = (s: string): SeqRefId => s as SeqRefId;

/** The one track an edit or a request is for. Never a name off the screen: a lane's label falls back to
 *  its recording's file name, which names no track. */
export type TrackTarget = { by: "mediaRef"; id: TrackRefId } | { by: "name"; name: TrackName };
export const trackById = (id: TrackRefId): TrackTarget => ({ by: "mediaRef", id });
export const trackByName = (name: TrackName): Extract<TrackTarget, { by: "name" }> => ({ by: "name", name });
/** As a message says it. */
export const trackSaid = (t: TrackTarget): string => (t.by === "name" ? t.name : t.id);

export type SpeakerKey = string & { readonly [idBrand]: "speaker-key" };

/** Claim a string is a draft speaker's key: lowercased already, or "narrator". */
export const asSpeakerKey = (s: string): SpeakerKey => s as SpeakerKey;
