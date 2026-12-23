/**
 * Shared types for Descript document structures, API responses,
 * and the audio/composition pipeline.
 */

import { asRef, type PlayDur, type RecDur, type RefT, type SeqT, type TrackT } from "./clock-types.js";
import type { SeqRefId, TrackRefId } from "./id-types.js";
import type { CompWord, RawWord, RefWords, TrackWord, SeqWord } from "./text-layer.js";
import type { MatchPath } from "./build/match-quote.js";

// ─── Branded scalar types ───────────────────────────────────────────────────
//
// Plain `number` is too permissive for the matcher: callers can swap a
// confidence (0..1) for an audio time (seconds) without TS catching the bug.
// Brand the meaningful scalars so signatures self-document.
//
// Casting:
//   - At system boundaries (alignment ingestion, literal scores), call
//     `asAudioTime(n)` / `asConfidence(n)` — single-line readable.
//   - Internal arithmetic returns plain `number`; cast back when building a
//     branded value (e.g. `MatchResult.startTime`).

export type AudioTime = RefT;
export type Confidence = number & { readonly __brand: "Confidence" };

export const asAudioTime = asRef;
export const asConfidence = (n: number): Confidence => n as Confidence;

/**
 * Speaker IDs. Two semantically different strings travel as `string` in the
 * matcher: the alignment-side opaque ID (e.g. `"speaker-0"` from the recording)
 * and the draft-side label (e.g. `"host"` from the markdown). They are never
 * interchangeable — a `SpeakerId` is matched against `voice.speakerId`, a
 * `SpeakerLabel` is a Map key in `speakerMapping`. We brand `SpeakerId` because
 * it's the one that gets passed into matchers; `SpeakerLabel` stays as
 * `string` to avoid contagion through the doc model.
 */
export type SpeakerId = string & { readonly __brand: "SpeakerId" };
export const asSpeakerId = (s: string): SpeakerId => s as SpeakerId;

/**
 * `SpeakerAlignment` is alignment filtered to one speaker (used by all cascade
 * Steps after the 2026-05 deletion of wide-context). A recording's own words are
 * `RawWord` (lib/text-layer.ts).
 */
export type SpeakerAlignment = AlignmentWord<RefT>[] & { readonly __brand: "SpeakerAlignment" };

export const asSpeakerAlignment = (a: AlignmentWord<RefT>[]): SpeakerAlignment => a as SpeakerAlignment;

// ─── Alignment / voiceover ──────────────────────────────────────────────────

export interface AlignmentWord<C extends number = number> {
  word: string;
  startTime: C;
  endTime: C;
  speaker?: { speakerId: string };
  attrs?: number;
  tag?: string;
  extra?: unknown;
}

/** An alignment word's flags, as `FormattedWord.flags` carries them (lib/text/formatted-word.ts
 *  `wordFlags`). */
export type WordFlags = Pick<AlignmentWord, "attrs" | "tag" | "extra">;

/** An alignment word paired with its formatted text representation.
 *  Alignment gives timing; formatted gives display text (punctuation, caps).
 *  `trailing` is whitespace after the word (" ", "\n", or ""). */
export interface FormattedWord<C extends number = number> {
  bare: string;
  formatted: string;
  /** On clock `C`: a track's words are TrackT, a sequence's SeqT, a composition's the clip
   *  clock (RefT). The bare default is for words whose clock the holder does not fix. */
  startTime: C;
  endTime: C;
  speaker?: { speakerId: string };
  trailing: string;
  /** The alignment word's own flags (`attrs`, `tag`, `extra`) as its source holds them, an
   *  explicit 0 included; absent when the source word has none. Carried so a word written back
   *  into an alignment (the sequence's, by the roll-up) keeps them: the app's filler mark is
   *  `attrs` bit 4, and a restored word without it is not the word that was there. */
  flags?: WordFlags;
  energy?: number;
  otherTrackEnergy?: number;
  trackIndex?: number;
}

export interface VoiceoverMetadata {
  voRefMetadataVersion?: number;
  /** Written by `storeWords` (lib/doc-helpers.ts) only: the text of every clip that plays the media,
   *  and a sequence's rolled-up words, say the same as this list. */
  readonly alignment?: AlignmentWord[];
  recognitionChunkBoundaries?: unknown[];
  readonly alignmentSource?: unknown[];
  assetJson?: { url: string };
}

export interface Voiceover {
  metadata?: VoiceoverMetadata;
  speakerId?: string;
  type?: string;
  transcriptionType?: string;
  transcriptionLanguage?: string;
  transcriptReceiptId?: string;
  recognitionFailed?: boolean;
  regenerateRecognition?: boolean;
  wasImportedForAlignment?: boolean;
  wasRecordedInDescript?: boolean;
  fillerWordsDetected?: boolean;
}

