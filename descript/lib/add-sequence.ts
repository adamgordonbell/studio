/**
 * add-sequence.ts — a new sequence over recordings already in the project, and the full-sequence
 * composition that goes with it. Shared by `descript create` (step 9: the recordings it just
 * uploaded) and `descript add-sequence` (the recordings an existing sequence plays).
 *
 * What a new sequence is (docs/document-format.md "The four layers"):
 *
 *   tracks     one track scene per recording, a single clip over the whole file from 0 at
 *              speed 1: no cuts, spacers, mutes, shifts or effects. Its text is the recording's
 *              own words, paired with the recording's alignment (sourceTranscriptText).
 *   sequence   a combined ref (filed in "Sequences") and a combined transcript (root media
 *              folder), both created with no words; `rebuildSequenceAlignment` then derives the
 *              combined alignment, the native-schema alignmentSource and the transcript text from
 *              the tracks (rebuildSequenceFromTracks) — the roll-up every later edit runs, under
 *              the current rule.
 *   composition one passthrough clip over the whole sequence, named after it (what the
 *              crosstalk tools detect on), via computeCreateCompositionEdits.
 *
 * The raw word alignment lives on the recordings' refs and is shared with any other sequence
 * that plays them: nothing here writes to it. The rebuild runs with `preserveCompText`: no
 * composition cites the new sequence yet, and one citing a recording directly (a clip spliced
 * from a raw track) belongs to the sequence it was cut from, so its text must not be re-rendered
 * from the new, uncut tracks.
 *
 * Ids: every id comes from the caller's `mintId` and travels in the `addSequence` edit, so
 * applying the edits is deterministic (the addMediaRef pattern). The composition is
 * `addComposition`, a one-shot build that mints its own ids, as `create` always has.
 *
 * `planAddSequenceFrom` is the add-sequence half: it names the recordings an existing sequence
 * plays, in its track order, and refuses a name already taken or a `--from` that does not
 * name exactly one sequence.
 */

import type { MediaRef, ResolvedProject, ResolvedSequence, SequenceScene, Transcript } from "./types.js";
import type { Edit } from "./store/types.js";
import type { SeqRefId, TrackRefId } from "./id-types.js";
import { applyEdits } from "./store/apply-edits.js";
import { computeCreateCompositionEdits, type CreateCompositionStats } from "./create-composition-edits.js";
import { sequenceLabel } from "./doc-helpers.js";
import { sourceTranscriptText } from "./resolve-formatted-words.js";
import { scanSpeakerChangeBreaks, stripEdit } from "./lint/rules/track-speaker-change-break.js";

export interface NewSequenceTrack {
  /** the recording the track plays, whole */
  mediaRefId: string;
  /** the track scene's name */
  name: string;
  /** the clip's text: the recording's words rendered, paired with its alignment */
  text: string;
}

export interface NewSequenceSpec {
  /** the combined ref's and transcript's name; the composition is named after it */
  name: string;
  tracks: NewSequenceTrack[];
  /** the sequence's length; default the longest recording */
  duration?: number;
  /** the id source (crypto.randomUUID on the command line; a counter in tests) */
  mintId: () => string;
}

/** The empty five anchor tracks of a scene timeline. */
function anchorTracks(mintId: () => string, metaTrack: { type: string; id: string; components: [] }) {
  const track = (type: string) => ({ type, id: mintId(), components: [] as [] });
  return {
    noAudioTrack: track("noAudioTrack"),
    LEGACY_voiceoverMetadataTrack: metaTrack,
    pins: track("pinsTrack"),
    cues: track("cueTrack"),
    cards: track("cardTrack"),
  };
}

