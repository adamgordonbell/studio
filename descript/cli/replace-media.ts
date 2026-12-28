#!/usr/bin/env tsx
/**
 * Replace a track's underlying media file — the CLI equivalent of the Descript
 * app's "Replace file" on a track.
 *
 * Uploads a new WAV and repoints the track's SOURCE mediaRef at it, keeping the
 * mediaRef id (so the track's transcript, word timings, sequences, and every
 * composition built on them stay untouched and aligned). Only the asset pointer
 * changes — `assetGuid`/`assetLocalId` swing to the new asset; `assetKey`,
 * `assetJson`, and everything that pins the timeline (`audio.duration`,
 * `voiceover.metadata.alignment`) are preserved verbatim. NB: `assetJson` is
 * deliberately NOT re-minted — a `new-asset:///alignment-*.json` value is
 * Descript's "re-transcribe me" signal and would clobber the alignment on open
 * This mirrors native "Replace file". See the note at the repoint below.
 *
 * A hard guard runs first: the new file must be the SAME AUDIO LENGTH as the
 * current media (exact sample count at equal sample rates, else duration within
 * a few ms). A length change would slide every word off its audio, so a
 * mismatch aborts with both lengths printed and no changes made.
 *
 * Usage:
 *   descript replace-media <project> <track> <new-file.wav|.mp4> [--current <local copy>] [--dry-run] [--tolerance-ms N] [--force]
 *
 * The save goes through the save gate, asked before the upload and again with the real asset, after
 * a backup of the project as it was. `--force` loads a project with structural errors and saves past
 * the gate's findings, listing them; it never gets past the length guard.
 *
 * `--current <file>`: probe the current media's length from a local copy instead
 * of downloading it (a 3 GB video source can't be downloaded into memory; without
 * this the guard falls back to the document's audio.duration, duration-only).
 * The new file may be video: the ext is taken from the file, and a video project's
 * mediaRef keeps its video metadata — only the asset pointer moves.
 *     <project> full id / URL, or an id prefix or name fragment (6+ chars; shared resolver)
 *     <track>  track name (sceneScene name, e.g. "adam_cleaned"), its source
 *              mediaRef GUID, or the source mediaRef id.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  ensureFreshJwt,
  downloadMediaArtifact,
  uploadAsset,
} from "../lib/descript-api.js";
import { commandFlags, GATE_FLAGS, numFlag, orFlagExit } from "./flags.js";
import { inputPath } from "./typed-path.js";
import { finishLiveEdit, gateLiveEdit, type LiveEdit } from "./live-edit.js";
import { resolveProjectId } from "./shared.js";
import { resolveProject } from "../lib/doc-helpers.js";
import {
  probeAudioLength,
  compareAudioLength,
  DEFAULT_TOLERANCE_MS,
  type AudioLength,
} from "../lib/audio/audio-length.js";
import type { DescriptDocument, MediaRef, ResolvedProject, ResolvedTrack } from "../lib/types.js";
import { openLive } from "./open-live.js";
import { minutesAndSeconds } from "../lib/utils.js";
import { runMain, EXIT } from "./exit.js";

/** Stands in for the new asset until there is one, so the gate can be asked first. */
const NOT_UPLOADED = "not-uploaded";

function fmtDuration(seconds: number): string {
  const [m, s] = minutesAndSeconds(seconds, 3);
  return m > 0 ? `${m}m${s}s` : `${s}s`;
}

function refAssetGuid(ref: MediaRef): string | undefined {
  return ref.assetGuid || ref.guid || ref.asset?.guid;
}

/** The one track a selector names: its name, or the id (whole, or its first 8 or more characters) of its
 *  media or its asset. Refused when it names none or two: the first of two tracks called "Ann" is a guess. */
export function findTrack(tracks: ResolvedTrack[], selector: string): ResolvedTrack {
  const list = (ts: ResolvedTrack[]) => ts.map((t) => `${t.scene.name || "(unnamed)"} [${refAssetGuid(t.mediaRef)?.substring(0, 8) ?? "?"}]`).join(", ");
  const byName = tracks.filter((t) => (t.scene.name || "") === selector);
  const starts = (id: string | undefined): boolean => selector.length >= 8 && !!id?.startsWith(selector);
  const hits = byName.length > 0 ? byName : tracks.filter((t) => starts(refAssetGuid(t.mediaRef)) || starts(t.mediaRef.id));
  if (hits.length === 0) throw new Error(`Track "${selector}" not found. Available tracks: ${list(tracks)}`);
  if (new Set(hits.map((t) => t.mediaRef.id)).size > 1) throw new Error(`Two tracks are "${selector}": name one by its id. ${list(hits)}`);
  return hits[0];
}

