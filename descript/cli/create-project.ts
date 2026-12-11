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

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { makeTau, makeTrack, resolveProject } from "../lib/doc-helpers.js";
import { computeCreateCompositionEdits } from "../lib/create-composition-edits.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { pairTextWithAlignment, renderFormattedWords } from "../lib/text/formatted-word.js";
import { rebuildSequenceFromTracks } from "../lib/store/sequence-alignment.js";
import { energiesForFile } from "../lib/audio/audio-energy.js";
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
  DescriptDocument,
} from "../lib/types.js";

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

function probeVideo(filePath: string): VideoInfo {
  const filename = path.basename(filePath);
  const ext = path.extname(filePath).replace(".", "");
  const fileSize = fs.statSync(filePath).size;

  const raw = execSync(
    `ffprobe -v quiet -print_format json -show_streams -show_format "${filePath}"`,
    { encoding: "utf-8" },
  );
  const probe = JSON.parse(raw);
  const videoStream = probe.streams?.find(
    (s: Record<string, unknown>) => s.codec_type === "video",
  );
  const audioStream = probe.streams?.find(
    (s: Record<string, unknown>) => s.codec_type === "audio",
  );
  const duration = parseFloat(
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

function makeTimeline(mediaRefId: string, duration: number) {
  return {
    id: crypto.randomUUID(),
    superTau: {
      id: crypto.randomUUID(),
      type: "superTau",
      effects: [],
      gain: 1,
      pan: 0,
      taus: [makeTau({ text: "", mediaRefId, duration })],
    },
    noAudioTrack: makeTrack("noAudioTrack"),
    LEGACY_voiceoverMetadataTrack: makeTrack("voiceoverMetadataTrack"),
    pins: makeTrack("pinsTrack"),
    cues: makeTrack("cueTrack"),
    cards: makeTrack("cardTrack"),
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

// ─── Main ────────────────────────────────────────────────────────────────────

export async function main(): Promise<void> {
  const args = process.argv.slice(2);

  if (args.length < 1) {
    console.error(
      "Usage: tsx cli/create-project.ts <name> [--speakers name1,name2] [--into <projectId>] <file1> [file2 ...]\n" +
        "  --into: add the files to an EXISTING project as their own sequence + composition\n" +
        "          (<name> then names that composition; existing tracks/comps are untouched)",
    );
    process.exit(1);
  }

  const projectName = args[0];
  let speakerNames: string[] = [];
  let intoProjectId: string | undefined;
  const videoPaths: string[] = [];
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--into" && args[i + 1]) {
      intoProjectId = args[++i];
    } else if (args[i] === "--speakers" && args[i + 1]) {
      speakerNames = args[++i].split(",").map((s) => s.trim());
    } else if (!args[i].startsWith("--")) {
      videoPaths.push(args[i]);
    }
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

  try {
    // 4. Upload assets (if any)
    const uploadResults: AssetUploadResult[] = [];
    if (videos.length > 0) {
      console.log("\n4. Uploading video assets...");
      for (const video of videos) {
        jwt = ensureFreshJwt(jwt);
        const result = await uploadAsset(jwt, projectId, video);
        uploadResults.push(result);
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
    const mediaRefIds: string[] = [];
    const receiptIds: string[] = [];
    if (uploadResults.length > 0) {
      console.log("\n6. Adding media refs...");

      let headRef: string = intoHead.ref;
      let serverIndex = intoHead.index;

      // Phase 1: Add media refs + voices (matching UPSERT_MEDIA_REFERENCES + ADD_SPEAKER)
      const originalDoc = JSON.parse(JSON.stringify(doc));
      const editedDoc = JSON.parse(JSON.stringify(doc));

      const voiceColors = ["lime", "grape", "sky", "amber", "rose", "teal"];
      for (let i = 0; i < videos.length; i++) {
        const video = videos[i];
        const upload = uploadResults[i];
        const mediaRefId = crypto.randomUUID();
        mediaRefIds.push(mediaRefId);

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

      for (let i = 0; i < videos.length; i++) {
        const video = videos[i];
        const upload = uploadResults[i];
        const mediaRefId = mediaRefIds[i];
        const receiptId = crypto.randomUUID();
        receiptIds.push(receiptId);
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
    if (receiptIds.length > 0) {
      console.log("\n8. Waiting for transcription...");

      interface PipelineResult {
        state: string;
        error?: unknown;
        alignment?: unknown[][];
        speaker_labels?: [string, number][];
        chunk_boundaries?: [number, number][];
        formatted_text?: string;
      }

      const pipelineResults: PipelineResult[] = [];
      for (const receiptId of receiptIds) {
        let result: PipelineResult = { state: "unknown" };
        while (result.state !== "completed") {
          jwt = ensureFreshJwt(jwt);
          result = await api<PipelineResult>(
            "GET",
            `/speech_pipelines/${receiptId}`,
            null,
            jwt,
          );
          if (result.state === "completed") {
            console.log(`   Pipeline ${receiptId.substring(0, 8)}: completed (alignment: ${result.alignment?.length || 0} rows)`);
          } else if (result.state === "failed" || result.error) {
            throw new Error(`Pipeline ${receiptId.substring(0, 8)} failed: ${JSON.stringify(result.error)}`);
          } else {
            process.stdout.write(`\r   Pipeline ${receiptId.substring(0, 8)}: ${result.state}...`);
            await new Promise((resolve) => setTimeout(resolve, 5000));
          }
        }
        pipelineResults.push(result);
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

      // Build speaker name for combined sequence
      // Labels for THIS run's tracks only (with --into the project already has other voices)
      const speakerLabels = mediaRefIds.map((id) => {
        const ref = seqMediaRefs.find((r) => r.id === id) as { audio?: { defaultVoiceId?: string } } | undefined;
        return seqVoices.find((v) => v.id === ref?.audio?.defaultVoiceId)?.name ?? "track";
      });
      const combinedName = intoProjectId ? projectName : speakerLabels.join(" and ");

      // Parse alignment data from pipeline results and inject into source mediaRefs
      const formattedTexts: string[] = [];
      for (let i = 0; i < mediaRefIds.length; i++) {
        const sourceRef = seqMediaRefs.find((r) => r.id === mediaRefIds[i]) as Record<string, unknown>;
        const pipelineResult = pipelineResults[i];
        if (!sourceRef || !pipelineResult?.alignment?.length) continue;

        // Columnar format: first row is header, rest are data
        const rows = pipelineResult.alignment;
        const header = rows[0] as string[];
        const wordIdx = header.indexOf("word");
        const startIdx = header.indexOf("startTime");
        const endIdx = header.indexOf("endTime");

        if (wordIdx === -1 || startIdx === -1 || endIdx === -1) {
          console.log(`   WARN: Pipeline ${i} alignment has no word/startTime/endTime columns`);
          continue;
        }

        // Find voice ID for speaker assignment
        const audio = sourceRef.audio as { defaultVoiceId?: string };
        const voiceId = audio?.defaultVoiceId;

        const alignment = [];
        for (let ri = 1; ri < rows.length; ri++) {
          const row = rows[ri];
          alignment.push({
            word: row[wordIdx] as string,
            startTime: row[startIdx] as number,
            endTime: row[endIdx] as number,
            speaker: voiceId ? { speakerId: voiceId, confidence: 1 } : undefined,
          });
        }

        // Write alignment into the source mediaRef's voiceover.metadata
        const voiceover = sourceRef.voiceover as { metadata?: Record<string, unknown> };
        if (voiceover?.metadata) {
          voiceover.metadata.alignment = alignment;
          voiceover.metadata.recognitionChunkBoundaries = pipelineResult.chunk_boundaries || [];
        }

        formattedTexts.push(pipelineResult.formatted_text || "");
        console.log(`   ${speakerLabels[i]}: ${alignment.length} alignment words`);
      }

      // Create sequence scenes — one per source mediaRef
      const sceneIds: string[] = [];
      const maxDuration = Math.max(...videos.map((v) => v.duration));
      for (let i = 0; i < mediaRefIds.length; i++) {
        const sourceRef = seqMediaRefs.find((r) => r.id === mediaRefIds[i]);
        if (!sourceRef) throw new Error(`Source ref ${mediaRefIds[i]} not found in fetched document`);

        const sceneId = crypto.randomUUID();
        sceneIds.push(sceneId);

        // Build formatted text by pairing pipeline text with alignment
        const voiceover = sourceRef.voiceover as { metadata?: { alignment?: Array<{ word: string; startTime: number; endTime: number; speaker?: { speakerId: string } }> } } | undefined;
        const alignment = voiceover?.metadata?.alignment || [];
        let pairedWords: ReturnType<typeof pairTextWithAlignment> = [];
        try {
          pairedWords = pairTextWithAlignment(formattedTexts[i] || "", alignment);
        } catch (e) {
          console.warn(`[create-project] Track ${i} text/alignment mismatch: ${(e as Error).message}`);
        }
        const transcriptText = renderFormattedWords(pairedWords);

        // Fill in the per-source transcript tau text (created empty in step 7).
        // Without this, Descript's validity check fails: empty text vs real alignment.
        const sourceTranscript = (seqEdited.transcripts as Array<{ transcriptVoiceoverRefId?: string; timeline: { superTau: { taus: Array<{ text: { string: string } }> } } }>)
          .find((t) => t.transcriptVoiceoverRefId === mediaRefIds[i]);
        if (sourceTranscript?.timeline?.superTau?.taus?.[0]) {
          sourceTranscript.timeline.superTau.taus[0].text.string = transcriptText;
        }

        const audio = sourceRef.audio as { duration: number };

        const scene = {
          name: speakerLabels[i] || videos[i].filename.replace(/\.[^.]+$/, ""),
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
                  id: crypto.randomUUID(),
                  text: { string: transcriptText, attributes: [] },
                  audioSegment: {
                    mediaRefId: mediaRefIds[i],
                    offset: 0,
                    duration: audio.duration,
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
            noAudioTrack: makeTrack("noAudioTrack"),
            LEGACY_voiceoverMetadataTrack: {
              type: "voiceoverMetadataTrack",
              id: "temp:vo-meta-track",
              components: [],
            },
            pins: makeTrack("pinsTrack"),
            cues: makeTrack("cueTrack"),
            cards: makeTrack("cardTrack"),
          },
          effects: [],
          suppressRoomtone: false,
          id: sceneId,
          type: "sequence",
          includeTranscript: true,
        };

        (seqEdited.sequenceScenes as unknown[]).push(scene);
        console.log(`   Scene: "${scene.name}" (${sceneId.substring(0, 8)})`);
      }

      // Create combined mediaRef
      const combinedRefId = crypto.randomUUID();

      // The combined ref and transcript are created EMPTY here. Their alignment,
      // alignmentSource and text are all written below by
      // rebuildSequenceFromTracks — the one derivation every later edit already
      // goes through.
      //
      // This file used to roll its own: pair each track's text with its
      // alignment, merge, and hand-build the combined alignment + alignmentSource
      // inline. That made L3 a thing derived TWO ways, by two code paths nothing
      // ever compared, and they drifted (measured on a minutes-old project: 44
      // words, ~0.2%; on a real episode, 4.5%). It also meant fixes landed in only one
      // half — the inline alignmentSource here still wrote the
      // {index, offset, mediaRefId} shape that writeSequenceAlignment was fixed
      // to stop emitting because Descript's "Shorten word gaps" consumes it raw
      // and crashes on it (lint rule seq-alignment-source-schema, which every
      // project this command created therefore failed at birth).
      const combinedMediaRef = {
        id: combinedRefId,
        assetKey: combinedRefId,
        displayName: combinedName,
        isBounced: false,
        audio: {
          duration: maxDuration,
          trackSceneIds: sceneIds,
          appliedDiarizationWizardResult: false,
          diarizationRequested: false,
          localAssetKey: `sequence-${crypto.randomUUID()}.m4a`,
          roomtoneRequested: false,
        },
        voiceover: {
          recognitionFailed: false,
          wasImportedForAlignment: false,
          wasRecordedInDescript: false,
          regenerateRecognition: false,
          metadata: {
            voRefMetadataVersion: 1,
            assetJson: { url: `new-asset:///alignment-${crypto.randomUUID().replace(/-/g, "")}.json` },
            // A single throwaway entry, replaced wholesale by the rebuild below.
            // It exists only because resolveProject refuses to classify a
            // combined ref as a sequence while its alignment is empty
            // (doc-helpers.ts, `alignment.length > 0`), and the rebuild needs it
            // classified to find it.
            //
            // Deliberately NOT the per-track alignments concatenated: those
            // entries are live objects on the source refs, and
            // writeSequenceAlignment's reconcilePreservingEnds reuses prev
            // entries by reference to keep commit diffs small. Sharing them
            // entangles the combined array with the per-track ones, which
            // corrupts the tracks (measured: one speaker's alignment ended with the other's
            // first word, the track then failed to pair, and the whole speaker
            // vanished from the sequence).
            alignment: [{ word: "", startTime: 0, endTime: 0 }],
            alignmentSource: [],
          },
        },
      };
      seqMediaRefs.push(combinedMediaRef);
      console.log(`   Combined ref: "${combinedName}" (${combinedRefId.substring(0, 8)})`);

      // Create combined transcript
      const combinedTranscriptId = crypto.randomUUID();
      (seqEdited.transcripts as unknown[]).push({
        id: combinedTranscriptId,
        name: combinedName,
        type: "transcript",
        transcriptVoiceoverRefId: combinedRefId,
        gain: 1,
        pan: 0,
        isMuted: false,
        isSoloed: false,
        timeline: makeTimeline(combinedRefId, maxDuration),
        effects: [],
        suppressRoomtone: false,
      });
      // Derive L3. Everything above built the SHAPE of the combined ref and
      // transcript; this fills them — combined alignment, native-schema
      // alignmentSource, and the combined transcript tau text — from the
      // per-track transcripts, using the same merge + cross-talk dedup that
      // `apply-edits` and `replace-sequence-transcript` run. One derivation.
      //
      // Caveat this does NOT fix: at create time Descript has not yet posted
      // MEDIA/SET_ENERGIES_FOR_MEDIA_REFS, so mediaRef.audio.energies is absent
      // and the merge falls to duration-based dedup rather than the energy
      // algorithm Descript itself uses thereafter. That is a separate defect —
      // the fix is to compute RMS from the local source files at create time.
      const seqDoc = seqEdited as unknown as DescriptDocument;
      const preRebuild = resolveProject(seqDoc);
      const newSeq = preRebuild.sequences.find((s) => s.mediaRef.id === combinedRefId);
      if (!newSeq) {
        throw new Error(`create-project: combined ref ${combinedRefId} did not resolve as a sequence`);
      }
      const combinedText = renderFormattedWords(rebuildSequenceFromTracks(preRebuild, newSeq));

      // Replace the default blank composition with one from the sequence
      const resolved = resolveProject(seqDoc);
      const newSeqIdx = resolved.sequences.findIndex((sq) => sq.mediaRef.id === combinedRefId);
      const { edits: compEdits, stats } = computeCreateCompositionEdits(resolved, {
        compositionName: combinedName,
        sequenceName: String(newSeqIdx), // the sequence THIS run made (--into projects have others)
        text: combinedText,
      });
      const afterComp = applyEdits(resolved, compEdits);
      // Sync mutations back to seqEdited (applyEdits clones, so copy the arrays back)
      seqDoc.compositions = afterComp.doc.compositions;
      if (afterComp.doc.rootCompositionFolder) {
        seqDoc.rootCompositionFolder = afterComp.doc.rootCompositionFolder;
      }
      console.log(`   Composition: "${stats.compositionName}" (${stats.duration.toFixed(0)}s)`);
      // Remove the original blank composition and its folder entry (never with --into)
      const oldCompId = intoProjectId ? undefined : seqDoc.compositions[0]?.id;
      seqDoc.compositions = seqDoc.compositions.filter((c) => c.id !== oldCompId);
      if (seqDoc.rootCompositionFolder) {
        seqDoc.rootCompositionFolder.items = seqDoc.rootCompositionFolder.items.filter(
          (item) => (typeof item === "object" && "id" in item ? item.id : item) !== oldCompId,
        );
      }

      // Update folders
      const rootMediaFileFolder = seqEdited.rootMediaFileFolder as {
        items: Array<{ id: string; type: string; name?: string; items?: unknown[] }>;
      };
      // Add "Sequences" subfolder with combined ref
      const existingSeqFolder = rootMediaFileFolder.items.find((it) => it.id === "sequences" && Array.isArray(it.items));
      if (existingSeqFolder) {
        existingSeqFolder.items!.push({ id: combinedRefId, type: "media_reference" });
      } else {
      rootMediaFileFolder.items.unshift({
        id: "sequences",
        name: "Sequences",
        items: [{ id: combinedRefId, type: "media_reference" }],
        type: "folder",
      });
      }

      // Add combined transcript to rootMediaFolder
      const rootMediaFolder = seqEdited.rootMediaFolder as { items: string[] };
      rootMediaFolder.items.push(combinedTranscriptId);

      // Post the sequence edit
      jwt = ensureFreshJwt(jwt);
      await editProjectInPlace(jwt, {
        projectId,
        originalDoc: seqOriginal as DescriptDocument,
        editedDoc: seqEdited as DescriptDocument,
        headRef: fetchedHeadRef,
        serverIndex: fetchedServerIndex,
      });
      console.log("   Sequence committed");
    }

    // 10. Mark as viewed
    jwt = ensureFreshJwt(jwt);
    await api<void>("POST", `/users/me/projects/${projectId}/view`, {}, jwt);

    const url = `https://web.descript.com/${projectId}`;
    console.log(intoProjectId ? "\n--- Media added (own sequence + composition) ---" : "\n--- Project created ---");
    console.log(`${intoProjectId ? "Composition" : "Name"}: ${projectName}`);
    console.log(`ID: ${projectId}`);
    console.log(`URL: ${url}`);
  } catch (err) {
    console.error(`\n   Error: ${(err as Error).message}`);
    if (intoProjectId) {
      console.log("   --into: existing project left as is (restore from a backup if a partial edit landed)");
      throw err;
    }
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
