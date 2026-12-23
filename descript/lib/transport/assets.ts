/**
 * assets.ts — Media asset copy, artifact download, and audio cache.
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createHash } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { api, ensureFreshJwt, ApiError, assertArtifacts } from "./transport.js";
import { AUDIO_CACHE_DIR, maybeTrimAudioCache, noteCacheUse } from "../audio-cache-dir.js";
import type {
  MediaRef,
  Artifact,
  CreateMediaAssetResponse,
  CreateArtifactResponse,
  UploadStartResponse,
  WriteUrlResponse,
} from "../types.js";

// ─── Asset copy ──────────────────────────────────────────────────────────────

export async function copyMediaAssets(
  initialJwt: string,
  destProjectId: string,
  sourceProjectId: string,
  mediaRefs: MediaRef[],
): Promise<{ copied: number; failed: number; total: number }> {
  let jwt = initialJwt;
  const assetGuids = [
    ...new Set(mediaRefs.map((ref) => ref.assetGuid || ref.guid || ref.asset?.guid).filter(Boolean)),
  ] as string[];

  if (assetGuids.length === 0) {
    console.log("   No asset guids found in media library");
    return { copied: 0, failed: 0, total: 0 };
  }

  console.log(`   ${assetGuids.length} asset guids to copy`);
  let copied = 0;
  let failed = 0;
  const MAX_RETRIES = 4;
  let delayMs = 0; // no delay initially; grows on 429

  for (const guid of assetGuids) {
    jwt = ensureFreshJwt(jwt);
    if (delayMs > 0) {
      await new Promise((r) => setTimeout(r, delayMs));
    }

    let success = false;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        await api<CreateMediaAssetResponse>(
          "POST",
          `/projects/${destProjectId}/media_assets/${guid}`,
          { source_project_id: sourceProjectId },
          jwt,
        );
        success = true;
        // Ease off delay after success
        delayMs = Math.max(0, delayMs - 100);
        break;
      } catch (err) {
        if (err instanceof ApiError && err.status === 429 && attempt < MAX_RETRIES) {
          const backoff = Math.min(1000 * 2 ** attempt, 10000);
          console.log(
            `   Rate limited on ${guid.substring(0, 8)}, waiting ${backoff}ms (attempt ${attempt + 1}/${MAX_RETRIES})`,
          );
          await new Promise((r) => setTimeout(r, backoff));
          delayMs = Math.min(delayMs + 200, 1000); // slow down subsequent requests
          continue;
        }
        console.log(`   Failed to copy asset: ${err instanceof Error ? err.message : String(err)}`);
        break;
      }
    }

    if (success) {
      copied++;
    } else {
      failed++;
    }

    if ((copied + failed) % 10 === 0 && copied + failed < assetGuids.length) {
      process.stdout.write(`\r   Copied ${copied}/${assetGuids.length} assets...`);
    }
  }
  if (assetGuids.length >= 10) console.log(); // newline after progress
  console.log(`   Copied ${copied}/${assetGuids.length} assets${failed > 0 ? ` (${failed} failed)` : ""}`);
  return { copied, failed, total: assetGuids.length };
}

// ─── Media artifact download + cache ─────────────────────────────────────────

/**
 * Download a media artifact (audio or video) for the given asset, with caching.
 *
 * - `type: "audio"` — prefers `quality === "transcribable"` (small m4a), falls
 *   back to any artifact with a read_url. Buffered download.
 * - `type: "video"` — selects `quality === "original"` with video content type.
 *   Uses streaming download to handle multi-GB files.
 *
 * Returns the path to the cached file.
 */
