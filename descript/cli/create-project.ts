#!/usr/bin/env tsx
/**
 * Create a new Descript project from scratch with video files.
 *
 * Strategy:
 *   1. Probe videos with ffprobe for metadata
 *   2. Create the project
 *   3. Upload assets directly to it
 *   4. Build a document with the real assetGuids
 *   5. Generate and post CRDT commits
 *
 * Usage:
 *   tsx cli/create-project.ts <name> <video1.mp4> [video2.mp4 ...]
 */

import { asTrack, type TrackT } from "../lib/clock-types.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { makeTrack, resolveProject, storeWords } from "../lib/doc-helpers.js";
import { sourceTranscriptText } from "../lib/resolve-formatted-words.js";
import { BLANK } from "../lib/text-of-clip.js";
import { addSequence } from "../lib/add-sequence.js";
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
} from "../lib/descript-api.js";
import type { AssetUploadResult } from "../lib/descript-api.js";
import { fetchDocument } from "../lib/transport/fetch.js";
import type {
  ProjectInfo,
  VoiceoverMetadata,
  DescriptDocument,
} from "../lib/types.js";
import { saveFindings, writePreSaveBackup } from "../lib/store/project-store.js";
import { commandFlags, numFlag, orFlagExit } from "./flags.js";
import { inputPath } from "./typed-path.js";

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

/** One file of a run and everything made for it. What is known of a file is kept on it, never in lists
 *  side by side: a file that got no words left one such list shorter, and every file after it took the
 *  next one's text. */
interface Recording {
  video: VideoInfo;
  upload: AssetUploadResult;
  mediaRefId: string;
  receiptId: string;
}