/** The `addSequence` edit: the objects of a new sequence, every id minted here. */
export function newSequenceEdit(project: ResolvedProject, spec: NewSequenceSpec): Extract<Edit, { type: "addSequence" }> {
  const { mintId } = spec;
  if (spec.tracks.length === 0) throw new Error("add-sequence: a sequence needs at least one track");
  const refs = spec.tracks.map((t) => {
    const ref = project.doc.mediaLibrary.mediaRefs.find((r) => r.id === t.mediaRefId);
    if (!ref?.audio) throw new Error(`add-sequence: media ref ${t.mediaRefId} is not an audio recording in this project`);
    return { t, duration: ref.audio.duration };
  });

  const scenes = refs.map(({ t, duration }): SequenceScene => {
    const id = mintId();
    const timelineId = mintId();
    const superTauId = mintId();
    const tauId = mintId();
    return {
      name: t.name,
      gain: 1,
      pan: 0,
      isMuted: false,
      isSoloed: false,
      timeline: {
        id: timelineId,
        superTau: {
          id: superTauId,
          type: "superTau",
          taus: [
            {
              id: tauId,
              text: { string: t.text, attributes: [] },
              audioSegment: {
                mediaRefId: t.mediaRefId,
                offset: 0,
                duration,
                gain: 1,
                suppressAutoMerge: false,
                speed: 1,
                effects: [],
              },
              ignoreAlignment: false,
              isBlocked: false,
              isScriptClip: false,
            },
          ],
          effects: [],
          gain: 1,
          pan: 0,
        },
        ...anchorTracks(mintId, { type: "voiceoverMetadataTrack", id: "temp:vo-meta-track", components: [] }),
      },
      effects: [],
      suppressRoomtone: false,
      id,
      type: "sequence",
      includeTranscript: true,
    } as unknown as SequenceScene;
  });

  const duration = spec.duration ?? Math.max(...refs.map((r) => r.duration));
  const refId = mintId();
  const mediaRef = {
    id: refId,
    assetKey: refId,
    displayName: spec.name,
    isBounced: false,
    audio: {
      duration,
      trackSceneIds: scenes.map((s) => s.id),
      appliedDiarizationWizardResult: false,
      diarizationRequested: false,
      localAssetKey: `sequence-${mintId()}.m4a`,
      roomtoneRequested: false,
    },
    voiceover: {
      recognitionFailed: false,
      wasImportedForAlignment: false,
      wasRecordedInDescript: false,
      regenerateRecognition: false,
      metadata: {
        voRefMetadataVersion: 1,
        assetJson: { url: `new-asset:///alignment-${mintId().replace(/-/g, "")}.json` },
        // A single throwaway entry, replaced wholesale by the rebuild that follows. It exists
        // only because resolveProject does not classify a combined ref as a sequence while its
        // alignment is empty (resolve-project.ts, `alignment.length > 0`), and the rebuild needs
        // it classified to find it.
        //
        // Deliberately NOT the tracks' alignments concatenated: those entries are objects on
        // the recordings' refs, and writeSequenceAlignment's reconcilePreservingEnds reuses
        // prev entries by reference. Sharing them entangles the combined array with the
        // per-track ones, which corrupts the tracks (measured: one speaker's alignment ended
        // with the other's first word, the track then failed to pair, and the whole speaker
        // vanished from the sequence).
        alignment: [{ word: "", startTime: 0, endTime: 0 }],
        alignmentSource: [],
      },
    },
  } as unknown as MediaRef;

  const transcriptId = mintId();
  const timelineId = mintId();
  const superTauId = mintId();
  const tauId = mintId();
  const transcript = {
    id: transcriptId,
    name: spec.name,
    type: "transcript",
    transcriptVoiceoverRefId: refId,
    gain: 1,
    pan: 0,
    isMuted: false,
    isSoloed: false,
    timeline: {
      id: timelineId,
      superTau: {
        id: superTauId,
        type: "superTau",
        effects: [],
        gain: 1,
        pan: 0,
        taus: [
          {
            id: tauId,
            text: { string: "", attributes: [] },
            ignoreAlignment: false,
            isBlocked: false,
            isScriptClip: false,
            audioSegment: { offset: 0, duration, gain: 1, speed: 1, suppressAutoMerge: false, effects: [], mediaRefId: refId },
          },
        ],
      },
      ...anchorTracks(mintId, { type: "voiceoverMetadataTrack", id: mintId(), components: [] }),
    },
    effects: [],
    suppressRoomtone: false,
  } as unknown as Transcript;

  return { type: "addSequence", scenes, mediaRef, transcript };
}

export interface AddSequenceResult {
  /** the project after the sequence and its composition */
  project: ResolvedProject;
  /** every edit, in order: addSequence, rebuildSequenceAlignment, addComposition */
  edits: Edit[];
  /** the new sequence, in `project` */
  sequence: ResolvedSequence;
  /** the combined transcript's text, as the rebuild wrote it */
  text: string;
  composition: CreateCompositionStats;
  /** speaker-change breaks taken off the new tracks (`stripSpeakerChangeBreaks`), per track name */
  strippedBreaks: Record<string, number>;
  /** pre-existing objects ("kind:id") that applying ANY edit list changes: the start-card heal
   *  every save makes (ensureCompositionStartCards). Not this command's doing; reported. */
  normalized: string[];
}