export async function downloadMediaArtifact(
  jwt: string,
  projectId: string,
  assetGuid: string,
  opts: { type: "audio" | "video"; quality?: "original" | "transcribable"; cacheDir?: string } = { type: "audio" },
): Promise<string> {
  const cacheDir = opts.cacheDir ?? AUDIO_CACHE_DIR;
  const qualitySuffix = opts.quality === "original" ? ".original" : "";
  const cacheExt = opts.type === "video" ? "video" : "audio";
  fs.mkdirSync(cacheDir, { recursive: true });
  const cachedPath = path.join(cacheDir, `${assetGuid}${qualitySuffix}.${cacheExt}`);
  // existsSync follows links: a slot seeded with a local file (seedAudioSlot) is a hit, and one
  // whose file has since moved reads as empty, so the download below replaces the dead link.
  if (fs.existsSync(cachedPath)) {
    noteCacheUse(cachedPath); // serving from cache is a use — reads don't move atime (see audio-cache-dir)
    return cachedPath;
  }

  // Fetch artifacts list from Descript API
  const result = await api<Artifact[] | { data: Artifact[] }>(
    "GET",
    `/projects/${projectId}/media_assets/${assetGuid}/artifacts?include_artifact_read_urls=true`,
    null,
    jwt,
  );
  assertArtifacts(result, `GET /projects/${projectId}/media_assets/${assetGuid}/artifacts`);

  const artifacts: Artifact[] = Array.isArray(result) ? result : result.data;

  // Is this artifact actually audio? Descript assets also expose non-media
  // artifacts (waveform peaks, transcripts) as application/json with read_urls,
  // so selecting purely on read_url can hand back JSON. Real audio artifacts may
  // have NO content_type set (just file_extension, e.g. a raw .wav), so we key
  // off content_type, the metadata media type, OR a known audio extension — and
  // explicitly reject json.
  const AUDIO_EXTS = new Set(["wav", "m4a", "mp3", "flac", "aac", "aiff", "aif", "ogg", "opus"]);
  const isAudio = (a: Artifact): boolean => {
    const ct = String(a.content_type ?? "").toLowerCase();
    const mt = String(a.metadata?.media?.type ?? "").toLowerCase();
    const ext = String((a as { file_extension?: string }).file_extension ?? "")
      .toLowerCase()
      .replace(/^\./, "");
    if (ct.includes("json") || ext === "json") return false;
    return ct.startsWith("audio") || mt.startsWith("audio") || AUDIO_EXTS.has(ext);
  };

  // Audio original: prefer quality=original audio. Default: prefer transcribable (smaller m4a —
  // ideal for energy/RMS). Then any audio artifact, then (last resort, e.g. content_type
  // missing) any read_url.
  const pickAudio = (q: "original" | "transcribable"): Artifact | undefined =>
    artifacts.find((a) => a.quality === q && a.read_url && isAudio(a)) ||
    artifacts.find((a) => a.read_url && isAudio(a)) ||
    artifacts.find((a) => a.quality === q && a.read_url) ||
    artifacts.find((a) => a.read_url);

  let artifact: Artifact | undefined;
  if (opts.type === "video") {
    // Prefer quality=original with video content type
    artifact = artifacts.find(
      (a) =>
        a.quality === "original" &&
        a.read_url &&
        (String(a.content_type ?? "").startsWith("video") ||
          String(a.metadata?.media?.type ?? "").startsWith("video")),
    );
    // Recorder uploads (Descript's own screen/camera recorder) carry no quality tag:
    // take the largest downloadable video, never a JSON sidecar.
    if (!artifact) {
      const isVideo = (a: Artifact) =>
        String(a.content_type ?? "").startsWith("video") ||
        String(a.metadata?.media?.type ?? "").startsWith("video");
      artifact = artifacts
        .filter((a) => a.read_url && isVideo(a) && a.quality !== "partial")
        .sort((x, y) => Number((y as { size?: number }).size ?? 0) - Number((x as { size?: number }).size ?? 0))[0];
    }
  } else {
    artifact = pickAudio(opts.quality === "original" ? "original" : "transcribable");
    // For a WAV upload with no compressed "transcribable" copy, both qualities pick the same
    // file. Serve the copy already cached under the other name instead of downloading it twice.
    const otherQuality = opts.quality === "original" ? "transcribable" : "original";
    if (artifact && artifact === pickAudio(otherQuality)) {
      const sibling = path.join(cacheDir, `${assetGuid}${otherQuality === "original" ? ".original" : ""}.audio`);
      if (fs.existsSync(sibling)) {
        noteCacheUse(sibling);
        return sibling;
      }
    }
  }

  if (!artifact?.read_url) {
    throw new Error(`No downloadable ${opts.type} artifact found for asset ${assetGuid}`);
  }

  const res = await fetch(artifact.read_url);
  if (!res.ok) throw new Error(`Failed to download ${opts.type}: ${res.status}`);

  if (opts.type === "video") {
    // Stream to disk — video files can be multi-GB
    if (!res.body) throw new Error("Response body is null — cannot stream video download");
    const tmpPath = cachedPath + ".tmp";
    const dest = fs.createWriteStream(tmpPath);
    await pipeline(res.body as unknown as NodeJS.ReadableStream, dest);
    fs.renameSync(tmpPath, cachedPath);
  } else {
    // Stream audio to disk too: an original upload is a full-length WAV (~0.8 GB for 2 h).
    if (!res.body) throw new Error("Response body is null — cannot stream audio download");
    const tmpPath = cachedPath + ".tmp";
    await pipeline(res.body as unknown as NodeJS.ReadableStream, fs.createWriteStream(tmpPath));
    // Guard: never persist a JSON body as a .audio file (it would only blow up
    // later in ffmpeg with an opaque error). Catch it here with a clear message.
    const ctHeader = res.headers.get("content-type") ?? "";
    const head = Buffer.alloc(1);
    const fd = fs.openSync(tmpPath, "r");
    const got = fs.readSync(fd, head, 0, 1, 0);
    fs.closeSync(fd);
    const firstByte = got > 0 ? head[0] : 0;
    const looksJson = ctHeader.includes("json") || firstByte === 0x7b || firstByte === 0x5b; // { or [
    if (looksJson) {
      fs.rmSync(tmpPath, { force: true });
      throw new Error(
        `Downloaded "audio" artifact for asset ${assetGuid} is not media ` +
          `(content-type: ${ctHeader || "unknown"}, starts with '${String.fromCharCode(firstByte)}'). ` +
          `A non-media artifact (peaks/transcript) was selected — check the artifacts list.`,
      );
    }
    fs.renameSync(tmpPath, cachedPath);
  }

  // Downloads are the cache's other big writer (full-length tracks, ~0.5 GB each). Collect
  // opportunistically here; throttled inside, and the file just written is protected.
  maybeTrimAudioCache([cachedPath]);
  return cachedPath;
}