function printLength(label: string, a: AudioLength): void {
  const bits = a.bitDepth ? `${a.bitDepth}-bit ` : "";
  console.log(
    `   ${label}: ${fmtDuration(a.durationSec)}  ${a.sampleCount} samples  ` +
      `${bits}${a.sampleRate}Hz  ${a.channels}ch  ${a.codec || "?"}`,
  );
}

/** `doc` with the media ref playing another asset, and nothing else changed. */
export function repointMedia(doc: DescriptDocument, mediaRefId: string, assetGuid: string, filename: string): ResolvedProject {
  const edited = structuredClone(doc);
  const found = edited.mediaLibrary.mediaRefs.find((r) => r.id === mediaRefId);
  if (!found) throw new Error(`mediaRef ${mediaRefId} not found`);
  // `assetLocalId` is a real Descript field not in our MediaRef model; widen here.
  const editRef = found as MediaRef & { assetLocalId?: string };
  // Swap the asset pointer to the new upload. Everything that pins the timeline
  // (audio.duration, voiceover.metadata.alignment) is left exactly as-is.
  //
  // CRITICAL: do NOT re-mint `assetJson` to a `new-asset:///alignment-*.json`
  // placeholder. That string is Descript's "generate an alignment artifact here"
  // signal (create-project.ts sets it precisely to trigger transcription); stamping
  // it on a ref that already has good alignment makes Descript RE-TRANSCRIBE the new
  // audio on open and clobber the preserved word alignment (observed: one track
  // went 7968→3371 words). Native "Replace file" (REPLACE_MEDIA_IN_LAYER) builds a fully
  // RESOLVED assetJson and never touches the transcript — the "needs transcription"
  // gate reads only audio/voiceover/noTranscript, never assetJson/assetGuid. So we
  // preserve `assetJson` verbatim (points at the old, same-length artifact — the
  // length guard guarantees the word-times still fit) and preserve `assetKey` (the
  // per-tau realign export reads it). Audio still resolves to the new upload because
  // resolution keys off assetGuid first.
  editRef.assetGuid = assetGuid;
  editRef.assetLocalId = assetGuid;
  if (editRef.guid !== undefined) editRef.guid = assetGuid;
  if (editRef.asset) editRef.asset.guid = assetGuid;
  editRef.displayName = filename;
  return resolveProject(edited);
}

