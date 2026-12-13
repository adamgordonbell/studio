// The proxy cache (one kind: the whole recording at 1080p with close keyframes, nothing baked in) and a cut
// recording's pre-cut sound. Both live once in the project's cache, shared by its scripts (out/proxies and out/audio
// are links to it: paths.ts sharedOutDir); the composition names only the recordings.

import {
  readFileSync,
  writeFileSync,
  statSync,
  existsSync,
  openSync,
  readSync,
  closeSync,
  unlinkSync,
  renameSync,
  utimesSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { sharedOutDir, toPublicPath } from "../paths";
import { span } from "../lib/trace";
import { estimate } from "../lib/estimate";

interface ManifestEntry {
  mtime: number;
  size: number;
  hash: string;
  proxy: string;
}

type Manifest = Record<string, ManifestEntry>;

function md5File(filePath: string): string {
  return span("hash file", () => md5FileUntimed(filePath), { file: filePath });
}

function md5FileUntimed(filePath: string): string {
  const hash = createHash("md5");
  // Read in 8MB chunks to avoid loading entire 4K videos into memory
  const CHUNK_SIZE = 8 * 1024 * 1024;
  const fd = openSync(filePath, "r");
  const buf = Buffer.alloc(CHUNK_SIZE);
  let bytesRead: number;
  while ((bytesRead = readSync(fd, buf, 0, CHUNK_SIZE, null)) > 0) {
    hash.update(buf.subarray(0, bytesRead));
  }
  closeSync(fd);
  return hash.digest("hex");
}

/**
 * md5File, remembered in <proxyDir>/source-hashes.json for as long as the file's mtime and size stay the same.
 * A proxy's and a pre-cut sound's cache names come from the recording's hash, so without this every compile (every
 * still, every explain) read the whole recording again just to find the file it already had: 0.3 s for a 143 MB
 * head, ~10 s for a 5 GB one.
 */
function sourceHash(absPath: string, proxyDir: string): string {
  const memoPath = path.join(proxyDir, "source-hashes.json");
  let memo: Record<string, { mtime: number; size: number; hash: string }> = {};
  try {
    memo = JSON.parse(readFileSync(memoPath, "utf-8")) as typeof memo;
  } catch {
    // none yet, or unreadable: hash again
  }
  const { mtimeMs: mtime, size } = statSync(absPath);
  const known = memo[absPath];
  if (known?.mtime === mtime && known.size === size) return known.hash;
  const hash = md5File(absPath);
  memo[absPath] = { mtime, size, hash };
  writeFileSync(memoPath, JSON.stringify(memo, null, 2));
  return hash;
}

function isVideoFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return [".mp4", ".mov", ".webm", ".mkv"].includes(ext);
}

/** What the proxy rule reads from a recording: its short edge and the widest keyframe gap it saw. */
interface Probe {
  mtime: number;
  size: number;
  shortEdge: number;
  keyGapS: number;
}

/** A recording larger than this (short edge) gets a proxy this size. */
export const PROXY_SHORT_EDGE = 1080;
/** A recording whose keyframes are further apart than this gets a proxy with close ones (docs/render-performance.md § Reading the recordings). */
export const PROXY_KEY_GAP_S = 10;
/** A proxy's file name is <the recording's md5> + this. */
const PROXY_SUFFIX = ".proxy.mp4";
/** Each window of packets the keyframe probe reads, s: one at the start and one in the middle. */
const KEY_WINDOW_S = 60;

/**
 * Short edge and widest keyframe gap, remembered in <proxyDir>/probes.json while the file's mtime and size stay
 * the same. The gap comes from packet flags (no decoding) in two windows of KEY_WINDOW_S, at the start and the
 * middle, not the whole file: a 2-hour take is read in under a second, and a camera or Riverside file keeps one
 * spacing throughout. A window that holds a single keyframe counts as a gap of the window's length.
 */