/** Add the sequence `spec` describes, and its full-sequence composition. Pure: `project` is
 *  never mutated. Throws when anything that was already in the project would change beyond
 *  what every save does to it (`normalized`).
 *
 *  `stripSpeakerChangeBreaks`: take the "\n" off the new tracks' words where the other speaker
 *  comes in (lint track-speaker-change-break's own fix, `setTrackTrailings`): those breaks
 *  belong to the sequence text, which the roll-up writes itself, so the stored text does not
 *  change. `create` leaves them, as it always has. */
export function addSequence(project: ResolvedProject, spec: NewSequenceSpec, opts: { stripSpeakerChangeBreaks?: boolean } = {}): AddSequenceResult {
  const add = newSequenceEdit(project, spec);
  const seqRefId = add.mediaRef.id as SeqRefId;
  // The sequence is new, so this rebuild is a full roll-up (no partial base exists for it).
  const seqEdits: Edit[] = [add, { type: "rebuildSequenceAlignment", sequenceMediaRefId: seqRefId, preserveCompText: true }];
  let withSeq = applyEdits(project, seqEdits);

  const strippedBreaks: Record<string, number> = {};
  if (opts.stripSpeakerChangeBreaks) {
    const strip: Edit[] = [];
    for (const s of scanSpeakerChangeBreaks(withSeq)) {
      if (s.sequence.mediaRef.id !== seqRefId || s.flagged.length === 0 || s.unfixable) continue;
      strip.push(stripEdit(s.track.mediaRef.id as TrackRefId, s.track.scene.id, s.flagged));
      strippedBreaks[s.track.scene.name ?? s.track.scene.id] = s.flagged.length;
    }
    if (strip.length > 0) {
      withSeq = applyEdits(withSeq, strip);
      seqEdits.push(...strip);
    }
  }

  const idx = withSeq.sequences.findIndex((s) => s.mediaRef.id === seqRefId);
  if (idx < 0) throw new Error(`add-sequence: the new sequence ${seqRefId} did not resolve`);
  const text = withSeq.sequences[idx].transcript.timeline.superTau.taus[0]?.text.string ?? "";

  const { edits: compEdits, stats } = computeCreateCompositionEdits(withSeq, {
    compositionName: spec.name,
    sequenceName: String(idx), // by index: this run's sequence, whatever the others are called
    text,
  });
  const after = applyEdits(withSeq, compEdits);
  const sequence = after.sequences.find((s) => s.mediaRef.id === seqRefId);
  if (!sequence) throw new Error(`add-sequence: the new sequence ${seqRefId} did not resolve once its composition was made`);

  // Everything that was there must still be exactly as it was, measured against the project as
  // any save leaves it (an empty edit list applied), since that much is not ours to avoid.
  const baseline = applyEdits(project, []).doc;
  const normalized = changedObjects(existingObjects(project.doc), baseline);
  const changed = changedObjects(existingObjects(baseline), after.doc);
  if (changed.length > 0) throw new Error(`add-sequence: would change what is already in the project: ${changed.join(", ")}`);

  return { project: after, edits: [...seqEdits, ...compEdits], sequence, text, composition: stats, strippedBreaks, normalized };
}

// ─── add-sequence: a new sequence from an existing one's recordings ──────────

/** The sequence `query` names: exactly one, by label (case ignored) — an exact match, else the
 *  only one containing it. Refuses none and several. */
export function findOneSequence(project: ResolvedProject, query: string): ResolvedSequence {
  const q = query.trim().toLowerCase();
  const names = (ss: ResolvedSequence[]) => ss.map((s) => `"${sequenceLabel(s)}"`).join(", ");
  const exact = project.sequences.filter((s) => sequenceLabel(s).toLowerCase() === q || s.transcript.name?.toLowerCase() === q);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) throw new Error(`--from "${query}" names ${exact.length} sequences: ${names(exact)}`);
  const part = project.sequences.filter((s) => sequenceLabel(s).toLowerCase().includes(q));
  if (part.length === 1) return part[0];
  if (part.length > 1) throw new Error(`--from "${query}" matches ${part.length} sequences: ${names(part)}. Name one exactly.`);
  throw new Error(`--from "${query}" names no sequence. Sequences: ${names(project.sequences) || "(none)"}`);
}

