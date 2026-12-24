#!/usr/bin/env tsx
/**
 * Create a new Descript project from recordings: media files, or recordings of another project.
 *
 * Usage:
 *   descript create <name> [--speakers name1,name2] <file1> [file2 ...]
 *   descript create <name> --from <source project> [--speakers name1,name2] <recording name> [...]
 *   (either with --into <projectId>: into that project, as `descript add-media` does)
 *
 * A file is uploaded and transcribed. With --from, nothing is: Descript copies each recording's sound
 * from the source project, which is only read, and its words, speaker and loudness come from that
 * project's document. A name means the recording with exactly that name, else the only one containing it.
 *
 * Either way a recording has then arrived with its words (lib/arrived-recording.ts), and the rest is
 * the same: one sequence over the recordings, and its full-sequence composition.
 */

import { asTrack } from "../lib/clock-types.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { addArrivedRecordings, listRecording, listTranscript, stemOf, type ArrivedRecording, type RecordingWords } from "../lib/arrived-recording.js";
import { copiedRecording, pickRecordings, speakersOf } from "../lib/copied-recording.js";
import { makeTrack } from "../lib/doc-helpers.js";
import { energiesForFile } from "../lib/audio/audio-energy.js";
import { seedAudioSlot } from "../lib/audio-cache-dir.js";
import { buildAudioMediaRef, buildMediaTranscript } from "../lib/media-ref.js";
import {
  getDescriptJWT,
  api,
  getDriveId,
  jwtTimeRemaining,
  ensureFreshJwt,
  assertProjectInfo,
  generateCommits,
  replayCommits,
  validateDocumentDeep,
  cleanCommitMetadata,
  postCommitsInBatches,
  editProjectInPlace,
  uploadAsset,
  copyMediaAssets,
} from "../lib/descript-api.js";
import type { AssetUploadResult } from "../lib/descript-api.js";
import { fetchDocument } from "../lib/transport/fetch.js";
import type {
  ProjectInfo,
  DescriptDocument,
} from "../lib/types.js";
import { saveFindings, writePreSaveBackup } from "../lib/store/project-store.js";
import { commandFlags, numFlag, orFlagExit } from "./flags.js";
import { inputPath } from "./typed-path.js";
import { EXIT, runMain } from "./exit.js";
import { resolveProjectId } from "./shared.js";
import { Refused } from "../lib/refused.js";

// ─── Types ───────────────────────────────────────────────────────────────────