// ─── Audio energies ─────────────────────────────────────────────────────────

export interface RmsChunk {
  offset: number;
  length: number;
  rmsValuesEncoded: string;
}

export interface AudioEnergies {
  hz: number;
  rmsValuesEncoded: RmsChunk[];
}

// ─── Media refs ─────────────────────────────────────────────────────────────

export interface MediaRefAudio {
  trackSceneIds?: string[];
  energies?: AudioEnergies;
  duration: number;
  channelCount?: number;
  localAssetKey?: string;
  defaultVoiceId?: string;
  diarizationRequested?: boolean;
  appliedDiarizationWizardResult?: boolean;
  roomtoneRequested?: boolean;
}

export interface MediaRef {
  id: string;
  assetGuid?: string;
  guid?: string;
  voiceover?: Voiceover;
  audio?: MediaRefAudio;
  video?: Record<string, unknown>;
  source?: string;
  isGlobalAsset?: boolean;
  isBounced?: boolean;
  asset?: { guid: string };
  assetKey?: string;
  assetJson?: Record<string, unknown>;
  name?: string;
  displayName?: string;
  visualRole?: string;
  visualRoleSource?: string;
}

// ─── Effects ────────────────────────────────────────────────────────────────

export interface Effect {
  id?: string;
  type: string;
  keyframes: { offset: number; value: unknown[] }[];
  isDisabled: boolean;
}

// ─── Tau / composition types ────────────────────────────────────────────────

/** What a clip plays. `C` is the clock `offset` is on: its own media's, whichever that is, unless the
 *  holder says (a track scene's clips cite recordings: `TrackTau`). */
export interface AudioSegment<C extends RefT = RefT> {
  mediaRefId?: string;
  offset: C;
  duration: RecDur;
  gain?: number;
  speed?: number;
  suppressAutoMerge?: boolean;
  effects?: Effect[];
  videoFades?: Record<string, unknown>;
  audioFades?: Record<string, unknown>;
  /**
   * Which channels of the referenced media this clip plays. Unset = both. `"audio"` makes a
   * clip of a VIDEO file audio-only (the app's detached-audio layer): Descript's media-type
   * test for a tau is `ref.video && channels !== "audio"` → video, else `ref.audio &&
   * channels !== "video"` → audio (chunk-5007/3566.js `WF`/`DK`, 6884.js `cE`/`SV`).
   */
  channels?: "audio" | "video";
}

/**
 * A styled character range on a tau's text. The only kind seen in the wild is
 * `{name: "highlight", value: "0x:highlight:<colour>"}` — the id of an entry in
 * `DescriptDocument.highlighters`, written when someone highlights text in the
 * Descript app. `range` is in CHARACTERS of `text.string`.
 *
 * Nothing in this codebase makes a new highlight (every clip we build starts `[]`).
 * `replaceTau` carries a clip's highlights onto its pieces as the Descript app does
 * (`lib/text-attributes.ts`): they stay on the words left at the clip's start or end,
 * and a trim that moves both edges in one step loses them. So `dump --highlights`
 * reports what survives the edits, not always what was originally marked.
 */
/** One entry of the document's highlight palette. `color` is [r,g,b,a] 0–255. */
export interface Highlighter {
  id: string;
  name: string;
  color: [number, number, number, number];
}

export interface TextAttribute {
  attribute: { name: string; value: string };
  range: { location: number; length: number };
}

export interface Tau<C extends RefT = RefT> {
  id: string;
  text: { string: string; attributes: TextAttribute[] };
  audioSegment?: AudioSegment<C>;
  ignoreAlignment?: boolean;
  isBlocked?: boolean;
  isScriptClip?: boolean;
  defaultSpeaker?: { speakerId: string };
}
/** A track scene's clip: its offset is a time in the recording. */
export type TrackTau = Tau<TrackT>;

/**
 * The kinds of tau. The wire has no tag for them: a recording's clip has an audio segment that
 * cites a recording, a spacer has one that cites none (lib/spacer.ts), and text alone (a script
 * clip, narration not recorded yet) has no segment. So `Tau` stays as the app writes it, and
 * code that needs one kind asks with a guard, once, and takes the narrowed type as its parameter.
 *
 * `T` is for clips that are not a whole `Tau` (the text layer's own, a recorded one).
 */
