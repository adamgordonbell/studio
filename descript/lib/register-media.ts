/**
 * register-media.ts — upload a local audio file and register it in a document, the I/O half of
 * lib/media-ref.ts. Used by `descript beds`; create-project builds the same MediaRef/transcript
 * shapes through lib/media-ref.ts inside its own multi-phase flow.
 *
 * The upload itself is a callback (`upload`), the AudioFetcher seam turned around: this module
 * never imports transport, so it is testable with a fake uploader. The CLI passes
 * `(f) => uploadAsset(jwt, projectId, f)`.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { energiesForFile } from "./audio/audio-energy.js";
import { musicMediaRefEdit } from "./media-ref.js";
import type { DescriptDocument, MediaRef } from "./types.js";
import type { Edit } from "./store/types.js";

/** A local audio file, probed. The fields `uploadAsset` takes plus what the MediaRef needs. */
export interface LocalAudioFile {
  path: string;
  filename: string;
  ext: string;
  fileSize: number;
  md5: string;
  duration: number;
  channelCount: number;
}

/** ffprobe the file's first audio stream + md5 it. Throws on a file with no audio. */
export function probeAudioFile(filePath: string): LocalAudioFile {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) throw new Error(`audio file not found: ${abs}`);
  const raw = execFileSync("ffprobe", ["-v", "quiet", "-print_format", "json", "-show_streams", "-show_format", abs], { encoding: "utf-8" });
  const probe = JSON.parse(raw) as { streams?: { codec_type?: string; channels?: number; duration?: string }[]; format?: { duration?: string } };
  const audio = probe.streams?.find((s) => s.codec_type === "audio");
  if (!audio) throw new Error(`${abs}: no audio stream`);
  const duration = Number(audio.duration ?? probe.format?.duration);
  if (!(duration > 0)) throw new Error(`${abs}: ffprobe reported no duration`);
  const md5 = crypto.createHash("md5").update(fs.readFileSync(abs)).digest("hex");
  return {
    path: abs,
    filename: path.basename(abs),
    ext: path.extname(abs).replace(".", ""),
    fileSize: fs.statSync(abs).size,
    md5,
    duration,
    channelCount: audio.channels ?? 1,
  };
}

/**
 * A mediaRef already in the document for this file: same displayName, and the same size (when the
 * server/app has filled `assetJson.size`) or else the same duration to the millisecond. This is
 * what keeps a second `beds --apply` from uploading the WAV again.
 */
export function findExistingMediaRef(doc: DescriptDocument, file: LocalAudioFile): MediaRef | undefined {
  return doc.mediaLibrary.mediaRefs.find((r) => {
    if (r.displayName !== file.filename || !r.audio) return false;
    const size = (r.assetJson as { size?: number } | undefined)?.size;
    if (typeof size === "number") return size === file.fileSize;
    return Math.abs(r.audio.duration - file.duration) < 1e-3;
  });
}

export interface RegisterDeps {
  upload: (file: { path: string; filename: string; ext: string; fileSize: number }) => Promise<{ assetGuid: string; artifactGuid: string }>;
  /** Random id source (default crypto.randomUUID). Ids are minted HERE, never in applyEdits. */
  mintId?: () => string;
}

/** Upload `file` and return the `addMediaRef` edit that registers it the way the app registers a
 *  dropped WAV (ref + transcript scene + folder entries). Energies are computed from the local
 *  file, as create-project does. */
export async function registerAudioMediaRef(file: LocalAudioFile, deps: RegisterDeps): Promise<Extract<Edit, { type: "addMediaRef" }>> {
  const { assetGuid } = await deps.upload(file);
  return musicMediaRefEdit({
    displayName: file.filename,
    duration: file.duration,
    channelCount: file.channelCount,
    assetGuid,
    energies: energiesForFile(file.path),
    mintId: deps.mintId ?? (() => crypto.randomUUID()),
  });
}