interface VideoInfo {
  path: string;
  filename: string;
  ext: string;
  fileSize: number;
  duration: number;
  width: number;
  height: number;
  framerateNum: number;
  framerateDen: number;
  audioChannels: number;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

export function probeVideo(filePath: string): VideoInfo {
  const filename = path.basename(filePath);
  const ext = path.extname(filePath).replace(".", "");
  const fileSize = fs.statSync(filePath).size;

  const raw = execFileSync("ffprobe", ["-v", "quiet", "-print_format", "json", "-show_streams", "-show_format", filePath], { encoding: "utf-8" });
  const probe = JSON.parse(raw);
  const videoStream = probe.streams?.find(
    (s: Record<string, unknown>) => s.codec_type === "video",
  );
  const audioStream = probe.streams?.find(
    (s: Record<string, unknown>) => s.codec_type === "audio",
  );
  const duration = Number(
    probe.format?.duration || videoStream?.duration || "0",
  );

  let framerateNum = 30,
    framerateDen = 1;
  if (videoStream?.r_frame_rate) {
    const [n, d] = videoStream.r_frame_rate.split("/").map(Number);
    if (n && d) {
      framerateNum = n;
      framerateDen = d;
    }
  }

  return {
    path: filePath,
    filename,
    ext,
    fileSize,
    duration,
    width: videoStream?.width || 1920,
    height: videoStream?.height || 1080,
    framerateNum,
    framerateDen,
    audioChannels: audioStream?.channels || 2,
  };
}

/**
 * Build a blank Descript document matching what the Descript UI creates
 * for a new empty project. Structure verified against 120-blank.debackup.
 */
function buildBlankDocument(projectName: string, projectId: string): DescriptDocument {
  const compositionId = crypto.randomUUID();
  const tau1Id = crypto.randomUUID();
  const tau2Id = crypto.randomUUID();

  return {
    documentVersion: "137.0.0",
    // the project's own id, as in a project the app makes (it used to be a second random id,
    // which sent every local-state lookup by the document's id to a folder that did not exist)
    projectId,
    mediaLibrary: { mediaRefs: [] },
    voices: [],
    compositions: [
      {
        name: projectName,
        gain: 1,
        pan: 0,
        isMuted: false,
        isSoloed: false,
        timeline: {
          id: crypto.randomUUID(),
          superTau: {
            id: crypto.randomUUID(),
            type: "superTau",
            taus: [
              {
                id: tau1Id,
                text: { string: "\u200B", attributes: [] },
                audioSegment: {
                  offset: 0,
                  duration: 5,
                  gain: 1,
                  suppressAutoMerge: false,
                  speed: 1,
                  effects: [],
                },
                ignoreAlignment: false,
                isBlocked: false,
                isScriptClip: false,
              },
              {
                id: tau2Id,
                text: { string: "", attributes: [] },
                ignoreAlignment: false,
                isBlocked: false,
                isScriptClip: false,
              },
            ],
            effects: [],
            gain: 1,
            pan: 0,
          },
          noAudioTrack: makeTrack("noAudioTrack"),
          LEGACY_voiceoverMetadataTrack: {
            type: "voiceoverMetadataTrack",
            id: "temp:vo-meta-track",
            components: [],
          },
          pins: makeTrack("pinsTrack"),
          cues: makeTrack("cueTrack"),
          cards: {
            type: "cardTrack",
            id: crypto.randomUUID(),
            components: [
              {
                type: "cardBoundaryComponent",
                id: crypto.randomUUID(),
                offsetFromBaseTime: 0,
                offsetFromAnchor: 0,
                tauAnchor: { tauId: tau1Id, location: 0 },
                sortTiebreaker: 0,
                isBlocked: false,
                baseType: "trackComponent",
                shortName: "component",
                layers: [],
                effects: [],
              },
            ],
          },
        },
        effects: [],
        suppressRoomtone: false,
        id: compositionId,
        type: "composition",
        isVideo: false,
      },
    ],
    sequenceScenes: [],
    transcripts: [],
    highlighters: [
      { id: "0x:highlight:sand", name: "Sand", color: [250, 152, 5, 64] },
      { id: "0x:highlight:rose", name: "Rose", color: [255, 27, 122, 64] },
      { id: "0x:highlight:salmon", name: "Salmon", color: [255, 73, 27, 64] },
      { id: "0x:highlight:mint", name: "Mint", color: [0, 155, 0, 64] },
      { id: "0x:highlight:seaglass", name: "Seaglass", color: [0, 170, 255, 38] },
      { id: "0x:highlight:violet", name: "Violet", color: [170, 128, 255, 64] },
    ],
    rootFolder: {
      id: crypto.randomUUID(),
      name: "Root folder",
      items: [],
      type: "folder",
    },
    rootCompositionFolder: {
      id: "composition-root",
      name: "Folder",
      items: [{ id: compositionId, type: "composition" }],
      type: "folder",
    },
    rootMediaFileFolder: {
      id: "media_reference-root",
      name: "Folder",
      items: [],
      type: "folder",
    },
    rootSceneFolder: {
      id: crypto.randomUUID(),
      name: "Folder",
      items: [],
    },
    rootMediaFolder: {
      id: crypto.randomUUID(),
      name: "Folder",
      items: [],
    },
    pinScenes: [],
    restorableScenes: [],
    validity: { version: 3, isAlignmentValid: true },
    settings: {
      automaticallyLevelClips: false,
      useRoomtoneOnGapClips: false,
      defaultFolders: { projectFiles: "media_reference-root" },
      wordlessMediaEllipses: false,
    },
    model: {},
    isTutorial: false,
    isStoryboard: true,
  } as unknown as DescriptDocument;
}

/** The save gate on one step's change. Into a project someone already has, a new problem stops the
 *  step before it is sent. In the project this run is making there is nothing to protect, and a
 *  refusal would delete it with everything uploaded, so the findings are printed. */
function gateStep(step: string, original: DescriptDocument, edited: DescriptDocument, existing: boolean): void {
  const findings = saveFindings(original, edited, { oldFindingsOk: true });
  if (findings.length === 0) return;
  if (existing) throw new Error(`the save gate refused the ${step}, which was not sent:\n     ${findings.join("\n     ")}`);
  for (const f of findings) console.warn(`   WARN: ${f}`);
}

interface PipelineResult {
  state: string;
  error?: unknown;
  alignment?: unknown[][];
  speaker_labels?: [string, number][];
  chunk_boundaries?: [number, number][];
  formatted_text?: string;
}

/** How long to wait for Descript to transcribe, all files together, unless --timeout says. */
const TRANSCRIBE_TIMEOUT_MIN = 120;

/** Ask `read` every five seconds until the transcription is completed. Throws when it failed, or at
 *  `deadline` (epoch ms), saying what is already in the project. */
export async function waitForPipeline(
  read: () => Promise<PipelineResult>,
  { name, deadline, onWait = () => {}, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }:
  { name: string; deadline: number; onWait?: (state: string) => void; now?: () => number; sleep?: (ms: number) => Promise<unknown> },
): Promise<PipelineResult> {
  for (;;) {
    const result = await read();
    if (result.state === "completed") return result;
    if (result.state === "failed" || result.error) throw new Error(`${name} failed: ${JSON.stringify(result.error)}`);
    if (now() >= deadline) {
      throw new Error(`${name} is still "${result.state}" at the --timeout. The files are uploaded and Descript may yet finish; no sequence was made. Do not run create again for the same files: it would upload them twice.`);
    }
    onWait(result.state);
    await sleep(5000);
  }
}

/** What a finished transcription says of one recording: its words, and its text (empty when nobody speaks). */
export function heardIn(result: PipelineResult): RecordingWords {
  const chunkBoundaries = result.chunk_boundaries || [];
  // Columnar format: first row is header, rest are data
  const [header, ...rows] = result.alignment ?? [];
  if (!header) return { alignment: [], text: "", chunkBoundaries };
  const [word, start, end] = ["word", "startTime", "endTime"].map((c) => header.indexOf(c));
  if (word < 0 || start < 0 || end < 0) throw new Error("its words have no word/startTime/endTime columns");
  return {
    alignment: rows.map((row) => ({ word: row[word] as string, startTime: asTrack(row[start] as number), endTime: asTrack(row[end] as number) })),
    text: result.formatted_text ?? "",
    chunkBoundaries,
  };
}

/** What the project this run makes holds by now. */
export type Holds = "nothing" | "files" | "sequence";

/** What to do with that project when a step fails. The uploads are the hours of a run, and once the
 *  project lists them they can be worked on without it, so only one that lists none is deleted. */
export const AFTER_FAILURE: Record<Holds, { remove: boolean; say: (url: string, id: string) => string[] }> = {
  nothing: { remove: true, say: () => [] },
  files: {
    remove: false,
    say: (url, id) => [
      `The project is kept, with the files uploaded: ${url}`,
      "Their transcripts arrive in it as Descript finishes them. To go on, open it in Descript and make a sequence of the files there.",
      `Not wanted: descript delete ${id}`,
    ],
  },
  sequence: { remove: false, say: (url) => [`The project is made, its sequence and composition in it: ${url}`] },
};

// ─── Where the recordings come from ──────────────────────────────────────────

/** The project the recordings go into. */
interface Destination {
  projectId: string;
  /** Someone's already (--into), or made by this run. */
  existing: boolean;
  holds: Holds;
  /** The token, renewed when it is about to run out. */
  jwt: () => string;
}

/** The document at a revision, which the next commit is made on. */
interface Head {
  doc: DescriptDocument;
  ref: string;
  index: number;
}

/** What brings a run's recordings into the project. There are two: `uploads` and `copies`. */
interface RecordingSource {
  count: number;
  /** Step 4: their sound. The document lists nothing yet. */
  sendSound(to: Destination): Promise<void>;
  /** Steps 6 to 8: the recordings, with their words. */
  arrive(to: Destination, head: Head): Promise<ArrivedRecording[]>;
}

/** Files on disk, uploaded and transcribed. */
function uploads(paths: string[], speakerNames: string[], timeoutMin: number): RecordingSource {
  // 1. Probe videos (if any)
  const videos = paths.map((p) => {
    const info = probeVideo(p);
    console.log(
      `   ${info.filename}: ${info.width}x${info.height} ${info.duration.toFixed(1)}s ${(info.fileSize / 1e6).toFixed(0)}MB`,
    );
    return info;
  });
  if (videos.length > 0) {
    console.log(`1. Probed ${videos.length} file(s)`);
  }

  /** One file and everything made for it. What is known of a file is kept on it, never in lists side by
   *  side: a file that got no words left one such list shorter, and every file after it took the next
   *  one's text. */
  const files: { video: VideoInfo; upload: AssetUploadResult; mediaRefId: string; receiptId: string }[] = [];

  return {
    count: videos.length,

    async sendSound(to) {
      console.log("\n4. Uploading video assets...");
      for (const video of videos) {
        const upload = await uploadAsset(to.jwt(), to.projectId, video);
        files.push({ video, upload, mediaRefId: crypto.randomUUID(), receiptId: crypto.randomUUID() });
        // The file just uploaded IS this asset: link it where a download would go, so the
        // tiler, the build and the lints read it in place and never pull it back down.
        if (/^(wav|flac|m4a|mp3|aiff?)$/i.test(video.ext)) seedAudioSlot(upload.assetGuid, video.path);
      }
    },

    async arrive(to, head) {
      const { projectId } = to;
      console.log("\n6. Adding media refs...");

      // Phase 1: Add media refs + voices (matching UPSERT_MEDIA_REFERENCES + ADD_SPEAKER)
      const listed = structuredClone(head.doc);
      for (const [i, { video, upload, mediaRefId }] of files.entries()) {
        const voice = { id: crypto.randomUUID(), name: speakerNames[i] || stemOf(video.filename) };
        const ref = buildAudioMediaRef({
          id: mediaRefId,
          assetKey: crypto.randomUUID(),
          displayName: video.filename,
          duration: video.duration,
          channelCount: video.audioChannels,
          defaultVoiceId: voice.id,
          // Loudness for cross-talk dominance, computed from the local file.
          // Descript posts its own energies minutes later, but the sequence is
          // derived in step 9 of THIS run — without these, the dedup falls back
          // to comparing word durations instead of loudness, and the combined
          // alignment gets built by a rule the project never uses again.
          energies: energiesForFile(video.path),
          alignmentAssetHex: crypto.randomUUID().replace(/-/g, ""),
          assetLocalId: upload.assetGuid,
          assetGuid: upload.assetGuid,
        });
        listRecording(listed, { voice, ref });
        console.log(`   Added: ${video.filename} → speaker "${voice.name}" (ref ${mediaRefId.substring(0, 8)})`);
      }

      gateStep("media refs", head.doc, listed, to.existing);
      to.holds = "files"; // before it is sent: a reply that is lost does not say the commit was
      const { newHeadRef, newServerIndex } = await editProjectInPlace(to.jwt(), { projectId, originalDoc: head.doc, editedDoc: listed, headRef: head.ref, serverIndex: head.index });
      console.log("   Media refs committed");

      // Phase 2: Trigger transcription via REST API + add transcript receipts
      console.log("\n7. Triggering transcription...");
      const receipted = structuredClone(listed);
      for (const { video, upload, mediaRefId, receiptId } of files) {
        const baseName = stemOf(video.filename);

        // REST API call 1: Pre-authorize transcript receipt
        const jwt = to.jwt();
        await api<unknown>("POST", "/users/me/transcript_receipt/pre_authorization", {
          id: receiptId,
          audio_filename: video.filename,
          audio_duration: video.duration,
          transcription_service: "automatic",
          drive_id: await getDriveId(jwt),
        }, jwt);
        console.log(`   ${baseName}: pre-authorized receipt ${receiptId.substring(0, 8)}`);

        // REST API call 2: Create transcript receipt
        await api<unknown>("POST", "/users/me/transcript_receipt", {
          id: receiptId,
          audio_filename: video.filename,
          audio_duration: video.duration,
          transcription_service: "automatic",
          drive_id: await getDriveId(jwt),
          project_id: projectId,
          language: "en",
        }, jwt);
        console.log(`   ${baseName}: created receipt`);

        // REST API call 3: Trigger speech pipeline (no audio_url — server resolves from asset/artifact)
        await api<unknown>("POST", `/projects/${projectId}/speech_pipelines`, {
          receipt_id: receiptId,
          audio_duration: Math.round(video.duration),
          audio_asset_id: upload.assetGuid,
          audio_artifact_id: upload.artifactGuid,
          resampling_rate: 16000,
        }, jwt);
        console.log(`   ${baseName}: speech pipeline started`);

        // Add voiceover to mediaRef in the document
        const ref = receipted.mediaLibrary.mediaRefs.find((r) => r.id === mediaRefId);
        if (ref) {
          ref.voiceover = {
            transcriptReceiptId: receiptId,
            metadata: {
              voRefMetadataVersion: 1,
              assetJson: { url: `new-asset:///alignment-${crypto.randomUUID().replace(/-/g, "")}.json` },
            },
          };
        }

        // Add transcript
        const transcript = buildMediaTranscript({ name: baseName, mediaRefId, duration: video.duration, mintId: () => crypto.randomUUID(), style: "create-project" });
        listTranscript(receipted, transcript);
        console.log(`   ${baseName}: transcript ${transcript.id.substring(0, 8)} added`);
      }

      // Post the transcript receipt commit
      gateStep("transcript receipts", listed, receipted, to.existing);
      await editProjectInPlace(to.jwt(), { projectId, originalDoc: listed, editedDoc: receipted, headRef: newHeadRef, serverIndex: newServerIndex });
      console.log("   Transcript receipts committed");

      // 8. Wait for transcription and capture alignment data
      console.log("\n8. Waiting for transcription...");
      const deadline = Date.now() + timeoutMin * 60_000;
      const arrived: ArrivedRecording[] = [];
      for (const { video, mediaRefId, receiptId } of files) {
        const short = receiptId.substring(0, 8);
        const result = await waitForPipeline(
          () => api<PipelineResult>("GET", `/speech_pipelines/${receiptId}`, null, to.jwt()),
          { name: `Pipeline ${short}`, deadline, onWait: (state) => process.stdout.write(`\r   Pipeline ${short}: ${state}...`) },
        );
        console.log(`   Pipeline ${short}: completed (alignment: ${result.alignment?.length || 0} rows)`);
        let words: RecordingWords;
        try {
          words = heardIn(result);
        } catch (e) {
          throw new Error(`the transcription of ${video.filename} cannot be read: ${(e as Error).message}`);
        }
        arrived.push({ mediaRefId, fileName: video.filename, duration: video.duration, words });
      }
      return arrived;
    },
  };
}

/** Recordings of another project, which is only read: their sound copied by Descript, their words taken
 *  from its document. */
async function copies(from: string, names: string[], speakerNames: string[]): Promise<RecordingSource> {
  const { jwt, projectId: sourceId } = await resolveProjectId(from); // prints step 1
  console.log("   Reading the source project...");
  const { doc: source, project } = await fetchDocument(jwt, sourceId, { readOnly: true });
  const picked = pickRecordings(source, names);

  return {
    count: picked.length,

    async sendSound(to) {
      if (to.projectId === sourceId) throw new Refused("--from is the project itself. For another sequence of its recordings: descript add-sequence");
      console.log(`\n4. Copying ${picked.length} recording(s) from "${project.name}" (${sourceId})...`);
      for (const { name, ref } of picked) {
        console.log(`   ${name}: asset ${ref.assetGuid}`);
        const { failed } = await copyMediaAssets(to.jwt(), to.projectId, sourceId, [ref]);
        if (failed > 0) throw new Error(`the sound of "${name}" could not be copied`);
      }
    },

    async arrive() {
      console.log(`\n6. Taking their words from "${project.name}" (no transcription)...`);
      return picked.map((recording, i) => {
        const arrived = copiedRecording(source, recording, { speaker: speakerNames[i], mintId: () => crypto.randomUUID() });
        const { ref, voice } = arrived.unlisted;
        console.log(`   ${recording.name} → speaker "${voice.name}" (ref ${ref.id.substring(0, 8)}, ${arrived.duration.toFixed(1)}s, ${arrived.words.alignment.length} words)`);
        const speakers = speakersOf(source, recording.ref);
        if (speakers.length > 1) console.log(`      its words there are given to ${speakers.join(", ")}; here they are all "${voice.name}"`);
        if (!ref.audio?.energies) console.log("      no loudness is stored for it there: where two people talk at once, the longer word is kept, not the louder");
        return arrived;
      });
    },
  };
}

// ─── Main ────────────────────────────────────────────────────────────────────

export async function main(): Promise<void> {
  const { positional, options } = commandFlags("create", { values: ["into", "from", "speakers", "timeout"] });
  const timeoutMin = orFlagExit(() => numFlag(options, "timeout", { above: 0 })) ?? TRANSCRIBE_TIMEOUT_MIN;
  const [projectName, ...typed] = positional;
  const intoProjectId = options.into;
  const speakerNames = options.speakers?.split(",").map((s) => s.trim()) ?? [];

  if (!projectName || (options.from !== undefined && typed.length === 0)) {
    console.error(
      "Usage: tsx cli/create-project.ts <name> [--speakers name1,name2] [--into <projectId>] [--timeout <minutes>] <file1> [file2 ...]\n" +
        "       tsx cli/create-project.ts <name> --from <source project> [--speakers name1,name2] [--into <projectId>] <recording name> [...]\n" +
        "  --from: take recordings of another project, by name, with the words they have there:\n" +
        "          no upload, no transcription; the source project is only read\n" +
        "  --into: add the files to an EXISTING project as their own sequence + composition\n" +
        "          (<name> then names that composition; existing tracks/comps are untouched).\n" +
        "          Backs the project up first; a step the save gate refuses is not sent (exit 1)\n" +
        `  --timeout: how long to wait for the transcription, in minutes (default ${TRANSCRIBE_TIMEOUT_MIN})`,
    );
    process.exit(EXIT.error);
  }

  let source: RecordingSource;
  if (options.from !== undefined) {
    source = await copies(options.from, typed, speakerNames);
  } else {
    const paths = typed.map(inputPath);
    for (const p of paths) {
      if (!fs.existsSync(p)) {
        console.error(`File not found: ${p}`);
        process.exit(EXIT.error);
      }
    }
    source = uploads(paths, speakerNames, timeoutMin);
  }

  // 2. Auth
  console.log("\n2. Authenticating...");
  let token = getDescriptJWT();
  console.log(`   JWT acquired (expires in ${jwtTimeRemaining(token)}s)`);

  // 3. Create project (or target an existing one with --into)
  const projectId = intoProjectId ?? crypto.randomUUID();
  if (intoProjectId) {
    console.log(`\n3. Adding into existing project ${projectId} (no project created)`);
  } else {
    console.log("\n3. Creating project...");
    const project = await api<ProjectInfo>(
      "POST",
      "/projects",
      {
        id: projectId,
        name: projectName,
        drive_id: await getDriveId(token),
        is_live_collab_enabled: true,
        is_storyboard_enabled: true,
      },
      token,
    );
    assertProjectInfo(project, "POST /projects");
    console.log(`   Created: ${projectId} — "${project.name}"`);
  }

  const to: Destination = { projectId, existing: !!intoProjectId, holds: "nothing", jwt: () => (token = ensureFreshJwt(token)) };
  const url = `https://web.descript.com/${projectId}`;
  try {
    // 4. The recordings' sound (if any)
    if (source.count > 0) await source.sendSound(to);

    // 5. Build and post blank document (--into: start from the live document instead)
    let head: Head;
    if (intoProjectId) {
      console.log("\n5. Fetching live document...");
      const live = await fetchDocument(to.jwt(), projectId);
      if (!live.headRef) throw new Error("No headRef from live document");
      console.log(`   Pre-save backup: ${await writePreSaveBackup(live.doc, live.project)}`);
      head = { doc: live.doc, ref: live.headRef, index: live.serverIndex };
      console.log(`   ${live.doc.mediaLibrary.mediaRefs.length} media refs, ${live.doc.compositions.length} compositions`);
    } else {
      console.log("\n5. Building blank document...");
      const doc = buildBlankDocument(projectName, projectId);
      const commits = generateCommits(doc);
      console.log(`   Generated ${commits.length} commits`);

      const replay = replayCommits(commits);
      if (replay.errors.length > 0) {
        throw new Error(`Replay errors: ${replay.errors.join("; ")}`);
      }
      const deepResult = validateDocumentDeep(replay.doc);
      if (deepResult.errors.length > 0) {
        throw new Error(`Validation errors: ${deepResult.errors.join("; ")}`);
      }
      if (deepResult.warnings.length > 0) {
        deepResult.warnings.forEach((w) => console.log(`   WARN: ${w}`));
      }

      cleanCommitMetadata(commits);
      await postCommitsInBatches(to.jwt(), projectId, commits);
      const lastCommit = commits[commits.length - 1];
      if (!lastCommit.ref) throw new Error("No headRef from posted commits");
      head = { doc, ref: lastCommit.ref, index: commits.length };
    }

    if (source.count > 0) {
      const arrived = await source.arrive(to, head);

      // 9. Their words, the sequence and its composition
      console.log("\n9. Creating sequence...");
      const { doc: original, headRef, serverIndex } = await fetchDocument(to.jwt(), projectId);
      if (!headRef) throw new Error("No headRef from fetched document");
      const { doc: edited, name, added } = addArrivedRecordings(original, arrived, {
        sequenceName: intoProjectId ? projectName : undefined,
        replaces: intoProjectId ? undefined : original.compositions[0]?.id, // the blank one
        mintId: () => crypto.randomUUID(),
        onPlaced: (r) => {
          if (r.unpaired) console.warn(`[create-project] ${r.name}: text/alignment mismatch, raw words stand in: ${r.unpaired.message}`);
          console.log(`   ${r.name}: ${r.wordCount ? `${r.wordCount} alignment words` : "no words heard in it"}`);
        },
      });
      for (const t of added.sequence.tracks) console.log(`   Scene: "${t.scene.name}" (${t.scene.id.substring(0, 8)})`);
      console.log(`   Combined ref: "${name}" (${added.sequence.mediaRef.id.substring(0, 8)})`);
      console.log(`   Composition: "${added.composition.compositionName}" (${added.composition.duration.toFixed(0)}s)`);

      // Post the sequence edit
      gateStep("sequence and composition", original, edited, to.existing);
      await editProjectInPlace(to.jwt(), { projectId, originalDoc: original, editedDoc: edited, headRef, serverIndex });
      console.log("   Sequence committed");
    }
    to.holds = "sequence";

    // 10. Mark as viewed: it only puts the project among the recent ones, so a failure is a note
    try {
      await api<void>("POST", `/users/me/projects/${projectId}/view`, {}, to.jwt());
    } catch (e) {
      console.warn(`   (not marked as viewed: ${(e as Error).message})`);
    }

    console.log(intoProjectId ? "\n--- Media added (own sequence + composition) ---" : "\n--- Project created ---");
    console.log(`${intoProjectId ? "Composition" : "Name"}: ${projectName}`);
    console.log(`ID: ${projectId}`);
    console.log(`URL: ${url}`);
  } catch (err) {
    console.error(`\n   Error: ${(err as Error).message}`);
    if (intoProjectId) {
      console.log("   --into: steps already committed stay in the project; the backup above is the project before any of them");
      throw err;
    }
    const { remove, say } = AFTER_FAILURE[to.holds];
    for (const line of say(url, projectId)) console.log(`   ${line}`);
    if (!remove) throw err;
    console.log("   Cleaning up project...");
    try {
      await api<void>("DELETE", `/projects/${projectId}`, null, to.jwt());
      console.log("   Project deleted.");
    } catch (e) {
      console.error(`   Failed to delete: ${(e as Error).message}`);
      console.log(`   Manual cleanup: just descript delete ${projectId}`);
    }
    throw err;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runMain(main);
}