async function main(): Promise<void> {
  const { positional, options } = commandFlags("replace-media", { values: ["tolerance-ms"], reads: ["current"], booleans: ["dry-run", "force", ...GATE_FLAGS] });
  const dryRun = "dry-run" in options;
  const force = "force" in options;
  const toleranceMs = orFlagExit(() => numFlag(options, "tolerance-ms", { min: 0 })) ?? DEFAULT_TOLERANCE_MS;

  const [projectSelector, trackSelector, newFileArg] = positional;
  if (!projectSelector || !trackSelector || !newFileArg) {
    console.error(
      "Usage: descript replace-media <project> <track> <new-file.wav|.mp4> [--current <local copy of the current media>] [--dry-run] [--tolerance-ms N] [--force]",
    );
    process.exit(EXIT.error);
  }
  const currentFile = options.current;
  if (currentFile && !fs.existsSync(currentFile)) {
    console.error(`--current file not found: ${currentFile}`);
    process.exit(EXIT.error);
  }

  const newFile = inputPath(newFileArg);
  if (!fs.existsSync(newFile)) {
    console.error(`New file not found: ${newFile}`);
    process.exit(EXIT.error);
  }

  // Shared resolver: full id/URL, id prefix, or name fragment (one read-only list call).
  const auth = await resolveProjectId(projectSelector);
  const projectId = auth.projectId;
  let jwt = auth.jwt;

  /** Refuses a file that is not as long as the one it replaces. */
  const checkLength = async (track: ResolvedTrack, currentGuid: string): Promise<void> => {
    // ── Length guard ──────────────────────────────────────────────────────────
    // Three ways to learn the current length, best first: a local copy of the
    // current media (`--current`, no download); the original audio artifact
    // (download, cached); the document's own `audio.duration` when that download
    // can't be held in memory (a 49-min 1080p source is 3 GB, past Node's buffer
    // limit — the same wall the build hits without `--source-audio`). The last
    // is duration-only, so the guard runs on the ms-tolerance rule.
    let currentLen: AudioLength;
    if (currentFile) {
      console.log(`\n3. Probing lengths (current media from --current ${path.basename(currentFile)})...`);
      currentLen = probeAudioLength(currentFile);
    } else {
      console.log("\n3. Probing lengths (this downloads the current original audio; cached after first run)...");
      jwt = ensureFreshJwt(jwt);
      try {
        const currentAudioPath = await downloadMediaArtifact(jwt, projectId, currentGuid, {
          type: "audio",
          quality: "original",
        });
        currentLen = probeAudioLength(currentAudioPath);
      } catch (e) {
        const docDuration = track.mediaRef.audio?.duration ?? 0;
        if (!docDuration) throw e;
        console.log(
          `   download failed (${(e as Error).message.split("\n")[0]}); ` +
            `using the document's audio.duration instead (duration-only guard; pass --current <file> for a sample-exact check)`,
        );
        currentLen = {
          path: "(document audio.duration)",
          sampleRate: 0,
          bitDepth: 0,
          sampleCount: 0,
          durationSec: docDuration,
          channels: 0,
          codec: "",
        };
      }
    }
    const incomingLen = probeAudioLength(newFile);
    printLength("current ", currentLen);
    printLength("new     ", incomingLen);

    const verdict = compareAudioLength(currentLen, incomingLen, toleranceMs);
    if (!verdict.ok) {
      console.error(`\n   REFUSED: new file is not the same audio length.`);
      console.error(`   ${verdict.reason}`);
      console.error(`   No changes made.`);
      process.exit(EXIT.refused);
    }
    console.log(`   OK (${verdict.rule}): ${verdict.reason}`);
  };

  console.log("\n2. Fetching project...");
  const { store, project: { doc }, target: { track, currentGuid } } = await openLive(jwt, projectId, {
    apply: !dryRun, force,
    resolve: async (p) => {
      const found = findTrack(p.tracks, trackSelector);
      const guid = refAssetGuid(found.mediaRef);
      if (!guid) throw new Error(`Track "${found.scene.name}" has no current asset GUID — cannot compare length.`);
      console.log(
        `   Track "${found.scene.name}"  mediaRef ${found.mediaRef.id.substring(0, 8)}  ` +
          `asset ${guid.substring(0, 8)}  ${found.alignment.length} words`,
      );
      await checkLength(found, guid);
      return { track: found, currentGuid: guid };
    },
  });
  const mediaRefId = track.mediaRef.id;

  const newStat = fs.statSync(newFile);
  const newExt = path.extname(newFile).replace(/^\./, "") || "wav";
  const newFilename = path.basename(newFile);

  if (dryRun) {
    console.log("\nDry run, would:");
    console.log(`   - upload ${newFilename} (${(newStat.size / 1e6).toFixed(1)}MB) as a new asset`);
    console.log(
      `   - repoint track "${track.scene.name}" (mediaRef ${mediaRefId.substring(0, 8)}) ` +
        `from asset ${currentGuid.substring(0, 8)} to the new asset`,
    );
    console.log(`   - preserve transcript, ${track.alignment.length} word timings, and audio.duration`);
  }
  // names no clip by its id: what the project already had does not stop it
  const ending = (assetGuid: string, step: number): LiveEdit => ({
    store, projectId, project: repointMedia(doc, mediaRefId, assetGuid, newFilename), apply: !dryRun, step,
    toSave: "nothing uploaded; run without --dry-run to upload and save",
    refusedNote: assetGuid === NOT_UPLOADED ? "Nothing uploaded." : "The uploaded asset is in the project's storage but nothing plays it.",
    forcePastGate: force, oldFindingsOk: true,
    inPlace: [`the track "${track.scene.name}" plays ${newFilename}`],
  });
  // before anything is uploaded
  if (!gateLiveEdit(ending(NOT_UPLOADED, 4))) return;

  // ── Upload new asset ────────────────────────────────────────────────────────
  console.log("\n5. Uploading new media...");
  jwt = ensureFreshJwt(jwt);
  const { assetGuid: newGuid, artifactGuid } = await uploadAsset(jwt, projectId, {
    path: newFile,
    filename: newFilename,
    ext: newExt,
    fileSize: newStat.size,
  });
  console.log(`   New asset ${newGuid}, artifact ${artifactGuid}`);

  if (!(await finishLiveEdit(ending(newGuid, 6)))) return;

  console.log("\n--- Media replaced ---");
  console.log(`Track:      ${track.scene.name}`);
  console.log(`mediaRef:   ${mediaRefId}`);
  console.log(`Old asset:  ${currentGuid}`);
  console.log(`New asset:  ${newGuid}`);
  console.log(`New file:   ${newFile}`);
  console.log(
    `Preserved:  transcript, ${track.alignment.length} word timings, ${fmtDuration(track.mediaRef.audio?.duration ?? 0)} duration`,
  );
  console.log(`\nURL: https://web.descript.com/${projectId}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runMain(main);
}