interface TauAudio {
  audioSegment?: { mediaRefId?: string };
}
/** A tau that takes time on its timeline: a recording's clip or a spacer. */
export type TimedTau<T extends TauAudio = Tau> = T & { audioSegment: NonNullable<T["audioSegment"]> };
/** A tau whose audio is a recording's. It may be struck through or muted:
 *  `isActiveAudioTau` (lib/coordinate-clock.ts) asks whether it counts. */
export type AudioTau<T extends TauAudio = Tau> = T & {
  audioSegment: NonNullable<T["audioSegment"]> & { mediaRefId: string };
};
export function isTimedTau<T extends TauAudio>(tau: T): tau is TimedTau<T> {
  return !!tau.audioSegment;
}
export function isAudioTau<T extends TauAudio>(tau: T): tau is AudioTau<T> {
  return !!tau.audioSegment?.mediaRefId;
}
/** The recording's clip at `index`, for a plan that names clips by their place. */
export function audioTauAt<C extends RefT>(taus: readonly Tau<C>[], index: number): AudioTau<Tau<C>> {
  const tau = taus[index];
  if (!tau || !isAudioTau(tau)) throw new Error(`clip #${index} of ${taus.length} is not a recording's clip`);
  return tau;
}

export interface TauAnchor {
  tauId: string;
  location: number;
}

export interface MarkerComponent {
  type: "markerComponent";
  id: string;
  text: string;
  tauAnchor: TauAnchor;
  offsetFromBaseTime?: RecDur;
  offsetFromAnchor?: number;
  sortTiebreaker?: number;
  isBlocked?: boolean;
  baseType?: string;
  shortName?: string;
}

export interface CardBoundaryLayer {
  id: string;
  effects: Effect[];
  isHidden: boolean;
  isLocked: boolean;
  sourceSceneId: string;
  sequenceSceneId: string;
}

export interface CardBoundaryComponent {
  type: "cardBoundaryComponent";
  id: string;
  tauAnchor: TauAnchor;
  offsetFromBaseTime?: RecDur;
  offsetFromAnchor?: number;
  sortTiebreaker?: number;
  isBlocked?: boolean;
  baseType?: string;
  shortName?: string;
  layers?: CardBoundaryLayer[];
  effects?: Effect[];
  videoFades?: Record<string, unknown>;
}

/**
 * A pinned layer: the component on a composition's `timeline.pins` track that places a
 * {@link PinScene} at a point of the script. On disk its `type` is `"sceneComponent"` (the
 * app's `pinComponent` enum encodes to that string). Verified against two app-made pins
 * (in two real projects, 2026-09-27):
 * `{type:"sceneComponent", id, offsetFromBaseTime:0, offsetFromAnchor:0, tauAnchor:{tauId,
 * location:0}, sortTiebreaker:1, isBlocked:false, baseType:"trackComponent",
 * shortName:"component", sceneId, endAnchor?}`. `endAnchor` stretches the layer to a card
 * boundary or the composition end; absent, the layer plays for its scene's own length.
 */
export interface PinComponent {
  type: "sceneComponent";
  id: string;
  offsetFromBaseTime?: RecDur;
  offsetFromAnchor?: number;
  tauAnchor: TauAnchor;
  sortTiebreaker?: number;
  isBlocked?: boolean;
  baseType?: string;
  shortName?: string;
  /** The {@link PinScene} (in `doc.pinScenes`) this layer plays. */
  sceneId: string;
  endAnchor?: { type: "endOfComposition" } | { type: "cardBoundary"; cardBoundaryId: string };
  fillBehavior?: string;
}

export interface TrackComponent {
  type: string;
  id: string;
  components: (MarkerComponent | CardBoundaryComponent | PinComponent | Record<string, unknown>)[];
}

export type TrackComponentEntry = TrackComponent["components"][number];

export function isMarkerComponent(c: TrackComponentEntry): c is MarkerComponent {
  return (c as MarkerComponent).type === "markerComponent";
}

export interface SuperTau<C extends RefT = RefT> {
  id: string;
  type?: string;
  taus: Tau<C>[];
  effects?: Effect[];
  gain?: number;
  pan?: number;
}

export interface Timeline<C extends RefT = RefT> {
  id: string;
  superTau: SuperTau<C>;
  noAudioTrack?: TrackComponent;
  LEGACY_voiceoverMetadataTrack?: TrackComponent;
  pins?: TrackComponent;
  cues?: TrackComponent;
  cards?: TrackComponent;
}