function probe(absPath: string, proxyDir: string): Probe | undefined {
  const memoPath = path.join(proxyDir, "probes.json");
  let memo: Record<string, Probe> = {};
  try {
    memo = JSON.parse(readFileSync(memoPath, "utf-8")) as typeof memo;
  } catch {
    // none yet
  }
  const { mtimeMs: mtime, size } = statSync(absPath);
  const known = memo[absPath];
  if (known?.mtime === mtime && known.size === size) return known;
  const ff = (args: string[]) =>
    execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", ...args, absPath], {
      encoding: "utf-8",
      maxBuffer: 1 << 26,
    });
  try {
    const [w, h, dur] = ff(["-show_entries", "stream=width,height:format=duration", "-of", "csv=p=0:nk=1"])
      .split(/[\n,]/)
      .map(Number)
      .filter((x) => !Number.isNaN(x));
    const mid = Math.max(0, (dur || 0) / 2 - KEY_WINDOW_S / 2);
    let keyGapS = 0;
    for (const from of mid > KEY_WINDOW_S ? [0, mid] : [0]) {
      const keys = ff([
        ...["-read_intervals", `${from.toFixed(3)}%+${KEY_WINDOW_S}`],
        ...["-show_entries", "packet=pts_time,flags", "-of", "csv=p=0"],
      ])
        .split("\n")
        .filter((l) => l.includes(",K"))
        .map((l) => parseFloat(l))
        .filter((t) => !Number.isNaN(t));
      const end = Math.min(from + KEY_WINDOW_S, dur || from + KEY_WINDOW_S);
      if (keys.length < 2) keyGapS = Math.max(keyGapS, end - from);
      for (let i = 1; i < keys.length; i++) keyGapS = Math.max(keyGapS, keys[i] - keys[i - 1]);
    }
    const p: Probe = { mtime, size, shortEdge: Math.min(w, h), keyGapS: +keyGapS.toFixed(3) };
    memo[absPath] = p;
    writeFileSync(memoPath, JSON.stringify(memo, null, 2));
    return p;
  } catch {
    return undefined; // not something ffprobe reads: no proxy, read as it is
  }
}

/** Why a recording gets a proxy, or undefined: it is read directly everywhere. */
/**
 * Mark a cached file used (commands/cache.ts keeps what was used lately) by its access time, leaving its
 * modification time alone: that says when its content was written, and the native preview reopens a source whose
 * modification time moved (a decoder reopened on every recompile threw away what it had decoded).
 */
function touch(file: string, now: Date): void {
  utimesSync(file, now, statSync(file).mtime);
}

export function proxyReason(absPath: string, proxyDir: string): string | undefined {
  const p = probe(absPath, proxyDir);
  if (!p) return undefined;
  if (p.shortEdge > PROXY_SHORT_EDGE) return `${p.shortEdge}p`;
  if (p.keyGapS > PROXY_KEY_GAP_S) return `keyframes ${p.keyGapS.toFixed(0)} s apart`;
  return undefined;
}

/**
 * The one kind of proxy: the whole recording at 1080 short edge (never scaled up) with a keyframe every 6 frames,
 * and the recording's own timing: no cut, no lip-sync shift, no grade, so the composition plays the same with or
 * without it and deleting one never breaks anything (docs/architecture.md § Proxies). Made for
 * the recordings `proxyReason` names, for the commands that read proxies (src/commands/pipeline.ts); the full
 * render never reads one. Returns the recording's project path → its proxy's public path, for those it has.
 * `build: false` only reports the current ones.
 */
export function ensureProxies(
  videoPaths: string[],
  projectDir: string,
  outDir: string,
  opts: { build?: boolean } = {},
): Record<string, string> {
  const proxyDir = sharedOutDir(projectDir, outDir, "proxies");

  const manifestPath = path.join(proxyDir, "manifest.json");
  let manifest: Manifest = {};
  if (existsSync(manifestPath)) {
    manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as Manifest;
  }
  // entries for the proxies that came before this kind (sized, shifted, cut: <hash>.mp4, <hash>-2160.mp4…) are
  // dropped, and their files go when the cache is collected
  manifest = Object.fromEntries(Object.entries(manifest).filter(([, e]) => e.proxy.endsWith(PROXY_SUFFIX)));

  const proxyMap: Record<string, string> = {};
  const now = new Date();
  for (const relPath of [...new Set(videoPaths)]) {
    const absPath = path.resolve(projectDir, relPath);
    // a .webm may have alpha, which an mp4 proxy would drop
    if (!isVideoFile(relPath) || path.extname(relPath).toLowerCase() === ".webm" || !existsSync(absPath)) continue;
    const reason = proxyReason(absPath, proxyDir);
    if (!reason) continue;

    const { mtimeMs: mtime, size } = statSync(absPath);
    const entry = manifest[relPath];
    const current = entry?.mtime === mtime && entry.size === size && existsSync(path.join(proxyDir, entry.proxy));
    if (current) {
      // in use: the cache keeps proxies something has touched lately (commands/cache.ts)
      touch(path.join(proxyDir, entry.proxy), now);
      proxyMap[relPath] = toPublicPath(projectDir, path.join(proxyDir, entry.proxy));
      continue;
    }
    if (!opts.build) continue;

    const hash = sourceHash(absPath, proxyDir);
    const proxyFilename = `${hash}${PROXY_SUFFIX}`;
    const proxyAbs = path.join(proxyDir, proxyFilename);
    if (!existsSync(proxyAbs)) {
      const est = estimate(absPath, "proxy");
      console.log(`Proxy: ${relPath} (${reason}) → ${proxyFilename}, once per recording${est ? `: ${est}` : ""}`);
      span(
        "proxy",
        () =>
          execFileSync(
            "ffmpeg",
            [
              ...["-y", "-v", "error", "-stats", "-i", absPath, "-map", "0:v:0", "-map", "0:a?"],
              "-vf",
              `scale='if(gte(iw,ih),-2,min(iw,${PROXY_SHORT_EDGE}))':'if(gte(iw,ih),min(ih,${PROXY_SHORT_EDGE}),-2)'`,
              // passthrough: every frame keeps its time. A camera's variable-rate footage has no fixed rate, and
              // ffmpeg 7 then writes its 25 fps default, dropping one frame in six (the render box, 2026-11-18).
              ...["-fps_mode", "passthrough", "-enc_time_base", "1:90000"],
              // veryfast: 1.7x the default preset's speed for the same size and picture (SSIM 0.9947 against
              // 0.9951 on a 4K take, docs/render-performance.md)
              ...["-g", "6", "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-c:a", "copy"],
              ...["-f", "mp4", `${proxyAbs}.partial`],
            ],
            { stdio: "inherit" },
          ),
        { file: relPath },
      );
      // only a finished transcode takes the cache name: an interrupted one would be a "cache hit" that ends early
      renameSync(`${proxyAbs}.partial`, proxyAbs);
    } else {
      touch(proxyAbs, now);
    }
    manifest[relPath] = { mtime, size, hash, proxy: proxyFilename };
    proxyMap[relPath] = toPublicPath(projectDir, proxyAbs);
  }

  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  return proxyMap;
}