/**
 * The byte size and MD5 Descript recorded for an asset's ORIGINAL uploaded audio, or null when
 * it has none. This is how a local file is proved to be the one that was uploaded
 * (`seedSourceAudio`), with no download.
 */
export async function assetAudioIdentity(jwt: string, projectId: string, assetGuid: string): Promise<{ size: number; md5: string } | null> {
  const result = await api<Artifact[] | { data: Artifact[] }>("GET", `/projects/${projectId}/media_assets/${assetGuid}/artifacts`, null, jwt);
  assertArtifacts(result, `GET /projects/${projectId}/media_assets/${assetGuid}/artifacts`);
  for (const a of Array.isArray(result) ? result : result.data) {
    const x = a as Artifact & { size?: number; md5?: string; file_extension?: string };
    const ext = String(x.file_extension ?? "").toLowerCase().replace(/^\./, "");
    if (x.quality === "original" && ext !== "json" && typeof x.size === "number" && typeof x.md5 === "string") return { size: x.size, md5: x.md5 };
  }
  return null;
}

/** Convenience wrapper — downloads audio artifact (backward-compatible). */
export async function downloadMediaAudio(
  jwt: string,
  projectId: string,
  assetGuid: string,
  cacheDir: string = AUDIO_CACHE_DIR,
): Promise<string> {
  return downloadMediaArtifact(jwt, projectId, assetGuid, { type: "audio", cacheDir });
}

// ─── Asset upload ────────────────────────────────────────────────────────────

/** Minimal file descriptor for uploadAsset — a video or audio file on disk. */
export interface UploadableFile {
  /** Absolute path to the file on disk. */
  path: string;
  /** Basename shown as the asset's displayName in Descript. */
  filename: string;
  /** File extension without the leading dot (e.g. "wav", "mp4"). */
  ext: string;
  /** File size in bytes. */
  fileSize: number;
}

/** GUIDs Descript assigns to a freshly uploaded asset + its original artifact. */
export interface AssetUploadResult {
  assetGuid: string;
  artifactGuid: string;
}

const UPLOAD_PART_SIZE = 50 * 1024 * 1024; // 50MB parts

/**
 * Upload a local media file to a Descript project as a new media asset.
 *
 * Mirrors the Descript app's upload flow: create asset → create artifact
 * (with file MD5) → start multipart upload → PUT each part → commit. Returns
 * the new asset + artifact GUIDs. Does NOT wire the asset into the document —
 * the caller decides how to reference it (create-project builds a fresh
 * mediaRef + transcript; replace-media repoints an existing track's mediaRef).
 *
 * Each part fetch + PUT is retried with backoff, and the JWT is refreshed per
 * attempt: Descript access tokens are ~5min, so a long multi-GB upload would
 * otherwise outlive the token it started with.
 */
