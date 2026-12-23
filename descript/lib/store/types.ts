/**
 * store/types.ts — Edit description types for applyEdits.
 */

import type { RecDur, RefT, SeqT, TrackT } from "../clock-types.js";
import type { SeqRefId, TrackRefId } from "../id-types.js";
import type { TrackWord } from "../text-layer.js";
import type { WentWith } from "./anchors.js";

/** One separator of the stored sequence text, set by `setSequenceBreaks`: the trailing after the
 *  stored word `at` (storedWordKey) whose next word is `next`, `from` → `to`. Composition text
 *  citing the pair changes with it (lib/sequence-breaks.ts): without `comps`, where its own
 *  separator there is the same kind as `from` (break or not, or exactly `from` for a spacing
 *  change); with `comps` (an undo), exactly those compositions (by id), each to its own value.
 *  A composition can play the same words in several clips with separators of their own: `clips`
 *  holds each clip's (by clip id) where they differ, and a clip it does not name (cut since from
 *  one it does) takes the composition's. */
export interface SequenceBreak {
  at: string;
  next: string;
  from: string;
  to: string;
  comps?: Record<string, string>;
  clips?: Record<string, string>;
}

/** One word of a sequence's stored text as `setSequenceWords` holds it: its alignment entry
 *  exactly as stored (flags and key order included), its formatted text and what follows it. */
export interface StoredSequenceWord {
  align: import("../types.js").AlignmentWord<SeqT>;
  formatted: string;
  trailing: string;
}

/** A run of stored words to replace, between two words kept on both sides: `after` and `before`
 *  (storedWordKey; absent at the start or the end of the text). */
export interface SequenceWordStretch {
  after?: string;
  before?: string;
  from: StoredSequenceWord[];
  to: StoredSequenceWord[];
}

/**
 * One word of a sequence's STORED combined text and what followed it there, as a track silence
 * found it (lib/fst/action-log.ts records them on the lane). `at` and `next` name the word and
 * the word after it by `bare|start|end`, in sequence seconds to the millisecond. The stored text
 * need not be what a merge of the tracks writes (a word's track text can end in a paragraph
 * break the stored text lacks), and a word the silence removed comes back through the undo's
 * merge with the track's trailing: the undo's rebuild gives each such word, when it sits beside
 * the same next word again, THIS trailing instead.
 */
export interface StoredTrailing {
  at: string;
  next?: string;
  trailing: string;
}

/**
 * What a sequence held around a track silence that no merge writes back by itself, recorded on
 * the silence lane (lib/fst/action-log.ts) so the undo's rebuild can put it back exactly:
 *
 *   source  the `alignmentSource` entries over the window: the app builds them from every step
 *           of its merge, placeholders included, and our builder writes fewer, coarser runs;
 *           the silence splits its clip, so the runs of that clip's later words change too.
 *   words   a fingerprint of the alignment words those entries cover (sequenceWordsPrint): the
 *           entries go back only where the words are again the ones they were recorded over.
 *   comps   each composition clip citing the sequence near the removed words: its text, which
 *           can carry the composition's own case and punctuation; it goes back where the clip
 *           still spans the same stretch and the text pairs with the words there again.
 *   anchors each component of a composition (a heading, a card, a layer) that stood on one of the
 *           removed words, the middle of that word, and where in it (`into`, not on rows recorded
 *           before 2026-12-24, whose undo puts it at the word's start): the silence moves it to the
 *           nearest word left. Absent on rows recorded before 2026-12-23.
 */
export interface StoredAround {
  source: import("./alignment-source.js").AlignmentSourceEntry[];
  words: string;
  comps: { tauId: string; offset: RefT; duration: RecDur; text: string }[];
  anchors?: { id: string; at: SeqT; into?: import("./anchors.js").IntoWord }[];
}