/** How a cut's sound is written; part of its cache name. */
const CUT_AUDIO_FORMAT = "-c:a pcm_s16le";

/**
 * A cut recording's sound as one file: its kept ranges joined, in the cut's order, each with a 5 ms
 * fade at either end so a cut that lands mid-waveform does not click. The renderer plays it from its start as the
 * composition's one audio entry. Pieces of the recording cannot do this: a piece can only begin on an output frame,
 * so every cut would land up to half a frame from where Descript made it (docs/render-performance.md
 * § Reading the recordings).
 *
 * WAV (16-bit PCM, the recording's own rate and channels): lossless, starts on its first sample with no codec
 * priming, and needs no decoder in either Remotion tag. FLAC would be half the size, but decodes through
 * WebCodecs in the browser, and the file is a cache that a minute of 48 kHz mono fills with 5.8 MB.
 *
 * Built into <outDir>/audio, named by the recording's content and the keeps, so it is rebuilt only when either
 * changes. `keeps` are the recording's own times (ms), in the cut's order.
 *
 * null for a recording with no sound (a screen capture, a picture-only export): there is nothing to cut.
 */
export function ensureCutAudio(
  srcRelPath: string,
  keeps: { startMs: number; endMs: number }[],
  projectDir: string,
  outDir: string,
): string | null {
  const absSrc = path.resolve(projectDir, srcRelPath);
  const proxyDir = sharedOutDir(projectDir, outDir, "proxies");
  const dir = sharedOutDir(projectDir, outDir, "audio");
  const key = createHash("md5")
    .update(sourceHash(absSrc, proxyDir))
    .update(JSON.stringify(keeps.map((k) => [k.startMs, k.endMs])))
    .update(CUT_AUDIO_FORMAT)
    .digest("hex");
  const file = path.join(dir, `cut-${key}.wav`);
  if (existsSync(file)) {
    touch(file, new Date());
    return toPublicPath(projectDir, file);
  }
  const audioStreams = execFileSync(
    "ffprobe",
    ["-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", absSrc],
    { encoding: "utf-8" },
  ).trim();
  if (!audioStreams) return null;
  console.log(`CutAudio: building ${srcRelPath} (${keeps.length} keeps)...`);
  const FADE_S = 0.005;
  const parts = keeps.map(({ startMs, endMs }, i) => {
    const s = startMs / 1000;
    const e = endMs / 1000;
    return (
      `[0:a]atrim=start=${s}:end=${e},asetpts=PTS-STARTPTS,` +
      `afade=t=in:d=${FADE_S},afade=t=out:st=${Math.max(0, e - s - FADE_S)}:d=${FADE_S}[a${i}];`
    );
  });
  parts.push(`${keeps.map((_, i) => `[a${i}]`).join("")}concat=n=${keeps.length}:v=0:a=1[outa]`);
  const filterPath = `${file}.filter.txt`;
  writeFileSync(filterPath, parts.join("\n"));
  // -copyts: the keeps are the recording's own times
  execFileSync(
    "ffmpeg",
    [
      ...["-y", "-v", "error", "-copyts", "-i", absSrc, "-/filter_complex", filterPath, "-map", "[outa]"],
      ...CUT_AUDIO_FORMAT.split(" "),
      ...["-f", "wav", `${file}.partial`],
    ],
    { stdio: "inherit" },
  );
  renameSync(`${file}.partial`, file);
  unlinkSync(filterPath);
  return toPublicPath(projectDir, file);
}
