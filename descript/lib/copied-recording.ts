/**
 * copied-recording.ts — a recording of one project as it arrives in another: Descript copies the sound
 * (the asset keeps its guid), and everything else the document holds for it is read here.
 *
 *   in      the other project's document, and the names someone typed
 *   out     an ArrivedRecording for each (arrived-recording.ts)
 *   owns    which recordings a project offers, and what of a media ref goes along
 *   not     the copying of the sound, the document it arrives in
 */
import type { TrackT } from "./clock-types.js";
import { stemOf, type ArrivedRecording, type RecordingEntry } from "./arrived-recording.js";
import { buildMediaTranscript } from "./media-ref.js";
import { selectComposition } from "./pick-comp.js";
import type { AlignmentWord, DescriptDocument, MediaRef, MediaRefAudio, Transcript } from "./types.js";

/** A recording a project offers: its ref and its own transcript. */
export interface SourceRecording {
  name: string;
  ref: MediaRef & { audio: MediaRefAudio; assetGuid: string };
  transcript: Transcript;
}

/** The recordings of a project: what has sound of its own and a transcript of its own. That leaves out
 *  the sequences (their sound is their tracks') and the room tone Descript makes. */
export function recordingsOf(doc: DescriptDocument): SourceRecording[] {
  const transcripts = new Map(doc.transcripts.map((t) => [t.transcriptVoiceoverRefId, t]));
  return doc.mediaLibrary.mediaRefs.flatMap((ref) => {
    const { audio, assetGuid } = ref;
    const transcript = transcripts.get(ref.id);
    if (!audio || audio.trackSceneIds || !assetGuid || !transcript) return [];
    return [{ name: ref.displayName ?? ref.name ?? ref.id, ref: { ...ref, audio, assetGuid }, transcript }];
  });
}

const wordsIn = (ref: MediaRef): AlignmentWord<TrackT>[] => (ref.voiceover?.metadata?.alignment ?? []) as AlignmentWord<TrackT>[];

const listed = (rs: SourceRecording[]): string =>
  rs.map((r) => `\n  ${r.name}  (${(r.ref.audio.duration / 60).toFixed(1)} min, ${wordsIn(r.ref).length} words)`).join("") || " (none)";

/** The recording each name means, by the rule compositions go by (pick-comp.ts): the exact name, else
 *  the only one containing it. None, several, or one recording named twice is an error with the list. */
export function pickRecordings(doc: DescriptDocument, names: string[]): SourceRecording[] {
  const all = recordingsOf(doc);
  const picked: SourceRecording[] = [];
  for (const name of names) {
    const m = selectComposition(all, name);
    if (m.status === "none") throw new Error(`no recording is called "${name}". Recordings:${listed(all)}`);
    if (m.status === "ambiguous") throw new Error(`"${name}" means ${m.candidates.length} recordings:${listed(all.filter((r) => m.candidates.includes(r.name)))}`);
    if (picked.includes(m.comp)) throw new Error(`"${name}" is a recording already named: ${m.comp.name}`);
    picked.push(m.comp);
  }
  return picked;
}

/** Who speaks in a recording, as its project names them: its voice, then any other its words are given
 *  to, those with most words first. */
export function speakersOf(doc: DescriptDocument, ref: MediaRef): string[] {
  const count = new Map<string, number>();
  for (const { speaker } of wordsIn(ref)) if (speaker) count.set(speaker.speakerId, (count.get(speaker.speakerId) ?? 0) + 1);
  const ids = [...count].sort((a, b) => b[1] - a[1]).map(([id]) => id);
  return [...new Set([ref.audio?.defaultVoiceId, ...ids])].flatMap((id) => doc.voices?.find((v) => v.id === id)?.name ?? []);
}

/** Fields that name another object of the project the ref is in (doc-references.ts): they mean nothing in another. */
const POINTS_ELSEWHERE = {
  audio: ["defaultVoiceId", "roomtoneRefId", "LEGACY_perChannelRefs", "diarizationWizardResult", "analyses"],
  ref: ["generativeMedia", "printLeadingContinuity", "printTrailingContinuity"],
};
const without = <T extends object>(o: T, keys: string[]): T => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k))) as T;

/** `recording` of `source`, as it arrives in another project: its words, its loudness, what Descript
 *  knows of its file, under new ids. All its words are one speaker's, as an uploaded file's are:
 *  `speaker`, else whoever `source` says. */
export function copiedRecording(source: DescriptDocument, { name: fileName, ref, transcript }: SourceRecording, { speaker, mintId }: { speaker?: string; mintId: () => string }): ArrivedRecording & { unlisted: RecordingEntry } {
  const id = mintId();
  const voice = { id: mintId(), name: speaker || speakersOf(source, ref)[0] || stemOf(fileName) };
  const metadata = ref.voiceover?.metadata ?? {};
  const copy = structuredClone({
    ...without(ref, POINTS_ELSEWHERE.ref),
    id,
    assetKey: mintId(),
    // the room tone stays behind, so it is not said to have been made
    audio: { ...without(ref.audio, POINTS_ELSEWHERE.audio), defaultVoiceId: voice.id, roomtoneRequested: false },
    voiceover: {
      ...ref.voiceover,
      metadata: { voRefMetadataVersion: 1, ...without(metadata, ["alignment", "recognitionChunkBoundaries"]), assetJson: { url: `new-asset:///alignment-${mintId().replace(/-/g, "")}.json` } },
    },
  });
  const { duration } = ref.audio;
  return {
    mediaRefId: id,
    fileName,
    duration,
    words: {
      alignment: structuredClone(wordsIn(ref)),
      text: transcript.timeline.superTau.taus.map((t) => t.text.string).join(""),
      chunkBoundaries: structuredClone(metadata.recognitionChunkBoundaries ?? []),
    },
    unlisted: { voice, ref: copy, transcript: buildMediaTranscript({ name: stemOf(fileName), mediaRefId: id, duration, mintId, style: "create-project" }) },
  };
}