// ─── Scenes ─────────────────────────────────────────────────────────────────
//
// Descript document model vs UI terminology:
//
//   UI "sequence"      = a group of tracks with shared EQ/volume/effects.
//                        Represented in the document as a Transcript (type below)
//                        with its own mediaRefId. Compositions reference this
//                        mediaRefId — that's how "go to source" navigates to
//                        the sequence, and how sequence edits flow through.
//
//   UI "track"         = an individual audio/video file within a sequence.
//                        Represented as a SequenceScene (doc.sequenceScenes[]).
//                        Has its own mediaRefId pointing to the raw file.
//
//   doc.transcripts[]  = includes both per-track transcripts AND combined
//                        "sequence" transcripts (named "trackA and trackB").
//                        The combined transcript's mediaRefId is what
//                        compositions should use in their taus.
//
//   doc.sequenceScenes[] = individual tracks. Do NOT use their mediaRefId
//                          in composition taus — that bypasses the sequence
//                          and Descript will show clips as "from file".

export interface SceneBase<C extends RefT = RefT> {
  id: string;
  name?: string;
  timeline: Timeline<C>;
  effects?: Effect[];
  gain?: number;
  pan?: number;
  isMuted?: boolean;
  isSoloed?: boolean;
}

export interface Composition extends SceneBase {
  type?: "composition";
  suppressRoomtone?: boolean;
  changedSinceLastPublish?: boolean;
  isVideo?: boolean;
  features?: Record<string, unknown>;
  videoMetadata?: {
    width: number;
    height: number;
    framerateNumerator: number;
    framerateDenominator: number;
    [key: string]: unknown;
  };
}

/**
 * Individual track within a sequence (UI calls these "tracks", not "sequences").
 * This is **layer 2** of the four-layer model (see docs/document-format.md → "The four layers"):
 * the cut/arrangement layer. Its taus reference ranges of a **layer-1 source `MediaRef`**, and that
 * source ref is SHARED — the same recording can back `SequenceScene`s in multiple sequences, so an
 * edit to the source alignment propagates to all of them.
 * NOTE: the on-disk `type` string is `"sequence"`, not `"sequenceScene"` (verified against live docs).
 */
export interface SequenceScene extends SceneBase<TrackT> {
  type?: "sequence";
  suppressRoomtone?: boolean;
  includeTranscript?: boolean;
  videoMetadata?: {
    width: number;
    height: number;
    framerateNumerator: number;
    framerateDenominator: number;
    [key: string]: unknown;
  };
}

/**
 * A pinned layer's own scene (`doc.pinScenes[]`, on-disk `type: "pin"`) — the clip(s) a
 * {@link PinComponent} plays on top of the script. Same shape as a track scene (a timeline
 * whose taus reference media, the five anchor tracks, gain/pan/mute), created by the app
 * with the anchor composition's gain/pan/mute/videoMetadata copied onto it (chunk-5007/
 * 57164.js `sU` → 31526.js `HG`) and NOT registered in any folder (98313.js `je` returns
 * early for Pin). The app-made examples this was verified against are the ones named on
 * {@link PinComponent}. `headTransition`/`tailTransition`/`presetAnimations` appear only on
 * visual pins.
 */
export interface PinScene extends SceneBase {
  type: "pin";
  suppressRoomtone?: boolean;
  videoMetadata?: {
    width: number;
    height: number;
    framerateNumerator: number;
    framerateDenominator: number;
    [key: string]: unknown;
  };
  headTransition?: unknown;
  tailTransition?: unknown;
  presetAnimations?: unknown;
}

/** Transcript scene — includes per-track transcripts and combined sequence transcripts. */
export interface Transcript<C extends RefT = RefT> extends SceneBase<C> {
  type?: "transcript";
  transcriptVoiceoverRefId: string;
  suppressRoomtone?: boolean;
  videoMetadata?: {
    width: number;
    height: number;
    framerateNumerator: number;
    framerateDenominator: number;
    duration?: number;
    [key: string]: unknown;
  };
}

// ─── Voices / folders / validity ────────────────────────────────────────────

export interface Voice {
  id: string;
  name: string;
  type?: string;
  speakerId?: string;
  color?: string;
}

export interface FolderItem {
  id: string;
  type: string;
}

export interface Folder {
  id: string;
  name: string;
  items: FolderItem[];
  type?: string;
}

export interface MediaLibrary {
  mediaRefs: MediaRef[];
}

export interface DocumentValidity {
  version: number;
  isAlignmentValid: boolean;
}

// ─── Top-level document ─────────────────────────────────────────────────────

