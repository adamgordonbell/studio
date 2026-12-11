/**
 * media-ref.ts — the document objects that register an uploaded media file: its `MediaRef` and
 * its per-file `transcripts[]` scene. Shared by `descript create` (one per recording) and
 * `descript beds` (one per music WAV) so both write the same shapes.
 *
 * Shapes are the ones Descript itself writes:
 *   - create-project's recordings (cli/create-project.ts, live since 2026): `{id, assetKey,
 *     displayName, isBounced:false, audio:{duration, channelCount, defaultVoiceId?,
 *     appliedDiarizationWizardResult, diarizationRequested, roomtoneRequested, energies},
 *     assetJson:{url:"new-asset:///alignment-<hex>.json"}, isGlobalAsset:true, assetLocalId?,
 *     assetGuid}`; the server later fills `assetJson.quality/guid`.
 *   - a WAV dropped into the app (2026-10-23, test/fixtures/music-layer/app-made-layer.slim.json):
 *     the same core plus `assetKey = id`, `audio.diarization` (one speaker over the whole file)
 *     and a `voiceover` whose `metadata.alignment` is `[]` — music transcribes to no words. The
 *     app also creates a `transcripts[]` scene for the file (`transcriptVoiceoverRefId` = the ref)
 *     with one full-length tau of empty text, registered in the root media folder.
 *
 * What we do NOT write for music: the app's `transcriptReceiptId` / `transcriptionType` (we never
 * run Descript's speech pipeline on a music file, so there is no receipt to name).
 *
 * Pure and browser-clean: every id comes in through `mintId` (the caller's random source — never
 * the apply path). Uploading and probing a local file live in lib/register-media.ts.
 */

import type { AudioEnergies, MediaRef, Transcript } from "./types.js";
import type { Edit } from "./store/types.js";

export interface AudioMediaRefInput {
  id: string;
  displayName: string;
  /** Seconds. */
  duration: number;
  channelCount: number;
  /** The uploaded asset's guid (`uploadAsset().assetGuid`). */
  assetGuid: string;
  /** Default `id` (the app's form); create-project mints its own. */
  assetKey?: string;
  /** Hex id of the voiceover-alignment asset url (`new-asset:///alignment-<hex>.json`). */
  alignmentAssetHex: string;
  energies?: AudioEnergies;
  defaultVoiceId?: string;
  /** create-project's extra field: the local guid of the upload. */
  assetLocalId?: string;
  /** Write the app's one-speaker diarization over the whole file (the dropped-WAV shape). */
  diarization?: boolean;
  /** Write a voiceover with an empty word list (a file that transcribes to nothing — music). */
  emptyVoiceover?: boolean;
}

/** A MediaRef for an uploaded audio(-bearing) file. */
export function buildAudioMediaRef(i: AudioMediaRefInput): MediaRef {
  const ref: Record<string, unknown> = {
    id: i.id,
    assetKey: i.assetKey ?? i.id,
    displayName: i.displayName,
    isBounced: false,
    audio: {
      duration: i.duration,
      channelCount: i.channelCount,
      ...(i.defaultVoiceId ? { defaultVoiceId: i.defaultVoiceId } : {}),
      appliedDiarizationWizardResult: false,
      diarizationRequested: false,
      roomtoneRequested: false,
      ...(i.energies ? { energies: i.energies } : {}),
      ...(i.diarization
        ? { diarization: { segments: [{ speaker: 0, timeRange: { offset: 0, duration: i.duration }, distance: 0 }], speakerCount: 1 } }
        : {}),
    },
    assetJson: { url: `new-asset:///alignment-${i.alignmentAssetHex}.json` },
    isGlobalAsset: true,
    ...(i.assetLocalId ? { assetLocalId: i.assetLocalId } : {}),
    assetGuid: i.assetGuid,
  };
  if (i.emptyVoiceover) {
    ref.voiceover = {
      recognitionFailed: false,
      wasImportedForAlignment: false,
      wasRecordedInDescript: false,
      metadata: {
        voRefMetadataVersion: 1,
        assetJson: { url: `new-asset:///alignment-${i.alignmentAssetHex}.json` },
        alignment: [],
      },
      regenerateRecognition: false,
    };
  }
  return ref as unknown as MediaRef;
}

export interface MediaTranscriptInput {
  name: string;
  mediaRefId: string;
  duration: number;
  /** Random source for the scene's ids (scene, timeline, superTau, tau, tracks). */
  mintId: () => string;
  /** "app-drop" (default): the app's dropped-WAV scene. "create-project": the shape create-project
   *  has always written — a cues track, `isScriptClip:false` on the tau, a minted id (not
   *  `temp:vo-meta-track`) on the voiceover-metadata track. Kept so the refactor changes nothing. */
  style?: "app-drop" | "create-project";
}

/** The per-file `transcripts[]` scene: one full-length tau of empty text over the file. */
export function buildMediaTranscript(i: MediaTranscriptInput): Transcript {
  const track = (type: string) => ({ type, id: i.mintId(), components: [] });
  const cp = i.style === "create-project";
  return {
    id: i.mintId(),
    name: i.name,
    type: "transcript",
    transcriptVoiceoverRefId: i.mediaRefId,
    gain: 1,
    pan: 0,
    isMuted: false,
    isSoloed: false,
    timeline: {
      id: i.mintId(),
      superTau: {
        id: i.mintId(),
        type: "superTau",
        effects: [],
        gain: 1,
        pan: 0,
        taus: [
          {
            id: i.mintId(),
            text: { string: "", attributes: [] },
            audioSegment: { mediaRefId: i.mediaRefId, offset: 0, duration: i.duration, gain: 1, suppressAutoMerge: false, speed: 1, effects: [] },
            ignoreAlignment: false,
            isBlocked: false,
            ...(cp ? { isScriptClip: false } : {}),
          },
        ],
      },
      noAudioTrack: track("noAudioTrack"),
      LEGACY_voiceoverMetadataTrack: cp ? track("voiceoverMetadataTrack") : { type: "voiceoverMetadataTrack", id: "temp:vo-meta-track", components: [] },
      pins: track("pinsTrack"),
      ...(cp ? { cues: track("cueTrack") } : {}),
      cards: track("cardTrack"),
    },
    effects: [],
    suppressRoomtone: false,
  } as unknown as Transcript;
}

/** What `descript beds` registers for a music file: the app's dropped-WAV ref + transcript scene,
 *  as one `addMediaRef` edit. */
export function musicMediaRefEdit(i: {
  displayName: string;
  duration: number;
  channelCount: number;
  assetGuid: string;
  energies?: AudioEnergies;
  mintId: () => string;
}): Extract<Edit, { type: "addMediaRef" }> {
  const id = i.mintId();
  const mediaRef = buildAudioMediaRef({
    id,
    displayName: i.displayName,
    duration: i.duration,
    channelCount: i.channelCount,
    assetGuid: i.assetGuid,
    alignmentAssetHex: i.mintId().replace(/-/g, ""),
    energies: i.energies,
    diarization: true,
    emptyVoiceover: true,
  });
  const transcript = buildMediaTranscript({ name: i.displayName.replace(/\.[^.]+$/, ""), mediaRefId: id, duration: i.duration, mintId: i.mintId });
  return { type: "addMediaRef", mediaRef, transcript };
}