export interface TauSpec {
  mediaRefId?: string;  // undefined for spacer taus / text-only taus
  offset?: RefT;        // on the clock of what it cites; omit for text-only taus (no audioSegment)
  duration?: RecDur;    // omit for text-only taus (no audioSegment)
  isBlocked?: boolean;
  speed?: number;
  gain?: number;
  text?: string;              // if omitted, applyEdits derives from alignment
  /**
   * When `text` is omitted (text derived from alignment), prepend this
   * string to the derived text. Used by build-composition-edits to attach
   * the leading "... " continuation marker on ellipsis-split pieces 2..N
   * so the dump → re-parse round-trip preserves the split.
   */
  prependText?: string;
  /**
   * When true, the derived/explicit text has any trailing "\n" stripped so
   * this tau renders contiguously with the next same-speaker tau as one
   * paragraph in Descript UI. Set on pieces 1..N-1 of an ellipsis-split.
   */
  continuesAsParagraph?: boolean;
  suppressAutoMerge?: boolean; // prevent Descript from auto-merging adjacent taus
  /** These five, on a `replaceTau`: left out = what a piece keeps of the clip it replaces
   *  (`keptByPieces`, lib/clip-piece.ts); given = this instead, `[]` for no effects, `{}` for no
   *  fades. An effect id already in use gets a new one. */
  effects?: import("../types.js").Effect[];
  channels?: import("../types.js").AudioSegment["channels"];
  ignoreAlignment?: boolean;
  audioFades?: Record<string, unknown>;
  videoFades?: Record<string, unknown>;
  isScriptClip?: boolean;     // text-only tau (no audioSegment)
  defaultSpeakerId?: string;  // voice speakerId: a script clip's, or an AI-voiced clip's
  /**
   * A clip as it once was, without its text (an undo's re-join, lib/fst/rejoin.ts): the new
   * tau takes every field of it (the mute flag, effects, speaker, the audio segment's other
   * fields, the text's attributes) but its text and its span, which come from this
   * spec as usual; its id too, when no other clip has it. The fields above are ignored when it is given. `blank`: the text it had, when it
   * had no words; the new tau takes it when it has none either.
   */
  clip?: Omit<import("../types.js").Tau, "text"> & { attributes?: import("../types.js").Tau["text"]["attributes"]; blank?: string };
}

/** A `TauSpec` by kind. What reads one gets its kind from `isRecordingSpec` or from its maker;
 *  `replaceTau` holds the open `TauSpec`, because a stored action log row does. */
export type RecordingSpec = TauSpec & { mediaRefId: string; offset: RefT; duration: RecDur };
/** Silence that holds time open (lib/spacer.ts). */
export type SpacerSpec = TauSpec & { mediaRefId?: undefined; offset: RefT; duration: RecDur };
/** A line with no audio: an unmatched narration line, a script clip. */
export type TextSpec = Pick<TauSpec, "text" | "isBlocked" | "isScriptClip" | "defaultSpeakerId"> & { mediaRefId?: undefined; offset?: undefined; duration?: undefined };

/** Does this spec play a span of a recording (of `mediaRefId`, when given)? */
export const isRecordingSpec = (s: TauSpec, mediaRefId: string | undefined = s.mediaRefId): s is RecordingSpec =>
  !!mediaRefId && s.mediaRefId === mediaRefId && s.offset !== undefined && s.duration !== undefined;

/** Marker anchored to a tau (appears on noAudioTrack as a heading label). */
export interface MarkerSpec {
  text: string;         // e.g. "## Introduction"
  tauIndex: number;     // index into the specs array for the anchor tau
}

/** Card boundary anchored to a tau (scene break in Descript). */
export interface CardBoundarySpec {
  tauIndex: number;     // index into the specs array for the anchor tau
}