export interface DescriptDocument {
  documentVersion: number | string;
  projectId: string;
  mediaLibrary: MediaLibrary;
  compositions: Composition[];
  sequenceScenes?: SequenceScene[];
  voices?: Voice[];
  /** The highlight PALETTE (12 named colours), not the marks — those are
   *  {@link TextAttribute} ranges on individual taus. */
  highlighters?: Highlighter[];
  rootFolder?: Folder;
  rootCompositionFolder?: Folder;
  rootMediaFileFolder?: Folder;
  rootSceneFolder?: Folder;
  rootMediaFolder?: Folder;
  transcripts: Transcript[];
  pinScenes?: PinScene[];
  restorableScenes?: unknown[];
  validity?: DocumentValidity;
  settings?: unknown;
  model?: unknown;
  isTutorial?: boolean;
  isStoryboard?: boolean;
  format?: unknown;
  clientId?: string;
  clientName?: string;
  clientOS?: string;
  features?: Record<string, unknown>;
}

// ─── Commit types ───────────────────────────────────────────────────────────

export interface CommitMetadata {
  edit?: { message?: string };
  app?: { version: string; name: string; variant?: string };
  client?: {
    id: string;
    timestamp: string;
    storeId: string;
    index: number;
    timeOffset: number;
  };
  server?: unknown;
  backup?: unknown;
  merge?: unknown;
}

export interface Commit {
  ref: string;
  baseRef?: string;
  mergeRef?: string;
  delta: string;
  syncId?: number;
  remoteSyncId?: number;
  metadata: CommitMetadata;
}

export interface ApiCommit {
  graph: { ref: string; baseRef?: string; delta: string; mergeRef?: string };
  debug: { app: unknown; client: unknown; merge?: unknown; backup?: unknown };
  edit?: { message?: string };
}

// ─── API response types ─────────────────────────────────────────────────────

export interface ProjectInfo {
  id: string;
  name: string;
  drive_id?: string;
  driveId?: string;
  last_viewed_at?: string;
  updated_at?: string;
  created_at?: string;
  [key: string]: unknown;
}

export interface SparseGraphCommit {
  ref?: string;
  delta?: string;
  graph?: { ref: string; baseRef?: string; delta: string };
}

export interface SparseGraph {
  index?: number;
  partial?: boolean;
  snapshot?: { id: string; commit?: { ref?: string; graph?: { ref: string }; metadata?: { server?: { index: number } } } };
  commits?: SparseGraphCommit[];
}

export interface CommitPostResult {
  index?: number;
}

export interface Artifact {
  quality?: string;
  read_url?: string;
  /** MIME type, e.g. "audio/mp4", "video/mp4" — or "application/json" for
   *  non-media artifacts (waveform peaks, transcripts) that also carry read_urls. */
  content_type?: string;
  metadata?: { media?: { type?: string } } & Record<string, unknown>;
  [key: string]: unknown;
}

/** POST /projects/{id}/media_assets → { asset: { id } } */
export interface CreateMediaAssetResponse {
  asset: { id: string };
}

/** POST /projects/{id}/media_assets/{assetId}/artifacts → { artifact: { id, asset_id, status } } */
export interface CreateArtifactResponse {
  artifact: {
    id: string;
    asset_id: string;
    status: string;
  };
}

/** POST .../artifacts/{id}/upload → { artifact, upload_token, uploaded_parts } */
export interface UploadStartResponse {
  artifact: { id: string; status: string };
  upload_token: string;
  uploaded_parts: number[];
}

/** POST .../artifacts/{id}/write_url → { write_url, part_number } */
export interface WriteUrlResponse {
  write_url: string;
  part_number: number;
}

/** GET /projects/{id}/upload_file → { signed_url } */
export interface SignedUploadUrlResponse {
  signed_url: string;
}

// ─── Operation stats ────────────────────────────────────────────────────────

export interface ContinuerSample {
  time: string;
  timeRaw: string;
  text: string;
}

export interface ContinuerSpeakerStats {
  count: number;
  duration: number;
  samples: ContinuerSample[];
}

export interface RemoveContinuersStats {
  trackCount: number;
  hasCombined: boolean;
  continuerCount: number;
  transcribedCount: number;
  untranscribedCount: number;
  totalDuration: number;
  bySpeaker: Record<string, ContinuerSpeakerStats>;
  seqEdits: number;
  compEdits: number;
  /** Bursts the floor model picked but kept because they're part of a real turn
   *  (a turn start or a finishing speaker's tail — remove-continuers isTurnBurst). */
  turnSkipped?: { time: string; speaker: string; text: string }[];
}

export interface Continuer {
  mediaRefId: string;
  speakerId: string;
  startTime: TrackT;
  endTime: TrackT;
  text: string;
}

