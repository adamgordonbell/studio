/**
 * overdub.ts — the document side of Descript's AI-speaker ("overdub" / imputation) clips, pure.
 *
 * A generated line lives in the document as (shapes copied from a UI-made clip, 2026-11-04, and
 * a real project backup — docs/overdub-api-findings.md):
 *   - a MediaRef with `source: "overdub"` and an `assetJson` of `asset_type: "imputation"` whose
 *     wav the SERVER created (we never upload); its `voiceover.metadata.alignment` holds the
 *     generated words so the app can show, edit and regenerate them;
 *   - a `transcripts[]` scene for that file (one full-length tau, words joined by spaces),
 *     registered in `rootMediaFolder`, with the ref in `rootMediaFileFolder`;
 *   - the composition tau pointed at the ref (`audioSegment` offset 0 → duration), carrying
 *     `overdubInfo` (task id/key, the requested text, `state: "done"`) — the field the app's
 *     "regenerate" reads — and `defaultSpeaker` = the voice.
 *
 * No I/O here: the CLI (cli/add-narration.ts) posts the jobs, downloads the wav for its duration,
 * and hands the facts in. Ids come in through `mintId`.
 */

import { asRef } from "./clock-types.js";
import type { DescriptDocument, MediaRef, Tau, Transcript, Voice } from "./types.js";
import { buildMediaTranscript } from "./media-ref.js";

/** A word of the server's `multilingual_alignment`. */
export interface GeneratedWord {
  word: string;
  start_time: number;
  end_time: number;
}

export interface OverdubAsset {
  /** `result.imputation_audio_asset_id`. */
  assetGuid: string;
  /** `result.imputation_audio_artifact_id`. */
  artifactGuid: string;
  /** From the artifact listing. */
  size: number;
  md5: string;
  /** ffprobe of the downloaded wav. */
  duration: number;
  sampleRate: number;
  channelCount: number;
  words: GeneratedWord[];
}

export interface OverdubJob {
  taskId: string;
  requestedText: string;
  backendVoiceId: string;
  /** Who generated it; the app writes its install id. */
  startedByInstallId?: string;
}

/** The voice entry the app writes when an AI speaker is added to a project. */
export interface AiVoiceSpec {
  id: string;
  name: string;
  backendVoiceId: string;
  color?: string;
}

/** The composition's text-only clips (no audio, some text), in two lists: narration to voice, and
 *  those that start with a `[label] `. The build writes a quote it could not place as `[Speaker] text`:
 *  that is tape, not a line to voice. But a narration line can start with a bracket too, and the
 *  document does not say which is which, so the caller has to show the second list. */
export function textClips(taus: Tau[]): { narration: Tau[]; labelled: Tau[] } {
  const clips = taus.filter((t) => !t.audioSegment && t.text.string.trim().length > 0);
  const isLabelled = (t: Tau) => /^\[[^\]]+\]\s/.test(t.text.string);
  return { narration: clips.filter((t) => !isLabelled(t)), labelled: clips.filter(isLabelled) };
}

/** The document's AI voice entry for `backendVoiceId`, or undefined. */
export function findAiVoice(doc: DescriptDocument, backendVoiceId: string): Voice | undefined {
  return (doc.voices ?? []).find((v) => (v as { backendVoiceId?: string }).backendVoiceId === backendVoiceId);
}

/** Add (or upgrade) the AI voice entry: an existing voice of the same name (the build's "Narrator"
 *  placeholder speaker) gains `backendVoiceId` + `consentStatus`; otherwise a new voice is pushed.
 *  Returns the voice's id (the `speakerId` the taus carry). Mutates `doc`. */
export function ensureAiVoice(doc: DescriptDocument, spec: AiVoiceSpec): string {
  const existing = findAiVoice(doc, spec.backendVoiceId);
  if (existing) return existing.id;
  doc.voices ??= [];
  const byName = doc.voices.find((v) => v.name.toLowerCase() === spec.name.toLowerCase());
  if (byName) {
    Object.assign(byName, { backendVoiceId: spec.backendVoiceId, consentStatus: "verified" });
    return byName.id;
  }
  doc.voices.push({ type: "voice", id: spec.id, name: spec.name, color: spec.color ?? "mango", backendVoiceId: spec.backendVoiceId, consentStatus: "verified" } as Voice);
  return spec.id;
}

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** An overdub ref already in the document whose generated words are `text` (same voice) — lets a
 *  rebuilt composition reuse yesterday's generation instead of paying for it again. */
export function findExistingOverdub(doc: DescriptDocument, text: string, speakerId: string): (OverdubRef & { assetGuid: string }) | undefined {
  const want = norm(text);
  return doc.mediaLibrary.mediaRefs.find((r): r is OverdubRef & { assetGuid: string } => {
    if (r.source !== "overdub" || !r.audio || !r.assetGuid) return false;
    const words = r.voiceover?.metadata?.alignment ?? [];
    if (words.length === 0) return false;
    const sameVoice = words.every((w) => (w as { speaker?: { speakerId?: string } }).speaker?.speakerId === speakerId);
    return sameVoice && norm(words.map((w) => w.word).join(" ")) === want;
  });
}

/** The audio a finished generation task names. */
export function generatedAudio(result: { imputation_audio_asset_id?: string; imputation_audio_artifact_id?: string }): { assetGuid: string; artifactGuid: string } {
  const { imputation_audio_asset_id: assetGuid, imputation_audio_artifact_id: artifactGuid } = result;
  if (!assetGuid || !artifactGuid) throw new Error("the generation finished without audio");
  return { assetGuid, artifactGuid };
}

