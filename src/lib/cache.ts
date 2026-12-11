import { execFileSync } from "node:child_process";
/**
 * cache.ts — Global cache manager for studio.
 *
 * Stores artifacts in ~/.cache/studio/ organized by bucket:
 *   - descript/{assetGuid}.video — downloaded Descript video files
 *   - whisper/{videoHash}.json  — Whisper transcription results
 *   - faces/{videoHash}.json   — face detection results
 *
 * Video hashing uses SHA-256 of file contents for cache keying.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const CACHE_ROOT = path.join(process.env.HOME!, ".cache", "studio");

function bucketDir(bucket: string): string {
  const dir = path.join(CACHE_ROOT, bucket);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Look up a cached file by bucket and key.
 * Returns the absolute path if it exists, null otherwise.
 */
export function cacheGet(bucket: string, key: string): string | null {
  const filePath = path.join(bucketDir(bucket), key);
  return fs.existsSync(filePath) ? filePath : null;
}

/**
 * Store a file in the cache by copying from sourcePath.
 * Returns the absolute path of the cached file.
 *
 * If the file already exists in the cache, skips the copy and returns
 * the existing path (idempotent).
 */
export function cachePut(bucket: string, key: string, sourcePath: string): string {
  const dir = bucketDir(bucket);
  const destPath = path.join(dir, key);
  if (fs.existsSync(destPath)) return destPath;

  // Atomic write: copy to tmp, then rename
  const tmpPath = destPath + `.tmp.${process.pid}`;
  fs.copyFileSync(sourcePath, tmpPath);
  fs.renameSync(tmpPath, destPath);
  return destPath;
}

/**
 * Compute SHA-256 hash of a video file for use as a cache key.
 * Reads the entire file — suitable for files up to a few GB.
 */
export function videoHash(videoPath: string): string {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(videoPath, "r");
  try {
    const buf = Buffer.alloc(64 * 1024);
    let bytesRead: number;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

/**
 * Hash of a video's picture only: its first video stream, copied out without decoding. Swapping
 * the audio (a remux with -c:v copy) keeps it, so picture-only work (face detection) is reused.
 *
 * Reading a 4K take this way costs ~15 s per 5 GB, and every compile asks, so the answer is
 * remembered per file against its size + mtime (the same test proxies use): an unchanged file
 * costs a stat. Any rewrite of the file (grade-whiten, a remux) changes the mtime and re-hashes.
 */
/** sha256 of one stream's packets. The path goes to bash as $1, never into the script text: a "$6,500" or a
 *  backtick in a file name would otherwise be expanded by the shell. */
function hashStream(abs: string, map: string, format: string): string {
  return execFileSync(
    "/bin/bash",
    [
      "-c",
      'set -o pipefail; ffmpeg -v error -i "$1" -map "$2" -c copy -f "$3" - | shasum -a 256',
      "_",
      abs,
      map,
      format,
    ],
    { encoding: "utf-8", maxBuffer: 1 << 20 },
  );
}

export function pictureHash(videoPath: string): string {
  const abs = path.resolve(videoPath);
  const st = fs.statSync(abs);
  const memoPath = path.join(bucketDir("picturehash"), crypto.createHash("sha256").update(abs).digest("hex") + ".json");
  try {
    const m = JSON.parse(fs.readFileSync(memoPath, "utf-8")) as { size: number; mtimeMs: number; hash: string };
    if (m.size === st.size && m.mtimeMs === st.mtimeMs && m.hash) return m.hash;
  } catch {
    // no memo yet (or unreadable): hash below
  }
  // -f rawvideo takes any codec's packets (-f h264 refuses HEVC, and shasum would then hash nothing,
  // giving every HEVC file the same key); pipefail makes an ffmpeg failure throw instead
  const out = hashStream(abs, "0:v:0", "rawvideo");
  const hash = out.split(/\s/)[0];
  fs.writeFileSync(memoPath, JSON.stringify({ size: st.size, mtimeMs: st.mtimeMs, hash }));
  return hash;
}

/**
 * Hash of a video's picture and sound together: its first video and first audio stream, copied out
 * without decoding. For what depends on how the two line up (the lip-sync offset): a new audio
 * track on the same picture is another file here, though pictureHash calls it the same. Remembered
 * per file against size + mtime, as pictureHash is.
 */
export function pictureSoundHash(videoPath: string): string {
  const abs = path.resolve(videoPath);
  const st = fs.statSync(abs);
  const memoPath = path.join(bucketDir("avhash"), crypto.createHash("sha256").update(abs).digest("hex") + ".json");
  try {
    const m = JSON.parse(fs.readFileSync(memoPath, "utf-8")) as { size: number; mtimeMs: number; hash: string };
    if (m.size === st.size && m.mtimeMs === st.mtimeMs && m.hash) return m.hash;
  } catch {
    // no memo yet (or unreadable): hash below
  }
  // one stream per pass (-f data takes any codec's packets), then both digests hashed together
  const one = (map: string) => hashStream(abs, map, "data").split(/\s/)[0];
  const hash = crypto.createHash("sha256").update(one("0:v:0")).update(one("0:a:0")).digest("hex");
  fs.writeFileSync(memoPath, JSON.stringify({ size: st.size, mtimeMs: st.mtimeMs, hash }));
  return hash;
}