export interface BuildCompositionStats {
  totalQuotes: number;
  matched: number;
  lowConfidence: number;
  missed: number;
  narrationCount: number;
  narrationMatched: number;
  narrationMissed: number;
  headingCount: number;
  speakerMapping: Record<string, { sequence: string; confidence: number; also?: string[] }>;
  /**
   * Match-path breakdown: counts per `MatchPath`. Schema and display order
   * are defined by `MATCH_PATHS` / `MATCH_PATH_INFO` in `build/match-quote.ts`.
   * Helps a build-time reviewer see at a glance whether a build leaned on
   * free fast paths or actually hit the LLM.
   */
  matchPaths: Record<MatchPath, number>;
  /**
   * Step B post-match overlap reconciliation. Cross-talk nested gets dropped
   * (audio is in encompassing tau's mix), partial overlaps get the later
   * segment's start trimmed, same-speaker nested is flagged for human review.
   */
  overlapReconcile: {
    droppedNested: number;     // cross-talk segments fully inside another
    trimmedPartial: number;    // partial overlap, later start moved forward
    flaggedSameSpeaker: number; // same-speaker nested — surfaced, not auto-fixed
    flaggedPassages: number; // one passage of a line also plays in another — surfaced, not auto-fixed
  };
  /**
   * Per-segment build report (match path, span, reconcile disposition) —
   * machine-readable input for the roundtrip text audit. See
   * `BuildReportEntry` in `build/line-outcome.ts`.
   */
  report?: import("./build/line-outcome.js").BuildReportEntry[];
  /**
   * Ellipsis-split lines the closest-takes pass flagged: ambiguous (kept per-piece), ties, a piece
   * far from its anchor, pieces that can't be ordered. See `build/closest-take.ts`.
   */
  closestTakeWarnings?: import("./build/closest-take.js").ClosestWarning[];
  /**
   * Post-assembly verify: final tau word-coverage vs matched spans, every
   * deviation labeled by the pass that made it (bridge = intentional; echo /
   * trim = defect). See `build/assembly-verify.ts`.
   */
  assembly?: import("./build/assembly-verify.js").AssemblySummary;
  /**
   * Ellipsis-split pieces that are too short to anchor uniquely in audio
   * (e.g. "Yeah ... so the burger thing"). Each piece matches the first
   * occurrence in its priorEnd window — a 1–2 word piece can pick the wrong
   * one. Flagged for human review; not auto-fixed.
   */
  ellipsisShortPieces: number;
  /**
   * Taus emitted with NO audioSegment — silent "script clip" text that renders
   * in Descript but plays nothing. These are every line left unplaced, whatever
   * the reason (`report[].unplaced`), plus `--skip-narration` lines and narration
   * the reconcile dropped. Counted from the assembled composition (ground truth), so it
   * catches every silent line regardless of which stage produced it. Non-zero
   * means the build did NOT fully place the draft — surface it loudly.
   */
  textOnlyTaus: number;
}

// ─── Resolved project model ─────────────────────────────────────────────────
//
// Light resolution layer over the raw Descript document. These types point back
// into the original doc objects (not copies) — mutations go straight through.
// Use resolveProject() to build, use doc directly when writing back.

/**
 * A single audio/video file within a sequence (UI: "track").
 * This resolved view FUSES layers 1 and 2 of the four-layer model (docs/document-format.md):
 *   - `scene` is the layer-2 cut timeline (`SequenceScene.timeline.superTau.taus`);
 *   - `mediaRef` / `alignment` are the layer-1 SOURCE file + its word list — the edit target of
 *     `setTrackWords`, and SHARED across sequences. Editing `alignment` here mutates the source ref
 *     for every sequence that references it, so a rollup must rebuild all of them (a single-sequence
 *     rebuild leaves siblings stale — see docs/clean-into-descript.md → Known limits).
 */
export interface ResolvedTrack {
  scene: SequenceScene;        // layer 2: the sequenceScene (cut timeline)
  transcript: Transcript<TrackT>;      // per-track transcript
  mediaRef: MediaRef & { id: TrackRefId };          // layer 1: SOURCE mediaRef (voiceover, no trackSceneIds) — SHARED across sequences
  alignment: RawWord[];  // layer 1, the recording's own words (lib/text-layer.ts). Shortcut: mediaRef.voiceover.metadata.alignment — the setTrackWords edit target
  formattedWords: TrackWord[];  // paired alignment+text: track time, track text (lib/text-layer.ts)
}