export type Edit =
  | {
      type: "replaceTau";
      tauId: string;
      newTaus: TauSpec[];  // 0 = remove, 1 = update, 2+ = split
      /** The clip's outer edges were MOVED (a trim), so the outermost pieces keep its fades.
       *  Left out, an edge no piece reaches any more was cut off, and its fade with it
       *  (`keptByPieces`, lib/clip-piece.ts). */
      trim?: boolean;
    }
  | {
      type: "addComposition";
      name: string;
      specs: (RecordingSpec | TextSpec)[];
      registerInFolder?: boolean;    // add to rootCompositionFolder.items
      addCardBoundary?: boolean;     // add cardBoundaryComponent anchored to first tau
      markers?: MarkerSpec[];        // heading markers on noAudioTrack
      cardBoundaries?: CardBoundarySpec[];  // card boundaries at specific taus
      videoMetadata?: { width: number; height: number; framerateNumerator: number; framerateDenominator: number };
      /** Track scene whose picture every card shows (video only). Defaults to the doc's
       *  first sequence scene with videoMetadata. */
      sequenceSceneId?: string;
    }
  | {
      /** Give every effect object carrying `effectId` AFTER THE FIRST a fresh id.
       *  Repairs the document-level "Multiple effect objects with the same id"
       *  rejection, which blocks editing across the entire project. */
      type: "remintDuplicateEffectIds";
      effectId: string;
    }
  | {
      /** Give every card layer carrying `layerId` AFTER THE FIRST a fresh id. Repairs the
       *  document-level "Multiple cardLayer objects with the same id" rejection. */
      type: "remintDuplicateCardLayerIds";
      layerId: string;
    }
  | {
      /** Make a VIDEO composition's card show `sequenceSceneId` through a layer sourced from the
       *  composition itself: a visible layer still naming another composition (a copy made before
       *  2026-09-26) is re-pointed, one showing a scene with no video is re-targeted, and a card
       *  with no usable layer gets a fresh full-frame one. Fix for comp-video-card-no-source. */
      type: "setVideoCardSource";
      compositionId: string;
      cardId: string;
      sequenceSceneId: string;
    }
  | {
      /** Put one anchor track of a composition back into Descript's component order (lib/
       *  component-order.ts): a stable sort by resolved anchor time, then strictly increasing
       *  tiebreakers where a tie or decrease remains. Anchors are untouched — only array position
       *  and sortTiebreaker change. Fix for comp-components-unordered ("Components are in
       *  incorrect order", which rejects the whole document at load). */
      type: "sortCompositionComponents";
      compositionId: string;
      track: import("../component-order.js").OrderedTrack;
    }
  | {
      /** Replace a composition's ENTIRE heading-marker set. Existing markers are
       *  dropped and these written in their place, so headings can be added, moved
       *  and removed — not just relabelled. Card boundaries are untouched.
       *  `id`: a marker the composition has, which stays that marker with this place and text.
       *  `location`: the character of the clip's text it stands on; left out, the clip's start. */
      type: "setMarkers";
      compositionId: string;
      markers: { tauId: string; text: string; location?: number; id?: string }[];
    }
  | {
      /** Rewrite existing heading-marker labels in place. Anchors are untouched —
       *  only `text` changes — so section POSITIONS survive exactly as editing left
       *  them and just the published wording is updated. */
      type: "setMarkerTexts";
      compositionId: string;
      /** `from`: the label it must have now, or the edit is refused (what an undo names) */
      texts: { id: string; text: string; from?: string }[];
    }
  | {
      /** Replace the text of one tau in a standalone Transcript (doc.transcripts) — the
       *  per-file transcript replaceTau doesn't reach. Text only: no timing changes. */
      type: "setTranscriptTauText";
      tauId: string;
      text: string;
    }
  | {
      // Change the trailing (the spacing after a word: " ", "\n", …) of named words on ONE
      // track scene, and nothing else. Each word is named by recording time + bare word, with
      // the trailing it must have now (`from`) and the one it gets (`to`). Only the clips holding
      // them are re-rendered, each from its own text; the recording's alignment, its own
      // transcript and the sequence are untouched (unlike setTrackWords, which rewrites the
      // alignment and re-renders the transcript). All or nothing: a word that is not on the
      // track, sits in two clips, or has another trailing than `from` fails the whole edit, named.
      // Its inverse is the same edit with from/to swapped (lint track-speaker-change-break).
      type: "setTrackTrailings";
      trackMediaRefId: TrackRefId;
      sceneId: string;
      words: TrailingChange[];
    }
  | {
      type: "setSceneEffects";
      sceneId: string;
      effects: import("../types.js").Effect[];
    }
  | {
      type: "copyComposition";
      sourceCompositionName: string;
      newName?: string;
    }
  | {
      type: "deleteComposition";
      compositionId?: string;   // either id...
      compositionName?: string; // ...or name (resolved to id at apply time)
    }
  | {
      // FULL-FIDELITY track replace — the T4 primitive of clean-into-descript.md, and the
      // ONLY track-STT edit (the old count-locked setWord / setTrackTranscript were retired
      // with the clean-import path). Replaces the whole
      // track from timed `FormattedWord[]`: it sets `mediaRef…voiceover.metadata.alignment`
      // wholesale (bare/start/end/speaker), then re-renders every scene tau + the standalone
      // Transcript from the words at least half inside the tau's audio span (formatted +
      // trailing). Count-FREE and time-placed, so it carries corrections, merges (N→1), splits
      // (1→N) and paragraph breaks (the `\n` lives in `trailing`) in one pass. Pair with a
      // trailing rebuildSequenceAlignment to roll up into the combined sequence + compositions.
      type: "setTrackWords";
      trackMediaRefId: TrackRefId;
      newWords: TrackWord[];
    }
  | {
      // Remove named feature flags from a composition's `features` map (deleting
      // the map when it empties). Descript writes e.g. `shorten_word_gaps: true`
      // when its AI feature is APPLIED to a comp; the flag itself later crashes the
      // editor when the feature is reopened (see lint rule comp-shorten-gaps-flag).
      type: "removeCompositionFeatures";
      compositionId: string;
      features: string[];
    }
  | {
      // Sequence time stretched by `delta` at sequence point `at` (a spread's paired
      // silence insert, or its removal with a negative delta): renumber, IN ONE PASS,
      // every composition clip that pins one of these sequences by value — offsets
      // at/after `at` move +delta; a span containing `at` grows +delta. Clip ids,
      // text, attributes and all other fields are untouched; the caller's trailing
      // rebuildSequenceAlignment re-derives the text. Replaces the one-replaceTau-per-
      // downstream-clip form (3,700 edits on a full episode, each re-finding its tau
      // and re-carving text under the immer proxy — ~10s of a spread's wall time).
      type: "stretchCompReferences";
      sequenceMediaRefIds: SeqRefId[];
      at: SeqT;
      delta: number;
    }
  | {
      /** Replace stretches of the stored sequence text's words (and their alignment entries),
       *  the alignmentSource block around them and the composition clips over them, each from →
       *  to. `descript edit reset-sequence-words`; its own inverse, swapped (lib/sequence-words.ts). */
      type: "setSequenceWords";
      sequenceMediaRefId: SeqRefId;
      stretches: SequenceWordStretch[];
      source?: { from: import("./alignment-source.js").AlignmentSourceEntry[]; to: import("./alignment-source.js").AlignmentSourceEntry[] };
      comps?: { tauId: string; from: string; to: string }[];
    }
  | {
      /** Set separators of the stored sequence text, words untouched (no re-merge), and the
       *  same separators in composition text citing them. `descript edit reset-sequence-breaks`;
       *  its own inverse (lib/sequence-breaks.ts). */
      type: "setSequenceBreaks";
      sequenceMediaRefId: SeqRefId;
      breaks: SequenceBreak[];
    }
  | {
      // Rebuild a sequence's combined alignment from per-track alignments,
      // applying cross-talk dedup. Recovers words that Descript's original
      // merger silently dropped due to upstream overlong alignment words.
      // Cascades into all compositions referencing the sequence (refreshes tau text).
      // `preserveCompText: true` skips the comp tau text rewrite — used when
      // a prior cascade already set comp text from resolved alignment, and
      // re-rendering from `merged` would clobber comp-level paragraph formatting.
      // `full: true` re-derives the WHOLE sequence (with our roll-up: the app's merge, lib/text/app-rollup.ts, on rule-2 inputs).
      // Default is partial: only spans whose track words changed in this batch are re-merged;
      // the stored words are kept everywhere else.
      // `spans` (sequence seconds) are re-merged too even though no track word changed there —
      // a repair of the stored words at known spots (seq-stored-vs-rebuilt), not a full re-merge.
      // Never pair `full` with `preserveCompText`: a full re-merge changes words inside comp
      // taus, so keeping their old text is drift by construction.
      // `storedTrailing`: what the stored text had after some words, put back exactly (an undo
      // of a track silence; see StoredTrailing). Partial rebuilds only.
      type: "rebuildSequenceAlignment";
      sequenceMediaRefId: SeqRefId;
      preserveCompText?: boolean;
      full?: boolean;
      spans?: [SeqT, SeqT][];
      storedTrailing?: StoredTrailing[];
      /** What the sequence held around a silence being undone (StoredAround). Partial rebuilds only. */
      storedAround?: StoredAround[];
    }
  | {
      /**
       * Lay an AUDIO-ONLY clip of `mediaRefId` [offset, offset+duration) on a composition as a
       * pinned layer that starts where `anchorTauId` starts — the app's "add media as a layer"
       * with the video channel off. Writes one `PinScene` (doc.pinScenes) holding the clip and
       * one `sceneComponent` on the composition's `pins` track anchored to the tau at location 0,
       * exactly the structure the Descript app writes (see PinComponent / PinScene in lib/types.ts
       * for the app-made projects this mirrors). The clip's text is carved from the ref's
       * alignment for the span so it pairs word-for-word whatever scene types Descript's validity
       * check reaches. Ids are deterministic (seeded off the anchor tau + span), so re-applying the
       * same pin is refused rather than duplicated. The verb behind `descript patch-word`.
       */
      type: "addAudioPin";
      compositionId: string;
      anchorTauId: string;
      mediaRefId: string;
      /** Source seconds in the ref's own clock (audioSegment.offset space). */
      offset: RefT;
      duration: RecDur;
      /** Layer name in the app's timeline; defaults to the media's display name. */
      name?: string;
      gain?: number;
      /** Fade in AND out, seconds, written as the app writes a clip fade (negative duration,
       *  shape 0 — observed on a real video project, 2026-09-26). 0/undefined = none. */
      fade?: number;
    }
  | {
      /**
       * A MUSIC LAYER: an audio-only clip of `mediaRefId` (a dropped WAV) pinned on a composition,
       * anchored by tau + CHARACTER INDEX + a fractional-second nudge — the shape today's Descript
       * app writes when a WAV is dropped on the timeline as a layer (captured 2026-10-23 on the
       * throwaway clone a41f0de1; test/fixtures/music-layer/app-made-layer.slim.json). Differs from
       * `addAudioPin` (patch-word) in: positive, independent `audioFades`; optional volume
       * automation (`audioSegment.effects[] = {type:"volume", keyframes}`); the component carries
       * `endAnchor: endOfComposition`, `location` and `offsetFromBaseTime`; the scene has no cues
       * track and no `channels` flag; the clip text is "" when the ref has no words. Ids are
       * deterministic (seeded off anchor + nudge + ref + span + `seed`), so re-applying the same
       * layer is refused. Built by lib/music-beds.ts (`descript beds`).
       */
      type: "addMusicLayer";
      compositionId: string;
      anchorTauId: string;
      /** Character index into the anchor tau's `text.string` (an integer caret position). */
      location: number;
      /** How far from the anchor it starts, in seconds of the anchor clip's recording; signed. */
      offsetFromBaseTime: RecDur;
      mediaRefId: string;
      /** Source seconds of the ref (audioSegment.offset space). */
      offset: RefT;
      duration: RecDur;
      name?: string;
      /** audioSegment.gain (linear). Default 1. */
      gain?: number;
      /** Seconds, POSITIVE (today's app form). 0/undefined = no fade on that edge. */
      fadeIn?: number;
      fadeOut?: number;
      /** Volume automation: `offset` = seconds into the clip, `value` = linear gain multiplier.
       *  Written on the recording's clock, as the app keeps them. */
      keyframes?: { offset: number; value: number }[];
      /** Disambiguates two otherwise identical layers in one plan (part of the id seed). */
      seed?: string;
    }
  | {
      /**
       * Register a media file in the document: push `mediaRef` into the media library and the root
       * media-file folder, and (when given) its per-file `transcript` scene into `transcripts` and
       * the root media folder — what the app writes for a dropped file and what create-project
       * writes for each recording. Every id is in the payload (minted by the caller, never here).
       * Refused when a ref with that id already exists. Built by lib/media-ref.ts.
       */
      type: "addMediaRef";
      mediaRef: import("../types.js").MediaRef;
      transcript?: import("../types.js").Transcript;
    }
  | {
      /**
       * Register a new sequence over recordings already in the media library: its track scenes
       * (`sequenceScenes`), its combined ref (the media library, filed in the "Sequences" folder)
       * and its combined transcript (`transcripts`, the root media folder) — the shapes
       * create-project has always written. Every id is in the payload (minted by the caller,
       * never here). The combined text, alignment and alignmentSource are NOT written here: the
       * ref carries a one-word placeholder alignment so it resolves as a sequence, and a
       * `rebuildSequenceAlignment` after it derives them. Refused when an id is already taken or a
       * track plays a ref that is not in the library. Built by lib/add-sequence.ts.
       */
      type: "addSequence";
      scenes: import("../types.js").SequenceScene[];
      mediaRef: import("../types.js").MediaRef;
      transcript: import("../types.js").Transcript;
    }
  | {
      /**
       * Remove a sequence: exactly what `addSequence` (and the app's CREATE_SEQUENCE) makes —
       * its combined ref and that ref's "Sequences" folder entry, the combined transcript(s)
       * voicing the ref and their root-media-folder entries, and the track scenes the ref lists
       * in `audio.trackSceneIds`. The recordings the tracks play (raw refs, their per-file
       * transcripts, voices) are shared with other sequences and are never touched. Refused when
       * anything else still plays the combined ref (a composition, pin or other scene clip), a card
       * still shows one of its track scenes, or
       * another sequence lists one of its track scenes. Planned by lib/delete-sequence.ts.
       */
      type: "deleteSequence";
      sequenceMediaRefId: SeqRefId;
    }
  | {
      // Grow (or shrink) a sequence's recorded length metadata after a
      // length-CHANGING track-scene edit (spread). Redact-style edits are
      // length-preserving and never needed this; a spread inserts real time, so
      // the sequence mediaRef's audio.duration and the combined transcript's
      // clips must stretch by the same delta, at the same point, or Descript shows a ragged
      // sequence. The track scenes themselves need nothing — their lengths are
      // the sum of their taus.
      type: "adjustSequenceDuration";
      sequenceMediaRefId: SeqRefId;
      /** where the time was put in or taken out, on the sequence clock */
      at: SeqT;
      deltaSeconds: number;
    }
  | {
      /** Reorder a composition's clips: lift the `tauIds` (in the order given) out of the
       *  timeline and reinsert them as one block before `beforeTauId` (null = the end). The
       *  taus themselves are untouched — same ids, spans and text — so nothing is carved and
       *  no text can drift; anchors follow their source words via the batch reanchor. All ids
       *  must sit in the same composition. */
      type: "moveTaus";
      tauIds: string[];
      beforeTauId: string | null;
    }
  | ({
      /** Insert new composition clips right after `afterTauId`, or right before `beforeTauId` (the only
       *  way to the front), leaving that tau untouched. Text
       *  is carved from the source alignment for each spec's own span (as replaceTau does), or is
       *  the words of the recording it names when that is not the anchor's; ids
       *  are deterministic off the anchor. Restores audio a cut removed (comp-push). */
      type: "insertTaus";
      newTaus: TauSpec[];
    } & ({ afterTauId: string; beforeTauId?: undefined } | { beforeTauId: string; afterTauId?: undefined }))
  | {
      /** Put clips that were taken out of a composition back, before the clip they stood before
       *  (null = the end): each spec holds the clip as it was (`clip`) and its text. The undo of a
       *  cut that took a clip whole. */
      type: "restoreTaus";
      compositionId: string;
      beforeTauId: string | null;
      newTaus: (RecordingSpec & Required<Pick<TauSpec, "clip" | "text">>)[];
      /** What stood on the composition's clips and went with the last of them. */
      wentWith?: WentWith;
    }
  | {
      /** Re-anchor existing heading markers, cards or layers (by component id) to a tau + character location,
       *  keeping every other field, then restore component order. Moves a section boundary
       *  without touching audio (comp-push), or gives back the one a cut moved off its word (an undo). */
      type: "setMarkerAnchors";
      compositionId: string;
      anchors: { markerId: string; tauId: string; location: number; tie?: number }[];
    };

/** One word's trailing change in a `setTrackTrailings` edit: the word by recording time + bare word. */
export interface TrailingChange {
  startTime: TrackT;
  bare: string;
  from: string;
  to: string;
}

/** The undo of a `setTrackTrailings`: the same words, each back to the trailing it had. */
export function invertTrailings(edit: Extract<Edit, { type: "setTrackTrailings" }>): Edit {
  return { ...edit, words: edit.words.map((w) => ({ ...w, from: w.to, to: w.from })) };
}
