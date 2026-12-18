/**
 * script-convert.ts — Convert between Descript compositions and Script.
 *
 * `toMappedSegments` — map composition taus to MappedSegment[] with word alignment
 * `toScript`         — read a composition into a Script (always succeeds)
 * `createComposition` — build a new Composition shell from CompositionContent
 */

import { makeTrack, uuid } from "./doc-helpers.js";
import { renderFormattedWords, normalizeWord } from "./text/formatted-word.js";
import { sliceFormattedWords, formattedWordsForTau } from "./text/resolve-formatted-words.js";
import type { Script, ScriptSegment } from "./script.js";
import type {
  ResolvedComposition,
  ResolvedSequence,
  ResolvedTrack,
  ResolvedVoiceMap,
  FormattedWord,
  Tau,
  MarkerComponent,
  CardBoundaryComponent,
  CardBoundaryLayer,
  Composition,
  DescriptDocument,
  Effect,
  SequenceScene,
} from "./types.js";
import { isMarkerComponent } from "./types.js";
import type { RefWords } from "./text-layer.js";

// ─── Types ──────────────────────────────────────────────────────────────────

/** The content of a composition — taus, markers, and cards, not yet applied to a document. */
export interface CompositionContent {
  taus: Tau[];
  markers: MarkerComponent[];
  cards: CardBoundaryComponent[];
}

// ─── toScript ───────────────────────────────────────────────────────────────

/** A segment paired with the tau it was built from (null for heading segments from markers). */
export interface MappedSegment {
  segment: ScriptSegment;
  tau: Tau | null;
}

/**
 * Build segment+tau pairs from a composition. Core of toScript.
 *
 * Each non-empty tau produces one speech segment. Markers on noAudioTrack
 * produce heading segments (with tau: null). Results are ordered by
 * composition timeline.
 *
 * Default order is composition (tau-array) order — matches Descript UI playback
 * order. With `chronological: true`, slices are sorted by source-recording
 * offset and overlapping taus are split at the overlap boundary so backchannels
 * interleave with the other speaker's turn — required by diffStrikethrough's
 * linear alignment walk against source taus (lib/strikethrough-edits.ts).
 *
 * @param opts.skipBlocked — if true, omit taus where isBlocked is set
 * @param opts.chronological — if true, split overlapping taus and sort by
 *   source-recording time. Default false (preserve composition tau-array order).
 */