/** A group of tracks mixed together (UI: "sequence"). */
export interface ResolvedSequence {
  mediaRef: MediaRef & { id: SeqRefId };          // combined ref (has audio.trackSceneIds)
  transcript: Transcript<SeqT>;      // combined transcript
  alignment: AlignmentWord<SeqT>[];  // combined alignment (multi-speaker)
  tracks: ResolvedTrack[];     // constituent tracks
  formattedWords: SeqWord[];  // the combined text: sequence time, sequence text (lib/text-layer.ts)
  /** True when `formattedWords` could NOT be produced by pairing the combined
   *  transcript text against the stored combined alignment, and was rolled up
   *  from the tracks instead. The words are then a *derivation*, not what the
   *  project holds — a damaged sequence. Consumers that present themselves as
   *  reporting stored state (`dump --sequence`) must refuse; diagnostic paths
   *  (lint, info) still load, which is the point of not throwing here. Surfaced
   *  by the `seq-text-unpairable` lint rule. */
  wordsAreDerived?: boolean;
}

/** Voice lookup map — resolves both voice.id and voice.speakerId to name. */
export interface ResolvedVoiceMap {
  voices: Voice[];
  byId: Map<string, string>;  // voice.id | voice.speakerId → name
}

/** Enriched composition — includes resolved taus, duration, and source refs. */
export interface ResolvedComposition {
  composition: Composition;
  taus: Tau[];                           // shortcut: composition.timeline.superTau.taus
  duration: PlayDur;                     // rendered (output-clock) duration: Σ duration/speed
  sourceRefs: Map<string, MediaRef>;     // mediaRefId → MediaRef used by taus
  formattedWords: CompWord[];       // layer 4 (lib/text-layer.ts): each clip's text paired from its ref's words; times match audioSegment.offset coordinates (sequence time for combined refs, source time for per-track refs)
}

/**
 * Resolved view of a Descript project.
 *
 * All fields are pointers into the raw doc — mutations flow straight through.
 * **Pointers are valid only until the next doc mutation** (e.g. replacing
 * doc.sequenceScenes via .map()). After mutating, call resolveProject() again.
 *
 * Operations should navigate through the resolved types, not the raw doc.
 * Use `doc` only for unmodeled fields (validity, folders, settings) and
 * for final serialization.
 */
/** Words by media ref, each list worked out when first asked for: no walk over the values. */
export type WordsByRef = Pick<ReadonlyMap<string, RefWords>, "get" | "has" | "keys" | "size">;

/** A track or a sequence of the document that is not among the resolved ones, because its parts are not
 *  all there. Never dropped without a word: a sequence rebuilt without one of its tracks has lost a
 *  speaker (lib/store/sequence-alignment.ts refuses that). One left out by `scope` was asked for and
 *  is not here. */
export interface LeftOut {
  kind: "track" | "sequence";
  /** the track scene's id, or the sequence's combined media ref's */
  id: string;
  name: string;
  reason: string;
  /** the recording a track plays, when it says */
  recording?: MediaRef;
  /** nothing to say, for certain: no clip that plays a recording, or a word list with none in it (an
   *  edit can take a track's last word). A recording with no list at all may have been heard or not. */
  wordless: boolean;
}

export interface ResolvedProject {
  leftOut: LeftOut[];                    // what the document has and the lists below do not, and why
  sequences: ResolvedSequence[];         // all sequences (combined refs); may be empty — within `scope` when there is one
  tracks: ResolvedTrack[];               // all tracks (also available via sequence.tracks) — within `scope` when there is one
  compositions: ResolvedComposition[];   // enriched compositions — within `scope` when there is one
  voiceMap: ResolvedVoiceMap;            // voice lookup
  mediaRefById: Map<string, MediaRef>;   // all mediaRefs keyed by id
  sequenceWordsById: WordsByRef; // mediaRefId → words a clip of it is written from (combined ref → its SeqWords, track ref → every TrackWord of the recording)
  standaloneMedia: MediaRef[];           // media not in any sequence
  doc: DescriptDocument;                 // the raw document (for fields we don't model)
  /** Set when the project was resolved narrowed to some sequences (lib/sequence-twins.ts): the
   *  sequences, tracks and compositions above leave out every sequence that plays the same
   *  recordings as a chosen one, and the compositions that play it. `doc` is still the whole
   *  document, so edits apply to it as ever. `applyEdits` keeps the scope on its result. */
  scope?: SequenceScope;
}

/** Which sequence a track-level tool acts on, where a project holds several sequences over the
 *  same recordings ("twins", lib/sequence-twins.ts): the chosen ones, by combined ref id. A twin
 *  of a chosen sequence is left out of the resolved project; other sequences stay. */
export interface SequenceScope {
  sequenceRefIds: string[];
}

// ─── Build-composition pipeline types ────────────────────────────────────────
//
// Typed interfaces between build-composition stages. Replaces ad-hoc `any`
// objects that were implicit contracts between parse → embed → match → build.

