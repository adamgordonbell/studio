/**
 * arrived-recording.ts — a recording that has come into a project with its words, and what is made
 * of such recordings there.
 *
 *   in      a document, and the recordings that arrived. Two things make one (cli/create-project.ts):
 *           a file uploaded and transcribed, and a copy from another project (copied-recording.ts)
 *   out     the document with their words, one sequence over them, and its composition
 *   owns    how a recording is listed in a document, and whose its words are there
 *   not     where a recording came from, the network, the save gate
 */
import { addSequence, type AddSequenceResult } from "./add-sequence.js";
import type { TrackT } from "./clock-types.js";
import { resolveProject, storeWords } from "./doc-helpers.js";
import { must } from "./maps.js";
import { Refused } from "./refused.js";
import { sourceTranscriptText } from "./resolve-formatted-words.js";
import { BLANK } from "./text-of-clip.js";
import type { AlignmentWord, DescriptDocument, MediaRef, Transcript } from "./types.js";

/** What was said in a recording. */
export interface RecordingWords {
  /** On the recording's clock. Who says them is set where they are stored: the voice the recording has there. */
  alignment: AlignmentWord<TrackT>[];
  /** The same words as written text; empty when nobody speaks. */
  text: string;
  /** The stretches the speech service heard it in, kept as they came. */
  chunkBoundaries: unknown[];
}

/** What a document holds for one recording before its words are in it. */
export interface RecordingEntry {
  voice: { id: string; name: string };
  ref: MediaRef;
  transcript: Transcript;
}

export interface ArrivedRecording {
  mediaRefId: string;
  /** What names the recording when its voice does not. */
  fileName: string;
  /** Seconds. */
  duration: number;
  words: RecordingWords;
  /** What the document has yet to list. An uploaded file has none left: Descript transcribes only a
   *  file the document lists already. */
  unlisted?: RecordingEntry;
}

/** A file name without its extension: what a recording is called when nobody says. */
export const stemOf = (fileName: string): string => fileName.replace(/\.[^.]+$/, "");

const VOICE_COLORS = ["lime", "grape", "sky", "amber", "rose", "teal"];

/** Put a recording and its voice in `doc`, which is changed. */
export function listRecording(doc: DescriptDocument, { voice, ref }: Pick<RecordingEntry, "voice" | "ref">): void {
  const voices = (doc.voices ??= []);
  voices.push({ type: "voice", ...voice, color: VOICE_COLORS[voices.length % VOICE_COLORS.length] });
  doc.mediaLibrary.mediaRefs.push(ref);
  must(doc.rootMediaFileFolder, "rootMediaFileFolder").items.push({ id: ref.id, type: "media_reference" });
}

/** Put a recording's own transcript in `doc`, which is changed. */
export function listTranscript(doc: DescriptDocument, transcript: Transcript): void {
  doc.transcripts.push(transcript);
  (doc as unknown as { rootMediaFolder: { items: string[] } }).rootMediaFolder.items.push(transcript.id);
}

/** One recording as it stands in the document: what the sequence's track is made from. */
export interface PlacedRecording {
  mediaRefId: string;
  name: string;
  text: string;
  wordCount: number;
  /** Why its text did not pair with its words, which then stand in for it. */
  unpaired?: Error;
}

/** A recording's words go into its ref, and its text, paired with them, into its transcript (which is
 *  listed empty: Descript's validity check refuses an empty text over real words). Changes `doc`. */
function place(doc: DescriptDocument, { mediaRefId, fileName, words, unlisted }: ArrivedRecording): PlacedRecording {
  if (unlisted) {
    const { assetGuid } = unlisted.ref;
    const had = doc.mediaLibrary.mediaRefs.find((r) => r.assetGuid === assetGuid);
    if (had) throw new Refused(`"${fileName}" is in the project already, as "${had.displayName ?? had.id}". For another sequence of it: descript add-sequence`);
    listRecording(doc, unlisted);
    listTranscript(doc, unlisted.transcript);
  }
  const ref = doc.mediaLibrary.mediaRefs.find((r) => r.id === mediaRefId);
  if (!ref) throw new Error(`Source ref ${mediaRefId} not found in fetched document`);
  const voiceId = ref.audio?.defaultVoiceId;
  // the voice this run gave the recording (the project may have others)
  const name = doc.voices?.find((v) => v.id === voiceId)?.name ?? stemOf(fileName);

  const speaker = voiceId ? { speaker: { speakerId: voiceId, confidence: 1 } } : {};
  const alignment = words.alignment.map((w) => ({ ...w, ...speaker }));
  const metadata = ref.voiceover?.metadata;
  if (alignment.length > 0 && metadata) {
    storeWords(metadata, { alignment });
    metadata.recognitionChunkBoundaries = words.chunkBoundaries;
  }
  const { text: paired, drifted, err } = sourceTranscriptText(words.text, alignment);
  const text = paired || BLANK;
  const clip = doc.transcripts.find((t) => t.transcriptVoiceoverRefId === mediaRefId)?.timeline.superTau.taus[0];
  if (clip) clip.text.string = text;
  return { mediaRefId, name, text, wordCount: alignment.length, ...(drifted ? { unpaired: err as Error } : {}) };
}

export interface AddArrivedOptions {
  /** The sequence's name, and its composition's; without one, the recordings' names joined. */
  sequenceName?: string;
  /** A composition the new one takes the place of: a new project's blank one. */
  replaces?: string;
  mintId: () => string;
  onPlaced?: (r: PlacedRecording) => void;
}

/** `doc` with the recordings' words, a sequence of one whole-file track each, rolled up from them, and
 *  its full-sequence composition (the code `descript add-sequence` runs). `doc` is not changed. */
export function addArrivedRecordings(doc: DescriptDocument, arrived: ArrivedRecording[], { sequenceName, replaces, mintId, onPlaced }: AddArrivedOptions): { doc: DescriptDocument; name: string; added: AddSequenceResult } {
  const withWords = structuredClone(doc);
  const tracks = arrived.map((r) => {
    const placed = place(withWords, r);
    onPlaced?.(placed);
    return { mediaRefId: placed.mediaRefId, name: placed.name, text: placed.text };
  });
  const name = sequenceName ?? tracks.map((t) => t.name).join(" and ");
  const added = addSequence(resolveProject(withWords), { name, tracks, duration: Math.max(...arrived.map((r) => r.duration)), mintId });

  const out = added.project.doc;
  if (replaces !== undefined) {
    out.compositions = out.compositions.filter((c) => c.id !== replaces);
    if (out.rootCompositionFolder) {
      out.rootCompositionFolder.items = out.rootCompositionFolder.items.filter((item) => (typeof item === "object" && "id" in item ? item.id : item) !== replaces);
    }
  }
  return { doc: out, name, added };
}