/** The media ref of a generated line: always has its audio. */
type OverdubRef = MediaRef & { audio: NonNullable<MediaRef["audio"]> };

/** Build the MediaRef for a server-generated overdub asset (the app's `Ip` + imputation assetJson). */
export function buildOverdubMediaRef(i: { id: string; asset: OverdubAsset; speakerId: string; alignmentAssetHex: string }): OverdubRef {
  const { asset } = i;
  const url = `https://fake-url.example.com/imputation-artifact-${asset.assetGuid}.wav`;
  const audioMeta = { bitrate: asset.sampleRate * 16 * asset.channelCount, channel_count: asset.channelCount, codec: "pcm_s16le", sample_rate: asset.sampleRate };
  const original = {
    url,
    md5: asset.md5,
    size: asset.size,
    artifact_local_id: asset.artifactGuid,
    artifact_guid: asset.artifactGuid,
    audio: audioMeta,
  };
  return {
    id: i.id,
    assetKey: i.id,
    displayName: `overdub-${i.id}.wav`,
    isBounced: false,
    audio: {
      duration: asset.duration,
      channelCount: asset.channelCount,
      appliedDiarizationWizardResult: false,
      diarizationRequested: false,
      roomtoneRequested: false,
    },
    voiceover: {
      recognitionFailed: false,
      wasImportedForAlignment: false,
      wasRecordedInDescript: false,
      metadata: {
        voRefMetadataVersion: 1,
        alignment: asset.words.map((w) => ({ word: w.word, startTime: w.start_time, endTime: w.end_time, speaker: { speakerId: i.speakerId }, attrs: 0 })),
        assetJson: { url: `new-asset:///alignment-${i.alignmentAssetHex}.json` },
      },
      regenerateRecognition: false,
    },
    source: "overdub",
    assetJson: {
      guid: asset.assetGuid,
      local_id: asset.assetGuid,
      quality: { original },
      default_display_name: "overdub",
      asset_type: "imputation",
      is_bounced: false,
      is_global_asset: true,
      ...original,
    },
    isGlobalAsset: true,
    assetGuid: asset.assetGuid,
    assetLocalId: asset.assetGuid,
  } as unknown as OverdubRef;
}

/** The per-file transcript scene for an overdub ref: one tau over the whole file whose text is
 *  the generated words joined by spaces (what the app writes — no punctuation). */
export function buildOverdubTranscript(i: { mediaRef: OverdubRef; words: GeneratedWord[]; mintId: () => string }): Transcript {
  const t = buildMediaTranscript({ name: (i.mediaRef.displayName ?? "").replace(/\.wav$/, ""), mediaRefId: i.mediaRef.id, duration: i.mediaRef.audio.duration, mintId: i.mintId });
  const tau = t.timeline.superTau.taus[0];
  tau.text = { string: i.words.map((w) => w.word).join(" "), attributes: [] };
  return t;
}

/** A small stable integer the app stores as `taskKey` (it hashes its own task struct; any
 *  per-task integer serves the same purpose for regenerate). */
export function taskKeyFor(taskId: string): number {
  let h = 0;
  for (const ch of taskId) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % 2147483647;
}

/**
 * Register one generated line in the document and point its composition tau at it. Mutates `doc`
 * and `tau`. Returns the new ref (or the reused one).
 */
export function attachOverdub(
  doc: DescriptDocument,
  tau: Tau,
  i: { job: OverdubJob; asset: OverdubAsset; speakerId: string; mintId: () => string; reuse?: OverdubRef },
): MediaRef {
  let ref = i.reuse;
  if (!ref) {
    ref = buildOverdubMediaRef({ id: i.mintId(), asset: i.asset, speakerId: i.speakerId, alignmentAssetHex: i.mintId().replace(/-/g, "") });
    doc.mediaLibrary.mediaRefs.push(ref);
    doc.rootMediaFileFolder ??= { id: i.mintId(), items: [] } as unknown as NonNullable<DescriptDocument["rootMediaFileFolder"]>;
    doc.rootMediaFileFolder.items.push({ id: ref.id, type: "media_reference" });
    const transcript = buildOverdubTranscript({ mediaRef: ref, words: i.asset.words, mintId: i.mintId });
    doc.transcripts.push(transcript);
    doc.rootMediaFolder ??= { id: i.mintId(), items: [] } as unknown as NonNullable<DescriptDocument["rootMediaFolder"]>;
    (doc.rootMediaFolder.items as unknown[]).push(transcript.id);
  }
  const duration = ref.audio.duration;
  tau.audioSegment = { mediaRefId: ref.id, offset: asRef(0), duration, gain: 1, suppressAutoMerge: false, speed: 1, effects: [] };
  tau.isScriptClip = false;
  tau.ignoreAlignment = false;
  tau.isBlocked = false;
  tau.defaultSpeaker = { speakerId: i.speakerId };
  (tau as Tau & { overdubInfo?: unknown }).overdubInfo = {
    taskKey: taskKeyFor(i.job.taskId),
    taskData: { backendVoiceId: i.job.backendVoiceId },
    state: "done",
    gibberishCount: 0,
    isRegeneration: false,
    requestedText: i.job.requestedText,
    taskId: i.job.taskId,
    ...(i.job.startedByInstallId ? { startedByInstallId: i.job.startedByInstallId } : {}),
    lipSyncState: "done",
  };
  return ref;
}