/** Is `name` taken by a sequence or a composition (case ignored)? Says by which. */
export function nameTaken(project: ResolvedProject, name: string): string | undefined {
  const q = name.trim().toLowerCase();
  const seq = project.sequences.find((s) => sequenceLabel(s).toLowerCase() === q || s.transcript.name?.toLowerCase() === q);
  if (seq) return `a sequence is already called "${sequenceLabel(seq)}"`;
  const comp = project.compositions.find((c) => c.composition.name?.toLowerCase() === q);
  if (comp) return `a composition is already called "${comp.composition.name}"`;
  return undefined;
}

export interface FromTrack extends NewSequenceTrack {
  /** the recording's length, seconds */
  duration: number;
  /** the speaker (the recording's default voice), when it has one */
  speaker?: string;
  /** the recording's file name */
  file: string;
  /** the --from track's text did not pair with the recording's words: raw words stand in */
  drifted: boolean;
  /** the --from track scene carries a picture (videoMetadata); the new track does not */
  video: boolean;
}

export interface AddSequencePlan {
  spec: Omit<NewSequenceSpec, "mintId">;
  from: ResolvedSequence;
  tracks: FromTrack[];
}

/** What `descript add-sequence <name> --from <sequence>` would create: one fresh track per
 *  recording the --from sequence's tracks play, in its track order, with the recording's own
 *  words. Refuses a taken name and a --from that names no sequence or several. */
export function planAddSequenceFrom(project: ResolvedProject, opts: { name: string; from: string }): AddSequencePlan {
  const name = opts.name.trim();
  if (!name) throw new Error("the new sequence needs a name");
  const taken = nameTaken(project, name);
  if (taken) throw new Error(`refusing "${name}": ${taken}`);
  const from = findOneSequence(project, opts.from);
  const order = from.mediaRef.audio?.trackSceneIds ?? [];
  if (from.tracks.length === 0 || from.tracks.length !== order.length) {
    throw new Error(`sequence "${sequenceLabel(from)}" has ${order.length} track(s), of which ${from.tracks.length} resolve to a recording with words: refusing to drop a speaker`);
  }
  const seen = new Set<string>();
  const tracks: FromTrack[] = [];
  for (const sceneId of order) {
    const t = from.tracks.find((x) => x.scene.id === sceneId);
    if (!t) throw new Error(`sequence "${sequenceLabel(from)}": track ${sceneId} does not resolve to a recording with words: refusing to drop a speaker`);
    const ref = t.mediaRef;
    if (seen.has(ref.id)) continue; // two tracks of one recording: one fresh track plays it
    seen.add(ref.id);
    // The recording's own words: its per-file transcript's text, paired with its alignment
    // (the same pairing create writes the track text with).
    const fileText = t.transcript.timeline.superTau.taus.map((x) => x.text.string).join("");
    const { text, drifted } = sourceTranscriptText(fileText, t.alignment as unknown as Parameters<typeof sourceTranscriptText>[1]);
    const voice = ref.audio?.defaultVoiceId;
    tracks.push({
      mediaRefId: ref.id,
      name: t.scene.name ?? (voice ? project.voiceMap.byId.get(voice) : undefined) ?? ref.displayName ?? ref.id,
      text,
      duration: ref.audio?.duration ?? 0,
      speaker: voice ? project.voiceMap.byId.get(voice) : undefined,
      file: ref.displayName ?? ref.id,
      drifted,
      video: !!t.scene.videoMetadata,
    });
  }
  return { spec: { name, tracks: tracks.map(({ mediaRefId, name: n, text }) => ({ mediaRefId, name: n, text })) }, from, tracks };
}

/** The pre-existing parts of a document, for the "everything else untouched" check: every
 *  sequence scene, media ref, transcript and composition, by id. */
export function existingObjects(doc: ResolvedProject["doc"]): Map<string, string> {
  const m = new Map<string, string>();
  for (const s of doc.sequenceScenes ?? []) m.set(`scene:${s.id}`, JSON.stringify(s));
  for (const r of doc.mediaLibrary.mediaRefs) m.set(`ref:${r.id}`, JSON.stringify(r));
  for (const t of doc.transcripts ?? []) m.set(`transcript:${t.id}`, JSON.stringify(t));
  for (const c of doc.compositions ?? []) m.set(`comp:${c.id}`, JSON.stringify(c));
  return m;
}

/** The objects of `before` that `after` changed or lost (by "kind:id"). */
export function changedObjects(before: Map<string, string>, after: ResolvedProject["doc"]): string[] {
  const now = existingObjects(after);
  return [...before].filter(([k, v]) => now.get(k) !== v).map(([k]) => k);
}