export function toMappedSegments(
  comp: ResolvedComposition,
  sequences: ResolvedSequence[],
  voiceMap: ResolvedVoiceMap,
  opts?: { skipBlocked?: boolean; chronological?: boolean },
): MappedSegment[] {
  const chronological = opts?.chronological ?? false;
  const taus = comp.taus;
  if (taus.length === 0) return [];

  // Build refId → sequence name (for narration detection) and refId → words
  // (for per-tau speaker resolution).
  //
  // Composition taus may reference EITHER the combined-sequence mediaRefId
  // OR a per-track mediaRefId (duplicate-audio mode, or older transcript-edit
  // builds that point at the speaker's own track). We have to register both
  // so per-tau formattedWords lookup succeeds in either case — otherwise
  // resolveSpeaker falls back to "Unknown".
  //
  // We must NOT slice `comp.formattedWords` directly: when comp taus overlap
  // in source time (cut/paste/repeats), the per-tau-then-concatenated comp
  // words contain duplicates → slicing pulls in words from neighboring taus
  // and produces wrong speakers / wrong text.
  const refToSeqName = new Map<string, string>();
  const refToWords = new Map<string, RefWords>();
  for (const seq of sequences) {
    const tau = seq.transcript.timeline?.superTau?.taus?.[0];
    const refId = tau?.audioSegment?.mediaRefId;
    if (refId && seq.transcript.name) refToSeqName.set(refId, seq.transcript.name);
    if (seq.mediaRef?.id && seq.formattedWords) {
      refToWords.set(seq.mediaRef.id, seq.formattedWords);
    }
    for (const track of seq.tracks) {
      if (track.mediaRef?.id) {
        if (track.formattedWords) refToWords.set(track.mediaRef.id, track.formattedWords);
        // Track-level scenes carry their speaker name on the scene; expose it
        // via refToSeqName so resolveSpeaker has a usable fallback.
        const trackName = (track.scene as { name?: string } | undefined)?.name;
        if (trackName) refToSeqName.set(track.mediaRef.id, trackName);
      }
    }
  }

  // Find markers (heading labels) on noAudioTrack
  const markers = new Map<string, string>(); // tauId → marker text
  const markerComponents = comp.composition.timeline?.noAudioTrack?.components || [];
  for (const mc of markerComponents) {
    if (isMarkerComponent(mc) && mc.text && mc.tauAnchor?.tauId) {
      markers.set(mc.tauAnchor.tauId, mc.text);
    }
  }

  // Build time-ordered slices. Each tau normally produces one slice.
  // When a tau's audio overlaps with the next tau, we split it into
  // "before" and "after" slices so segments stay chronological.

  interface Slice {
    tau: Tau;
    text: string;
    speaker?: string;
    isNarration: boolean;
    time: number; // startTime of first word — used for sorting
    hasHeading: boolean;
  }

  const slices: Slice[] = [];

  for (let ti = 0; ti < taus.length; ti++) {
    const tau = taus[ti];
    if (opts?.skipBlocked && tau.isBlocked) continue;

    const text = (tau.text?.string ?? "").trim();
    if (!text) continue;

    const seg = tau.audioSegment;
    const hasHeading = markers.has(tau.id);

    if (!seg?.mediaRefId) {
      slices.push({ tau, text, isNarration: true, time: seg?.offset ?? ti, hasHeading });
      continue;
    }

    // Get per-tau words for this tau. Pair the tau's text against a
    // source-time slice of sequence/track words — never slice
    // comp.formattedWords by source-time, since overlapping comp taus
    // would duplicate.
    const refWords = refToWords.get(seg.mediaRefId) ?? [];
    const tauFW =
      formattedWordsForTau(tau, refWords) ??
      sliceFormattedWords(refWords, seg.offset, seg.duration);

    const seqName = refToSeqName.get(seg.mediaRefId);
    const isNarration = seqName === "Microphone" || (!seqName && !!tau.isScriptClip);

    // A single composition tau can span words from MORE THAN ONE speaker when it
    // references a combined multi-voice sequence — e.g. a project created from two
    // separate mics, which yields one combined sequence rather than per-track refs.
    // resolveSpeaker would collapse the whole tau to the majority speaker (every
    // turn becomes "Host"). Split into consecutive same-speaker runs instead, using
    // each word's own speakerId, so the dumped transcript keeps real host/guest turns.
    if (!isNarration && tauFW.length > 0) {
      const distinctSpeakers = new Set(
        tauFW.map((w) => w.speaker?.speakerId).filter(Boolean),
      );
      if (distinctSpeakers.size > 1) {
        const runs: FormattedWord[][] = [];
        let curId: string | undefined;
        for (const w of tauFW) {
          const sid = w.speaker?.speakerId;
          if (runs.length === 0 || sid !== curId) {
            runs.push([w]);
          } else {
            runs[runs.length - 1].push(w);
          }
          curId = sid;
        }
        let firstRun = true;
        for (const run of runs) {
          const copy = run.map((w) => ({ ...w }));
          copy[copy.length - 1].trailing = "";
          slices.push({
            tau,
            text: renderFormattedWords(copy).trim(),
            speaker: resolveSpeaker(copy, seqName, voiceMap),
            isNarration,
            time: copy[0].startTime,
            hasHeading: hasHeading && firstRun,
          });
          firstRun = false;
        }
        continue;
      }
    }

    const speaker = resolveSpeaker(tauFW, seqName, voiceMap);

    // Strip speaker labels from tau text if first token doesn't match alignment
    const cleanText = stripSpeakerLabel(text, tauFW[0]);

    // Check for overlap with the next tau
    const tauEnd = seg.offset + seg.duration;
    const nextSeg = taus[ti + 1]?.audioSegment;
    const nextOffset = nextSeg?.offset;

    if (chronological && nextOffset !== undefined && nextOffset < tauEnd && !isNarration && tauFW.length > 0) {
      const before = tauFW.filter((w) => w.startTime < nextOffset);
      const after = tauFW.filter((w) => w.startTime >= nextOffset);

      if (before.length > 0 && after.length > 0) {
        const beforeCopy = before.map(w => ({ ...w }));
        const afterCopy = after.map(w => ({ ...w }));
        beforeCopy[beforeCopy.length - 1].trailing = "";
        afterCopy[afterCopy.length - 1].trailing = "";

        slices.push({
          tau, text: renderFormattedWords(beforeCopy).trim(),
          speaker, isNarration, time: before[0].startTime, hasHeading,
        });
        slices.push({
          tau, text: renderFormattedWords(afterCopy).trim(),
          speaker, isNarration, time: after[0].startTime, hasHeading: false,
        });
        continue;
      }
    }

    slices.push({ tau, text: cleanText, speaker, isNarration, time: seg.offset, hasHeading });
  }

  // Chronological mode sorts by source time so split slices interleave correctly.
  // Default (composition order) preserves tau-array order — what the Descript UI shows.
  if (chronological) {
    slices.sort((a, b) => a.time - b.time);
  }

  // Convert slices to MappedSegments
  const result: MappedSegment[] = [];

  for (const slice of slices) {
    if (slice.hasHeading) {
      const markerText = markers.get(slice.tau.id)!;
      const headingMatch = markerText.match(/^(#{1,6})\s+(.*)/);
      const level = headingMatch ? headingMatch[1].length : 1;
      const hText = headingMatch ? headingMatch[2] : markerText;
      result.push({ segment: { type: "heading", level, text: hText }, tau: null });
    }

    if (slice.isNarration) {
      result.push({ segment: { type: "speech", text: slice.text }, tau: slice.tau });
    } else {
      result.push({ segment: { type: "speech", speaker: slice.speaker, text: slice.text }, tau: slice.tau });
    }
  }

  return result;
}

/**
 * Read a composition into a Script.
 *
 * Resolves speakers from alignment data. Each tau becomes one speech segment.
 * Markers become heading segments inserted before their anchored tau.
 *
 * `stripSingleSpeaker` (default false) collapses `> Speaker:` prefixes when
 * every speech segment shares the same speaker — useful only when the
 * caller wants narration-shaped output. The dump path keeps speakers so
 * a single-speaker composition still re-imports as a quote rather than
 * narration; tools that want plain text can opt in.
 */
export function toScript(
  comp: ResolvedComposition,
  sequences: ResolvedSequence[],
  voiceMap: ResolvedVoiceMap,
  opts: { stripSingleSpeaker?: boolean } = {},
): Script {
  const mapped = toMappedSegments(comp, sequences, voiceMap);
  const segments = mapped.map((m) => m.segment);

  if (opts.stripSingleSpeaker) {
    const speakers = new Set(
      segments.filter((s) => s.type === "speech" && s.speaker).map((s) => s.speaker),
    );
    if (speakers.size === 1) {
      for (const seg of segments) {
        if (seg.type === "speech") delete seg.speaker;
      }
    }
  }

  return { segments };
}

/**
 * Strip a speaker label prefix from tau text if it doesn't match alignment.
 *
 * Detects labels by checking if the first text token (ending with ':')
 * doesn't match the first alignment word's bare form.
 *
 * The label must START WITH A LETTER and be followed by whitespace — this
 * avoids stripping numeric prefixes like "9:" before "9:20" times.
 */
function stripSpeakerLabel(text: string, firstWord: FormattedWord | undefined): string {
  if (!firstWord) return text;

  const match = text.match(/^([A-Za-z]\S*:)\s+/);
  if (!match) return text;

  const labelNorm = normalizeWord(match[1]);
  if (!labelNorm) return text;

  if (labelNorm === normalizeWord(firstWord.bare)) return text; // Real word, not a label

  console.log(`   [speaker-label] Stripped "${match[0].trim()}" from tau text`);
  return text.slice(match[0].length);
}

/**
 * Resolve the speaker name from pre-computed formattedWords.
 */
function resolveSpeaker(
  words: FormattedWord[],
  seqName: string | undefined,
  voiceMap: ResolvedVoiceMap,
): string {
  const fallback = seqName ?? "Unknown";

  const speakerIds = [...new Set(words.map((w) => w.speaker?.speakerId).filter(Boolean))] as string[];

  if (speakerIds.length === 0) return fallback;

  if (speakerIds.length === 1) {
    return voiceMap.byId.get(speakerIds[0]) ?? fallback;
  }

  // Multiple speakers — use the most frequent
  const counts: Record<string, number> = {};
  for (const w of words) {
    const sid = w.speaker?.speakerId;
    if (sid) counts[sid] = (counts[sid] || 0) + 1;
  }
  const top = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  return top ? voiceMap.byId.get(top[0]) ?? fallback : fallback;
}

// ─── source-transcript dumps (sequence / track → Script) ─────────────────────

/**
 * Group a flat timed word stream into `> speaker:` speech segments, one per run of consecutive
 * same-speaker words. This is the SOURCE-transcript analog of toScript's per-tau segmentation —
 * it renders a sequence's combined transcript or a single track (not a composition timeline) into
 * the same Script the whole pipeline speaks, so `scriptToMarkdown` emits the shared `> speaker:`
 * format for every dump.
 *
 * Speaker names resolve through `voiceMap.byId` (Descript's own speaker map). An unmapped or absent
 * speaker falls back to the raw `speakerId`, so `replace-sequence-transcript` can still key the
 * clean back onto the right stream (its resolver inverts the same map).
 */
export function wordsToScript(words: FormattedWord[], voiceMap: ResolvedVoiceMap): Script {
  const segments: ScriptSegment[] = [];
  let run: FormattedWord[] = [];
  let curId: string | undefined;
  const flush = () => {
    if (!run.length) return;
    const text = renderFormattedWords(run).trim();
    if (text) segments.push({ type: "speech", speaker: curId ? voiceMap.byId.get(curId) ?? curId : undefined, text });
    run = [];
  };
  for (const w of words) {
    const id = w.speaker?.speakerId;
    if (id !== curId) { flush(); curId = id; }
    run.push(w);
  }
  flush();
  return { segments };
}

/** The combined SEQUENCE transcript → Script (roll the sequence up from its tracks first so the
 *  dump is byte-diffable against what `replace-sequence-transcript` lifts). */
export const sequenceToScript = (seq: ResolvedSequence, voiceMap: ResolvedVoiceMap): Script =>
  wordsToScript(seq.formattedWords, voiceMap);

/** A single TRACK's source transcript → Script. */
export const trackToScript = (track: ResolvedTrack, voiceMap: ResolvedVoiceMap): Script =>
  wordsToScript(track.formattedWords, voiceMap);

// ─── createComposition ──────────────────────────────────────────────────────

/** Video metadata for composition creation. */
export interface VideoMetadata {
  width: number;
  height: number;
  framerateNumerator: number;
  framerateDenominator: number;
  [key: string]: unknown;
}

/**
 * Create a new Composition from pre-built content.
 *
 * Wraps taus, markers, and cards into the full Composition shell that
 * Descript expects. Ensures at least one card boundary at the start.
 *
 * Returns the Composition object without modifying any document.
 * To register in a document, use an `addComposition` Edit via applyEdits().
 */
/** Picture dimensions — the `width`/`height` of a `videoMetadata` block. */
export interface FrameDims {
  width: number;
  height: number;
}

/** What the UI wrote for a 16:9 source on a 16:9 canvas (a real video project, 2026-09-25) —
 *  the fallback when neither the scene nor the composition carries dimensions. */
const DEFAULT_CARD_BOX = { width: 1, height: 0.5625 };

/** The `box` effect value of a card's full-frame picture layer: the source picture fitted
 *  inside the canvas, in canvas-WIDTH units. The one shape observed from the UI is a 16:9
 *  source on a 16:9 canvas → {1, 0.5625} (= 1080/1920); a same-aspect 4:3 pair gives
 *  {1, 0.75}. A source of a different aspect touches the canvas on its long side and is
 *  letter-/pillar-boxed on the other, so a 9:16 phone clip on a 16:9 canvas spans the canvas
 *  height (0.5625 in width units) and is 0.5625 × 9/16 wide. */
export function videoCardBox(source: FrameDims, canvas: FrameDims = source): { width: number; height: number } {
  const srcAspect = source.width / source.height;
  const canvasAspect = canvas.width / canvas.height;
  if (!Number.isFinite(srcAspect) || !Number.isFinite(canvasAspect) || srcAspect <= 0 || canvasAspect <= 0) {
    return { ...DEFAULT_CARD_BOX };
  }
  if (srcAspect >= canvasAspect) {
    // At least as wide as the canvas: spans the width, letterboxed (or exact) vertically.
    return { width: 1, height: source.height / source.width };
  }
  // Taller than the canvas: spans the canvas height, pillarboxed.
  const height = canvas.height / canvas.width;
  return { width: height * srcAspect, height };
}

export interface VideoCardLayerOpts {
  /** Dimensions of the track scene whose picture shows (`sequenceScene.videoMetadata`). */
  source?: FrameDims;
  /** Dimensions of the composition's canvas (`composition.videoMetadata`). Defaults to `source`. */
  canvas?: FrameDims;
  /** Id minter for the layer and its three effects, called with a tag ("layer", "color", "box",
   *  "position"). Defaults to random uuids; the apply-edits healer passes a deterministic one so
   *  the client's optimistic apply and the server's agree byte-for-byte. */
  mintId?: (tag: string) => string;
}

/** The full-frame picture layer a card of a VIDEO composition needs before Descript
 *  renders any picture for it — what the UI adds when you set a card's scene to the
 *  camera. `sourceSceneId` is the composition itself; `sequenceSceneId` is the track
 *  scene whose picture shows. Shape copied from a UI-made card (a real video project,
 *  2026-09-25); the box is derived from the dimensions (see videoCardBox). */
export function videoCardLayer(compositionId: string, sequenceSceneId: string, opts?: VideoCardLayerOpts): CardBoundaryLayer {
  const mint = opts?.mintId ?? (() => uuid());
  const dims = opts?.source ?? opts?.canvas;
  const box = dims ? videoCardBox(dims, opts?.canvas ?? dims) : { ...DEFAULT_CARD_BOX };
  return {
    id: mint("layer"),
    effects: [
      { type: "com.descript.colorAdjustments", id: mint("color"), keyframes: [{ offset: 0, value: [0, 0, 0, 0, 0, 0, 0, 0, 0, 1] }], isDisabled: false },
      { id: mint("box"), type: "box", keyframes: [{ offset: 0, value: box }], isDisabled: false },
      { id: mint("position"), type: "position", keyframes: [{ offset: 0, value: { x: 0.5, y: 0.5 } }], isDisabled: false },
    ] as unknown as Effect[],
    isHidden: false,
    isLocked: false,
    sourceSceneId: compositionId,
    sequenceSceneId,
  };
}

/** Give every card of `comp` that has no layers the full-frame picture layer of
 *  `sequenceSceneId`. Cards that already have layers (UI-edited) are left alone.
 *  Returns how many cards were filled. Without this a video composition built by
 *  the CLI plays sound over a black frame. The canvas is the composition's own
 *  `videoMetadata`; pass the scene's dimensions as `source` when they are known. */
export function fillVideoCardLayers(comp: Composition, sequenceSceneId: string, opts?: { source?: FrameDims }): number {
  let n = 0;
  const canvas = comp.videoMetadata;
  for (const c of comp.timeline.cards?.components ?? []) {
    if ((c as CardBoundaryComponent).type !== "cardBoundaryComponent") continue;
    const card = c as CardBoundaryComponent;
    if (card.layers && card.layers.length > 0) continue;
    card.layers = [videoCardLayer(comp.id, sequenceSceneId, { source: opts?.source ?? canvas, canvas })];
    n++;
  }
  return n;
}

/** The track scene whose picture a video composition's cards show by default: the first
 *  sequence scene carrying `videoMetadata`. One camera → one scene; with several the UI
 *  decides per card. `undefined` on an audio-only project. */
export function defaultVideoScene(doc: DescriptDocument): SequenceScene | undefined {
  return (doc.sequenceScenes ?? []).find((s) => s.videoMetadata);
}

/** The one `--scene` resolver for set-video, build, and any command that has to name the
 *  camera: no selector → `defaultVideoScene`; a selector matches a sequence scene by id,
 *  then exact name, then case-insensitive name substring. Throws — listing every scene — when
 *  nothing or more than one matches, so a multi-camera project never picks silently. */
export function pickVideoScene(doc: DescriptDocument, selector?: string): SequenceScene | undefined {
  const scenes = doc.sequenceScenes ?? [];
  if (!selector) return defaultVideoScene(doc);
  const byId = scenes.find((s) => s.id === selector);
  if (byId) return byId;
  const exact = scenes.filter((s) => (s.name ?? "") === selector);
  if (exact.length === 1) return exact[0];
  const q = selector.toLowerCase();
  const hits = exact.length > 1 ? exact : scenes.filter((s) => (s.name ?? "").toLowerCase().includes(q));
  if (hits.length === 1) return hits[0];
  const list = scenes.map((s) => `  ${(s.name ?? "(unnamed)").padEnd(24)} ${s.id}${s.videoMetadata ? "  video" : ""}`).join("\n");
  throw new Error(
    hits.length === 0
      ? `--scene "${selector}" matches no track scene. Scenes:\n${list}`
      : `--scene "${selector}" is ambiguous (${hits.length} scenes match). Scenes:\n${list}`,
  );
}

export function createComposition(
  content: CompositionContent,
  name: string,
  opts?: { videoMetadata?: VideoMetadata; sequenceSceneId?: string },
): Composition {
  const { taus, markers, cards } = content;

  // Ensure at least one card at the start (Descript requires it)
  const cardComponents = [...cards];
  if (taus.length > 0 && (cardComponents.length === 0 || cardComponents[0].tauAnchor.tauId !== taus[0].id)) {
    cardComponents.unshift({
      type: "cardBoundaryComponent",
      id: uuid(),
      offsetFromBaseTime: 0,
      offsetFromAnchor: 0,
      tauAnchor: { tauId: taus[0].id, location: 0 },
      sortTiebreaker: 0.001,
      isBlocked: false,
      baseType: "trackComponent",
      shortName: "component",
      layers: [],
      effects: [],
      videoFades: {
        fadeInDuration: -0.4,
        headCurve: "ease-in-and-out",
        headTransitionEffect: {
          type: "com.descript.smartTransition",
          id: uuid(),
          keyframes: [{ offset: 0, value: [1] }],
          isDisabled: false,
        },
      },
    });
  }

  const videoMetadata = opts?.videoMetadata;

  const composition: Composition = {
    id: uuid(),
    name,
    gain: 1,
    pan: 0,
    isMuted: false,
    isSoloed: false,
    effects: [],
    suppressRoomtone: false,
    type: "composition",
    changedSinceLastPublish: false,
    isVideo: !!videoMetadata,
    ...(videoMetadata ? { videoMetadata } : {}),
    timeline: {
      id: uuid(),
      superTau: {
        id: uuid(),
        type: "superTau",
        taus,
        effects: [],
        gain: 1,
        pan: 0,
      },
      noAudioTrack: makeTrack("noAudioTrack", markers),
      LEGACY_voiceoverMetadataTrack: { type: "voiceoverMetadataTrack", id: "temp:vo-meta-track", components: [] },
      pins: makeTrack("pinsTrack"),
      cues: makeTrack("cueTrack"),
      cards: makeTrack("cardTrack", cardComponents),
    },
  };

  // A video composition renders picture only through its cards' layers.
  if (videoMetadata && opts?.sequenceSceneId) fillVideoCardLayers(composition, opts.sequenceSceneId);

  return composition;
}