/** What a finished transcription says of one recording: its words, and its text (empty when nobody speaks). */
export function heardIn(result: PipelineResult, voiceId: string | undefined): { alignment: { word: string; startTime: TrackT; endTime: TrackT; speaker?: { speakerId: string; confidence: number } }[]; text: string } {
  // Columnar format: first row is header, rest are data
  const [header, ...rows] = result.alignment ?? [];
  if (!header) return { alignment: [], text: "" };
  const [word, start, end] = ["word", "startTime", "endTime"].map((c) => header.indexOf(c));
  if (word < 0 || start < 0 || end < 0) throw new Error("its words have no word/startTime/endTime columns");
  const speaker = voiceId ? { speakerId: voiceId, confidence: 1 } : undefined;
  return {
    alignment: rows.map((row) => ({ word: row[word] as string, startTime: asTrack(row[start] as number), endTime: asTrack(row[end] as number), ...(speaker ? { speaker } : {}) })),
    text: result.formatted_text ?? "",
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

// ─── Main ────────────────────────────────────────────────────────────────────

export async function main(): Promise<void> {
  const { positional, options } = commandFlags({ values: ["into", "speakers", "timeout"] });
  const timeoutMin = orFlagExit(() => numFlag(options, "timeout", { above: 0 })) ?? TRANSCRIBE_TIMEOUT_MIN;
  const [projectName, ...typedPaths] = positional;
  const videoPaths = typedPaths.map(inputPath);
  const intoProjectId = options.into;
  const speakerNames = options.speakers?.split(",").map((s) => s.trim()) ?? [];

  if (!projectName) {
    console.error(
      "Usage: tsx cli/create-project.ts <name> [--speakers name1,name2] [--into <projectId>] [--timeout <minutes>] <file1> [file2 ...]\n" +
        "  --into: add the files to an EXISTING project as their own sequence + composition\n" +
        "          (<name> then names that composition; existing tracks/comps are untouched).\n" +
        "          Backs the project up first; a step the save gate refuses is not sent (exit 1)\n" +
        `  --timeout: how long to wait for the transcription, in minutes (default ${TRANSCRIBE_TIMEOUT_MIN})`,
    );
    process.exit(1);
  }

  for (const p of videoPaths) {
    if (!fs.existsSync(p)) {
      console.error(`File not found: ${p}`);
      process.exit(1);
    }
  }

  // 1. Probe videos (if any)
  const videos = videoPaths.map((p) => {
    const info = probeVideo(p);
    console.log(
      `   ${info.filename}: ${info.width}x${info.height} ${info.duration.toFixed(1)}s ${(info.fileSize / 1e6).toFixed(0)}MB`,
    );
    return info;
  });
  if (videos.length > 0) {
    console.log(`1. Probed ${videos.length} file(s)`);
  }

  // 2. Auth
  console.log("\n2. Authenticating...");
  let jwt = getDescriptJWT();
  console.log(`   JWT acquired (expires in ${jwtTimeRemaining(jwt)}s)`);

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
      drive_id: await getDriveId(jwt),
      is_live_collab_enabled: true,
      is_storyboard_enabled: true,
    },
    jwt,
  );
  assertProjectInfo(project, "POST /projects");
  console.log(`   Created: ${projectId} — "${project.name}"`);
  }

  let holds: Holds = "nothing";
  const url = `https://web.descript.com/${projectId}`;
  try {
    // 4. Upload assets (if any)
    const recordings: Recording[] = [];
    if (videos.length > 0) {
      console.log("\n4. Uploading video assets...");
      for (const video of videos) {
        jwt = ensureFreshJwt(jwt);
        const result = await uploadAsset(jwt, projectId, video);
        recordings.push({ video, upload: result, mediaRefId: crypto.randomUUID(), receiptId: crypto.randomUUID() });
        // The file just uploaded IS this asset: link it where a download would go, so the
        // tiler, the build and the lints read it in place and never pull it back down.
        if (/^(wav|flac|m4a|mp3|aiff?)$/i.test(video.ext)) seedAudioSlot(result.assetGuid, video.path);
      }
    }

    // 5. Build and post blank document (--into: start from the live document instead)
    let doc: DescriptDocument;
    let intoHead: { ref: string; index: number } | undefined;
    if (intoProjectId) {
      console.log("\n5. Fetching live document...");
      const live = await fetchDocument(jwt, projectId);
      if (!live.headRef) throw new Error("No headRef from live document");
      doc = live.doc as unknown as DescriptDocument;
      console.log(`   Pre-save backup: ${await writePreSaveBackup(doc, live.project)}`);
      intoHead = { ref: live.headRef, index: live.serverIndex };
      console.log(`   ${doc.mediaLibrary.mediaRefs.length} media refs, ${doc.compositions.length} compositions`);
    } else {
    console.log("\n5. Building blank document...");
    doc = buildBlankDocument(projectName, projectId);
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

    jwt = ensureFreshJwt(jwt);
    cleanCommitMetadata(commits);
    await postCommitsInBatches(jwt, projectId, commits);
    const lastCommit = commits[commits.length - 1];
    if (!lastCommit.ref) throw new Error("No headRef from posted commits");
    intoHead = { ref: lastCommit.ref, index: commits.length };
    }

    // 6. Add media refs via incremental edit (if files were uploaded)
    if (recordings.length > 0) {
      console.log("\n6. Adding media refs...");

      let headRef: string = intoHead.ref;
      let serverIndex = intoHead.index;

      // Phase 1: Add media refs + voices (matching UPSERT_MEDIA_REFERENCES + ADD_SPEAKER)
      const originalDoc = JSON.parse(JSON.stringify(doc));
      const editedDoc = JSON.parse(JSON.stringify(doc));

      const voiceColors = ["lime", "grape", "sky", "amber", "rose", "teal"];
      for (const [i, { video, upload, mediaRefId }] of recordings.entries()) {
        // Create voice for this track
        const voiceId = crypto.randomUUID();
        const baseName = video.filename.replace(/\.[^.]+$/, "");
        const voiceName = speakerNames[i] || baseName;
        editedDoc.voices.push({
          type: "voice",
          id: voiceId,
          name: voiceName,
          color: voiceColors[(i + (intoProjectId ? (doc.voices?.length ?? 0) : 0)) % voiceColors.length],
        });

        editedDoc.mediaLibrary.mediaRefs.push(
          buildAudioMediaRef({
            id: mediaRefId,
            assetKey: crypto.randomUUID(),
            displayName: video.filename,
            duration: video.duration,
            channelCount: video.audioChannels,
            defaultVoiceId: voiceId,
            // Loudness for cross-talk dominance, computed from the local file.
            // Descript posts its own energies minutes later, but the sequence is
            // derived in step 9 of THIS run — without these, the dedup falls back
            // to comparing word durations instead of loudness, and the combined
            // alignment gets built by a rule the project never uses again.
            energies: energiesForFile(video.path),
            alignmentAssetHex: crypto.randomUUID().replace(/-/g, ""),
            assetLocalId: upload.assetGuid,
            assetGuid: upload.assetGuid,
          }),
        );

        editedDoc.rootMediaFileFolder.items.push({
          id: mediaRefId,
          type: "media_reference",
        });

        console.log(`   Added: ${video.filename} → speaker "${voiceName}" (ref ${mediaRefId.substring(0, 8)})`);
      }

      jwt = ensureFreshJwt(jwt);
      gateStep("media refs", originalDoc, editedDoc, !!intoProjectId);
      holds = "files"; // before it is sent: a reply that is lost does not say the commit was
      const editResult = await editProjectInPlace(jwt, {
        projectId,
        originalDoc,
        editedDoc,
        headRef,
        serverIndex,
      });
      headRef = editResult.newHeadRef;
      serverIndex = editResult.newServerIndex;
      console.log("   Media refs committed");

      // Phase 2: Trigger transcription via REST API + add transcript receipts
      console.log("\n7. Triggering transcription...");
      const phase2Original = JSON.parse(JSON.stringify(editedDoc));
      const phase2Edited = JSON.parse(JSON.stringify(editedDoc));

      for (const { video, upload, mediaRefId, receiptId } of recordings) {
        const baseName = video.filename.replace(/\.[^.]+$/, "");

        // REST API call 1: Pre-authorize transcript receipt
        jwt = ensureFreshJwt(jwt);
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
        const ref = phase2Edited.mediaLibrary.mediaRefs.find((r: { id: string }) => r.id === mediaRefId);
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
        const transcript = buildMediaTranscript({
          name: baseName,
          mediaRefId,
          duration: video.duration,
          mintId: () => crypto.randomUUID(),
          style: "create-project",
        });
        const transcriptId = transcript.id;
        phase2Edited.transcripts.push(transcript);
        phase2Edited.rootMediaFolder.items.push(transcriptId);

        console.log(`   ${baseName}: transcript ${transcriptId.substring(0, 8)} added`);
      }

      // Post the transcript receipt commit
      jwt = ensureFreshJwt(jwt);
      gateStep("transcript receipts", phase2Original, phase2Edited, !!intoProjectId);
      await editProjectInPlace(jwt, {
        projectId,
        originalDoc: phase2Original,
        editedDoc: phase2Edited,
        headRef,
        serverIndex,
      });
      console.log("   Transcript receipts committed");
    }

    // 8. Wait for transcription and capture alignment data
    if (recordings.length > 0) {
      console.log("\n8. Waiting for transcription...");

      const deadline = Date.now() + timeoutMin * 60_000;
      const transcribed: { recording: Recording; result: PipelineResult }[] = [];
      for (const recording of recordings) {
        const { receiptId } = recording;
        const short = receiptId.substring(0, 8);
        const result = await waitForPipeline(
          async () => {
            jwt = ensureFreshJwt(jwt);
            return api<PipelineResult>("GET", `/speech_pipelines/${receiptId}`, null, jwt);
          },
          { name: `Pipeline ${short}`, deadline, onWait: (state) => process.stdout.write(`\r   Pipeline ${short}: ${state}...`) },
        );
        console.log(`   Pipeline ${short}: completed (alignment: ${result.alignment?.length || 0} rows)`);
        transcribed.push({ recording, result });
      }

      // 9. Create sequence with alignment data
      console.log("\n9. Creating sequence...");
      jwt = ensureFreshJwt(jwt);
      const fetched = await fetchDocument(jwt, projectId);
      const serverDoc = fetched.doc as unknown as Record<string, unknown>;
      const fetchedHeadRef = fetched.headRef;
      const fetchedServerIndex = fetched.serverIndex;
      if (!fetchedHeadRef) throw new Error("No headRef from fetched document");

      const seqOriginal = JSON.parse(JSON.stringify(serverDoc));
      const seqEdited = JSON.parse(JSON.stringify(serverDoc));
      const seqMediaRefs = (seqEdited.mediaLibrary as { mediaRefs: Array<Record<string, unknown>> }).mediaRefs;
      const seqVoices = seqEdited.voices as Array<{ id: string; name: string }>;

      // Each recording's words go into its ref, and its text, paired with them, into its transcript
      // (created empty in step 7: Descript's validity check refuses an empty text over real words).
      const tracks = transcribed.map(({ recording: { video, mediaRefId }, result }) => {
        const sourceRef = seqMediaRefs.find((r) => r.id === mediaRefId) as { audio?: { defaultVoiceId?: string }; voiceover?: { metadata?: VoiceoverMetadata } } | undefined;
        if (!sourceRef) throw new Error(`Source ref ${mediaRefId} not found in fetched document`);
        const voiceId = sourceRef.audio?.defaultVoiceId;
        // the voice this run gave the file (with --into the project already has others)
        const name = seqVoices.find((v) => v.id === voiceId)?.name ?? video.filename.replace(/\.[^.]+$/, "");

        let heard: ReturnType<typeof heardIn>;
        try {
          heard = heardIn(result, voiceId);
        } catch (e) {
          throw new Error(`the transcription of ${video.filename} cannot be read: ${(e as Error).message}`);
        }
        const metadata = sourceRef.voiceover?.metadata;
        if (heard.alignment.length > 0 && metadata) {
          storeWords(metadata, { alignment: heard.alignment });
          metadata.recognitionChunkBoundaries = result.chunk_boundaries || [];
        }
        const { text: paired, drifted, err } = sourceTranscriptText(heard.text, heard.alignment);
        const text = paired || BLANK;
        if (drifted) console.warn(`[create-project] ${name}: text/alignment mismatch, raw words stand in: ${(err as Error)?.message}`);
        console.log(`   ${name}: ${heard.alignment.length ? `${heard.alignment.length} alignment words` : "no words heard in it"}`);

        const sourceTranscript = (seqEdited.transcripts as Array<{ transcriptVoiceoverRefId?: string; timeline: { superTau: { taus: Array<{ text: { string: string } }> } } }>)
          .find((t) => t.transcriptVoiceoverRefId === mediaRefId);
        const clip = sourceTranscript?.timeline?.superTau?.taus?.[0];
        if (clip) clip.text.string = text;
        return { mediaRefId, name, text };
      });
      const combinedName = intoProjectId ? projectName : tracks.map((t) => t.name).join(" and ");

      // The sequence (one whole-file track per recording, the combined ref + transcript rolled
      // up from them by rebuildSequenceFromTracks) and its full-sequence composition: the same
      // code `descript add-sequence` runs (lib/add-sequence.ts).
      const added = addSequence(resolveProject(seqEdited as unknown as DescriptDocument), {
        name: combinedName,
        tracks,
        duration: Math.max(...videos.map((v) => v.duration)),
        mintId: () => crypto.randomUUID(),
      });
      for (const t of added.sequence.tracks) console.log(`   Scene: "${t.scene.name}" (${t.scene.id.substring(0, 8)})`);
      console.log(`   Combined ref: "${combinedName}" (${added.sequence.mediaRef.id.substring(0, 8)})`);
      console.log(`   Composition: "${added.composition.compositionName}" (${added.composition.duration.toFixed(0)}s)`);
      const seqDoc = added.project.doc;

      // Remove the original blank composition and its folder entry (never with --into)
      const oldCompId = intoProjectId ? undefined : (seqEdited as unknown as DescriptDocument).compositions[0]?.id;
      seqDoc.compositions = seqDoc.compositions.filter((c) => c.id !== oldCompId);
      if (seqDoc.rootCompositionFolder) {
        seqDoc.rootCompositionFolder.items = seqDoc.rootCompositionFolder.items.filter(
          (item) => (typeof item === "object" && "id" in item ? item.id : item) !== oldCompId,
        );
      }

      // Post the sequence edit
      jwt = ensureFreshJwt(jwt);
      gateStep("sequence and composition", seqOriginal as DescriptDocument, seqDoc, !!intoProjectId);
      await editProjectInPlace(jwt, {
        projectId,
        originalDoc: seqOriginal as DescriptDocument,
        editedDoc: seqDoc,
        headRef: fetchedHeadRef,
        serverIndex: fetchedServerIndex,
      });
      console.log("   Sequence committed");
    }
    holds = "sequence";

    // 10. Mark as viewed: it only puts the project among the recent ones, so a failure is a note
    try {
      jwt = ensureFreshJwt(jwt);
      await api<void>("POST", `/users/me/projects/${projectId}/view`, {}, jwt);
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
    const { remove, say } = AFTER_FAILURE[holds];
    for (const line of say(url, projectId)) console.log(`   ${line}`);
    if (!remove) throw err;
    console.log("   Cleaning up project...");
    try {
      await api<void>("DELETE", `/projects/${projectId}`, null, jwt);
      console.log("   Project deleted.");
    } catch (e) {
      console.error(`   Failed to delete: ${(e as Error).message}`);
      console.log(`   Manual cleanup: just descript delete ${projectId}`);
    }
    throw err;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err: Error) => {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  });
}