/** A sentence-sized piece of alignment data, for embedding and matching. */
export interface AlignmentChunk {
  text: string;
  speakerId: SpeakerId | undefined;
  startTime: RefT;
  endTime: RefT;
  wordStart: number;  // index into the source AlignmentWord[]
  wordEnd: number;    // exclusive end index
}

/** One continuous stretch of the recording that a match covers. */
export interface Passage {
  startTime: AudioTime;
  endTime: AudioTime;
}

/**
 * Result of matching a draft segment to the recording. `startTime..endTime` is the FIRST passage
 * only; read the whole match with `passagesOf`, where it ends with `matchEnd`, and move its first
 * passage with `withFirstPassage`.
 */
export interface MatchResult {
  startTime: AudioTime;
  endTime: AudioTime;
  confidence: Confidence;
  /**
   * Every passage, in time order, of a match the LLM tier placed — one entry or several. The other
   * tiers place a single passage and leave this undefined, so its presence also says the LLM placed
   * the line (closest-take.ts reads it that way). The first entry always equals `startTime..endTime`.
   */
  llmSegments?: Passage[];
}

/** Every stretch of the recording a match covers, in time order. Never empty. */
export function passagesOf(m: MatchResult): readonly Passage[] {
  return m.llmSegments?.length ? m.llmSegments : [{ startTime: m.startTime, endTime: m.endTime }];
}

/** Where a match ends: the end of its last passage, where the line after it is looked for. */
export function matchEnd(m: MatchResult): AudioTime {
  return passagesOf(m).reduce((end, p) => (p.endTime > end ? p.endTime : end), m.endTime);
}

/** A copy of the match with its first passage's start and/or end changed; later passages stay put. */
export function withFirstPassage(m: MatchResult, change: Partial<Passage>): MatchResult {
  return { ...m, ...change, llmSegments: m.llmSegments?.map((p, i) => (i === 0 ? { ...p, ...change } : p)) };
}

/** Result of locating all draft segments against recording sources. */
export interface LocateResult {
  /** What became of each speech segment, keyed by segment identity (same order as input). */
  outcomes: import("./build/line-outcome.js").Outcomes;
  /** The recordings each speaker's lines were looked for in. */
  speakerMapping: import("./build/line-recording.js").SpeakerRoutes;
  /** Lines with no `{@t}` that are said again, and which take is meant is not told (repeats.ts). */
  repeats: import("./build/repeats.js").Repeat[];
  /** What to say of the lines whose place no line around them tells (near-lines.ts). */
  guesses: string[];
  /** Aggregate stats. */
  stats: BuildCompositionStats;
}

/** Routing info for one draft speaker to a recording source. */
export interface SpeakerRoute {
  sequenceName: string;       // display label (speaker ID prefix or track name)
  mediaRefId: string;         // mediaRefId to use in composition taus
  readonly alignment: AlignmentWord<RefT>[]; // full alignment for boundary refinement
  chunks: AlignmentChunk[];   // pre-chunked alignment for embedding search
  speakerId?: SpeakerId;      // combined-path only: speakerId from alignment
  confidence: number;         // embedding similarity confidence (0-1)
  readonly compositionText?: string;   // clean text from non-blocked composition taus (for V2 matching)
}

// ─── Rendered audio types ───────────────────────────────────────────────────

/** A virtual WAV — the energy profile of what the composition sounds like. */
export interface RenderedAudio {
  samples: Float64Array;  // energy values at regular intervals
  sampleRate: number;     // samples per second
  duration: PlayDur;      // total seconds
}

/** Parallel mapping from each sample back to the tau that owns it. */
export interface TauMapping {
  tauIndex: Uint16Array;  // parallel to RenderedAudio.samples
  taus: Tau[];
}

// ─── Silent region (pure audio analysis, no tau knowledge) ──────────────────

export interface SilentRegion {
  start: number;    // seconds into composition
  end: number;      // seconds into composition
  duration: PlayDur; // end - start
}

// ─── Tau edits ──────────────────────────────────────────────────────────────

export type TauEdit =
  | { type: "shrink"; tauIndex: number; newOffset: RefT; newDuration: RecDur }
  | { type: "split"; tauIndex: number; keeps: { offset: RefT; duration: RecDur }[] }
  | { type: "remove"; tauIndex: number };

// ─── Golden fixture types ───────────────────────────────────────────────────

export interface GoldenQuote {
  quote_id: string;
  draft_text: string;
  is_placeholder: boolean;
  script_clip: boolean;
  ground_truth: {
    start_word_index: number;
    end_word_index: number;
    start_time_sec: number;
    end_time_sec: number;
    confidence: number;
    refined: boolean;
    refined_by: string;
    transcript_text: string;
  } | null;
  needs_review: string;
}