export async function uploadAsset(jwt: string, projectId: string, file: UploadableFile): Promise<AssetUploadResult> {
  const { filename } = file;

  // 1. Create asset
  const assetResult = await api<CreateMediaAssetResponse>(
    "POST",
    `/projects/${projectId}/media_assets`,
    {
      id_hint: crypto.randomUUID(),
      lookup_key: crypto.randomUUID(),
      metadata: {},
    },
    jwt,
  );
  const assetGuid = assetResult.asset.id;

  // 2. Compute file MD5
  console.log(`   ${filename}: computing MD5...`);
  const md5 = await new Promise<string>((resolve, reject) => {
    const hash = createHash("md5");
    const stream = fs.createReadStream(file.path);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });

  // 3. Create artifact
  const artifactResult = await api<CreateArtifactResponse>(
    "POST",
    `/projects/${projectId}/media_assets/${assetGuid}/artifacts`,
    {
      id_hint: crypto.randomUUID(),
      lookup_key: crypto.randomUUID(),
      file_extension: file.ext,
      md5,
      size: file.fileSize,
      is_segmented: false,
      metadata: { displayName: filename, type: "original" },
    },
    jwt,
  );
  const artifactGuid = artifactResult.artifact.id;
  console.log(`   ${filename}: asset ${assetGuid}, artifact ${artifactGuid}`);

  // 4. Start upload
  const uploadStart = await api<UploadStartResponse>(
    "POST",
    `/projects/${projectId}/media_assets/${assetGuid}/artifacts/${artifactGuid}/upload`,
    {},
    jwt,
  );
  const uploadToken = uploadStart.upload_token;
  console.log(`   ${filename}: upload started (token ${uploadToken.slice(0, 8)}...)`);

  // 5. Upload parts (retry + JWT refresh per attempt — see doc comment above)
  const PART_RETRIES = 5;
  const PUT_TIMEOUT_MS = 120_000;
  let activeJwt = jwt;
  const totalParts = Math.ceil(file.fileSize / UPLOAD_PART_SIZE);
  const fd = fs.openSync(file.path, "r");
  try {
    for (let part = 1; part <= totalParts; part++) {
      const offset = (part - 1) * UPLOAD_PART_SIZE;
      const size = Math.min(UPLOAD_PART_SIZE, file.fileSize - offset);
      const buf = Buffer.alloc(size);
      fs.readSync(fd, buf, 0, size, offset);

      let lastErr: unknown;
      for (let attempt = 1; attempt <= PART_RETRIES; attempt++) {
        try {
          activeJwt = ensureFreshJwt(activeJwt);
          const writeResult = await api<WriteUrlResponse>(
            "POST",
            `/projects/${projectId}/media_assets/${assetGuid}/artifacts/${artifactGuid}/write_url`,
            { part_number: part, upload_token: uploadToken },
            activeJwt,
          );
          const putRes = await fetch(writeResult.write_url, {
            method: "PUT",
            headers: { "Content-Length": String(size) },
            body: buf,
            signal: AbortSignal.timeout(PUT_TIMEOUT_MS),
          });
          if (!putRes.ok) {
            throw new Error(`HTTP ${putRes.status}`);
          }
          lastErr = undefined;
          break;
        } catch (err) {
          lastErr = err;
          if (attempt < PART_RETRIES) {
            const backoff = Math.min(1000 * 2 ** (attempt - 1), 15000);
            const msg = err instanceof Error ? err.message : String(err);
            process.stdout.write(
              `\n   ${filename}: part ${part}/${totalParts} attempt ${attempt}/${PART_RETRIES} failed (${msg}); retrying in ${backoff}ms\n`,
            );
            await new Promise((r) => setTimeout(r, backoff));
          }
        }
      }
      if (lastErr) {
        const err: unknown = lastErr;
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`Part ${part} failed after ${PART_RETRIES} attempts: ${msg}`);
      }

      const pct = Math.round((part / totalParts) * 100);
      process.stdout.write(`\r   ${filename}: uploaded part ${part}/${totalParts} (${pct}%)`);
    }
  } finally {
    fs.closeSync(fd);
  }
  console.log();

  // 6. Commit upload
  await api<void>(
    "POST",
    `/projects/${projectId}/media_assets/${assetGuid}/artifacts/${artifactGuid}/commit`,
    { upload_token: uploadToken },
    ensureFreshJwt(activeJwt),
  );
  console.log(`   ${filename}: upload committed`);

  return { assetGuid, artifactGuid };
}
