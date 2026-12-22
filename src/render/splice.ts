// Splicing re-rendered windows into a previous output, frame-exact (docs/deck-spec.md § Range
// renders). The math is pure and in frames at FPS: a range or a set of changed windows becomes frame
// windows, each widens to the old output's keyframes so everything else can be stream-copied, and
// the old output's pieces around the new parts are concatenated. The ffmpeg/ffprobe calls sit at the
// bottom; everything above them can be tested without a video.

import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { FPS } from "../compositor/frames";

/**
 * The AAC bitrate a splice re-encodes the sound at: what both engines encode a render's at (render/remotion.ts,
 * renderer/src/encode.rs), so a spliced output's sound is not a step below a full render's. It was 192k.
 */
export const AUDIO_BITRATE = "320k";

/** [first frame, frame after the last) */
export type FrameWindow = [number, number];

/** Parse a time string: plain seconds (e.g. "275") or m:ss / mm:ss (e.g. "4:35"). */
export function parseTime(s: string): number {
  const mss = /^(\d+):(\d{1,2}(?:\.\d+)?)$/.exec(s);
  if (mss) return parseInt(mss[1], 10) * 60 + parseFloat(mss[2]);
  return parseFloat(s);
}

export class SpliceRangeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SpliceRangeError";
  }
}

export interface ParsedRange {
  /** the window, in frames */
  window: FrameWindow;
  /** the end the range asked for, in frames, when it ran past the video and was clamped */
  clampedFrom?: number;
}

/**
 * `--range s-e` (seconds or m:ss on either side) as a frame window inside a video of `totalFrames`.
 * Throws SpliceRangeError for a malformed range, an end at or before the start, or a start past the
 * end of the video; an end past it is clamped.
 */
export function parseRange(range: string, totalFrames: number, fps = FPS): ParsedRange {
  const match = /^([\d:.]+)-([\d:.]+)$/.exec(range);
  if (!match) throw new SpliceRangeError(`Invalid range '${range}' — use e.g. 30-40 or 4:35-5:00`);
  const start = Math.round(parseTime(match[1]) * fps);
  let end = Math.round(parseTime(match[2]) * fps);
  if (end <= start) throw new SpliceRangeError("End must be greater than start");
  if (start >= totalFrames)
    throw new SpliceRangeError(`Start ${match[1]} is past the end of the video (${(totalFrames / fps).toFixed(1)}s)`);
  let clampedFrom: number | undefined;
  if (end > totalFrames) {
    clampedFrom = end;
    end = totalFrames;
  }
  return { window: [start, end], clampedFrom };
}

/** Millisecond windows (src/changed.ts) as frame windows, floored/ceiled outward and clamped to the video. */
export function msWindowsToFrames(ws: [number, number][], totalFrames: number, fps = FPS): FrameWindow[] {
  return ws.map(([s, e]) => [
    Math.max(0, Math.floor((s / 1000) * fps)),
    Math.min(totalFrames, Math.ceil((e / 1000) * fps)),
  ]);
}

/** Frames as seconds for a message: 45 → "1.5", 30 → "1" */
export const secs = (f: number, fps = FPS): string => (f / fps).toFixed(3).replace(/\.?0+$/, "");

/** "1.5–3s, 10–12.033s" */
export function describeWindows(ws: FrameWindow[], fps = FPS): string {
  return ws.map(([a, b]) => `${secs(a, fps)}–${secs(b, fps)}s`).join(", ");
}

export const frameCount = (ws: FrameWindow[]): number => ws.reduce((n, [a, b]) => n + b - a, 0);

/** Sort windows and merge the ones that touch or overlap. */
export function mergeFrameWindows(ws: FrameWindow[]): FrameWindow[] {
  const out: FrameWindow[] = [];
  for (const [a, b] of [...ws].sort((x, y) => x[0] - y[0])) {
    const last = out.at(-1);
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/**
 * Widen each window out to the old output's keyframes (`keys`, sorted frame numbers): back to the
 * keyframe at or before its start, forward to the one at or after its end (or the end of the video),
 * then merge. Cuts on keyframes are what let the rest of the video be stream-copied.
 */
export function widenToKeyframes(ws: FrameWindow[], keys: number[], totalFrames: number): FrameWindow[] {
  return mergeFrameWindows(
    ws.map(([a, b]) => [keys.filter((k) => k <= a).at(-1) ?? 0, keys.find((k) => k >= b) ?? totalFrames]),
  );
}

/** [first frame, frame after the last, input]: input 0 is the old output, input i + 1 is part i */
export type Piece = [number, number, number];

/** The old output's pieces around the new parts, in order, covering 0..totalFrames. */
export function pieces(parts: FrameWindow[], totalFrames: number): Piece[] {
  const out: Piece[] = [];
  let at = 0;
  for (const [i, [a, b]] of parts.entries()) {
    if (a > at) out.push([at, a, 0]);
    out.push([a, b, i + 1]);
    at = b;
  }
  if (at < totalFrames) out.push([at, totalFrames, 0]);
  return out;
}

/**
 * Audio for the splice: the same pieces, trimmed to the frame and re-encoded (cheap). The new parts'
 * audio runs a few ms past their video, so each is trimmed to its length.
 */
export function spliceAudioFilter(parts: FrameWindow[], totalFrames: number, fps = FPS): string {
  const ps = pieces(parts, totalFrames);
  const filters = ps.map(([a, b, input], k) =>
    input === 0
      ? `[0:a]atrim=start=${a / fps}:end=${b / fps},asetpts=PTS-STARTPTS[a${k}]`
      : `[${input}:a]atrim=duration=${(b - a) / fps},asetpts=PTS-STARTPTS[a${k}]`,
  );
  return [...filters, `${ps.map((_, k) => `[a${k}]`).join("")}concat=n=${ps.length}:v=0:a=1[a]`].join(";\n");
}

/** Video and audio for the one-encode splice: every piece decoded, trimmed by frame and concatenated. */
export function spliceEncodeFilter(parts: FrameWindow[], totalFrames: number, fps = FPS): string {
  const ps = pieces(parts, totalFrames);
  const video = ps.map(([a, b, input], k) =>
    input === 0
      ? `[0:v]trim=start_frame=${a}:end_frame=${b},setpts=PTS-STARTPTS[v${k}]`
      : `[${input}:v]trim=end_frame=${b - a},setpts=PTS-STARTPTS[v${k}]`,
  );
  return [
    ...video,
    `${ps.map((_, k) => `[v${k}]`).join("")}concat=n=${ps.length}:v=1:a=0[v]`,
    spliceAudioFilter(parts, totalFrames, fps),
  ].join(";\n");
}

/**
 * The ffconcat list for the stream-copy splice, and which pieces of the old output have to be cut
 * out first (`cuts`: the piece and the file it is cut to). Each file's duration is stated: the
 * demuxer would otherwise offset the next file by the whole file's length, and a render's audio runs
 * a few ms past its video.
 */
export function spliceConcatList(
  parts: FrameWindow[],
  totalFrames: number,
  middles: string[],
  dir: string,
  fps = FPS,
): { list: string; cuts: { piece: Piece; file: string }[] } {
  const list = ["ffconcat version 1.0"];
  const cuts: { piece: Piece; file: string }[] = [];
  for (const [k, piece] of pieces(parts, totalFrames).entries()) {
    const [a, b, input] = piece;
    const duration = `duration ${(b - a) / fps}`;
    if (input > 0) {
      list.push(`file '${middles[input - 1]}'`, duration);
      continue;
    }
    const file = path.join(dir, `old-${k}.mp4`);
    cuts.push({ piece, file });
    list.push(`file '${file}'`, duration);
  }
  return { list: list.join("\n") + "\n", cuts };
}

/** Frame numbers of keyframes from ffprobe's `packet=pts_time,flags` csv (one packet per line). */
export function keyframesFromPackets(csv: string, fps = FPS): number[] {
  return csv
    .split("\n")
    .filter((l) => l.includes(",K"))
    .map((l) => Math.round(parseFloat(l) * fps))
    .sort((a, b) => a - b);
}

/**
 * Why a video whose packets present at `pts` (seconds, any order) isn't exactly `frames` frames, one
 * every 1/fps s from its first; undefined if it is.
 */
export function cadenceProblem(pts: number[], frames: number, fps = FPS): string | undefined {
  const sorted = [...pts].sort((a, b) => a - b);
  if (sorted.length !== frames) return `came out ${sorted.length} frames, not ${frames}`;
  const off = sorted.findIndex((t, i) => Math.abs(t - sorted[0] - i / fps) > 0.25 / fps);
  return off < 0
    ? undefined
    : `puts frame ${off} at ${sorted[off].toFixed(3)}s, not ${(sorted[0] + off / fps).toFixed(3)}s`;
}

// ---------------------------------------------------------------------------
// ffprobe / ffmpeg
// ---------------------------------------------------------------------------

const probe = (args: string[]) => execFileSync("ffprobe", ["-v", "error", ...args], { encoding: "utf-8" });
const ff = (args: string[]) => execFileSync("ffmpeg", ["-y", "-v", "error", ...args], { stdio: "inherit" });

/** Frame numbers of a video's keyframes (FPS, starting at 0) */
export function keyframes(video: string): number[] {
  return keyframesFromPackets(
    probe(["-select_streams", "v", "-show_entries", "packet=pts_time,flags", "-of", "csv=p=0", video]),
  );
}

/** Everything about a video stream that has to match for its packets to be copied next to another's */
export function streamParams(video: string): string {
  return probe([
    "-select_streams",
    "v",
    "-show_entries",
    "stream=codec_name,profile,level,width,height,pix_fmt,time_base,r_frame_rate,extradata_hash",
    "-show_data_hash",
    "sha256",
    "-of",
    "compact=p=0",
    video,
  ]).trim();
}

/** Why a video isn't exactly `frames` frames, one every 1/FPS s from its first (undefined if it is) */
export function checkCadence(video: string, frames: number): string | undefined {
  // packet timestamps in presentation order: the same as the frames', without decoding
  const pts = probe(["-select_streams", "v", "-show_entries", "packet=pts_time", "-of", "csv=p=0", video])
    .split("\n")
    .filter(Boolean)
    .map((l) => parseFloat(l));
  return cadenceProblem(pts, frames);
}

/**
 * Splice with the video stream-copied. Every cut is on a keyframe, and each piece of the old output
 * is cut out by packet count (`-frames:v` on a copy counts packets in decode order, which with
 * closed GOPs is exactly the frames before the next keyframe), then whole files are concatenated.
 * The concat demuxer's inpoint/outpoint can't do this: outpoint compares decode timestamps, which
 * run two frames behind with B-frames.
 */
export function spliceByCopy(
  prev: string,
  middles: string[],
  parts: FrameWindow[],
  totalFrames: number,
  dir: string,
  output: string,
): void {
  console.log("→ Splicing (video copied, audio re-encoded)...");
  const { list, cuts } = spliceConcatList(parts, totalFrames, middles, dir);
  for (const {
    piece: [a, b],
    file,
  } of cuts) {
    ff([
      ...(a > 0 ? ["-ss", String(a / FPS)] : []),
      "-i",
      prev,
      "-map",
      "0:v",
      "-c",
      "copy",
      "-frames:v",
      String(b - a),
      file,
    ]);
  }
  writeFileSync(path.join(dir, "video.txt"), list);
  writeFileSync(path.join(dir, "audio.txt"), spliceAudioFilter(parts, totalFrames));
  const inputs = middles.flatMap((m) => ["-i", m]);
  ff([
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    path.join(dir, "video.txt"),
    "-map",
    "0:v",
    "-c",
    "copy",
    path.join(dir, "video.mp4"),
  ]);
  ff([
    "-i",
    prev,
    ...inputs,
    // -/<option> reads the option's value from a file (ffmpeg 7+, as src/compiler/proxies.ts uses it); ffmpeg 8
    // dropped -filter_complex_script
    "-/filter_complex",
    path.join(dir, "audio.txt"),
    "-map",
    "[a]",
    "-c:a",
    "aac",
    "-b:a",
    AUDIO_BITRATE,
    path.join(dir, "audio.m4a"),
  ]);
  ff([
    "-i",
    path.join(dir, "video.mp4"),
    "-i",
    path.join(dir, "audio.m4a"),
    "-map",
    "0:v",
    "-map",
    "1:a",
    "-c",
    "copy",
    "-movflags",
    "+faststart",
    output,
  ]);
}

/**
 * Splice by decoding everything and encoding it once, frame-exact. The output is told its frame rate and
 * timescale: the concat filter's output has neither, and x264 then writes a 1/1000000 timebase, a stream one frame
 * short of its sound, and level 6.2 (it sizes the level for the frame rate it was not told), which hardware
 * decoders refuse.
 */
export function spliceByEncode(
  prev: string,
  middles: string[],
  parts: FrameWindow[],
  totalFrames: number,
  dir: string,
  output: string,
): void {
  console.log("→ Splicing (one encode)...");
  writeFileSync(path.join(dir, "filter.txt"), spliceEncodeFilter(parts, totalFrames));
  ff([
    "-i",
    prev,
    ...middles.flatMap((m) => ["-i", m]),
    "-/filter_complex",
    path.join(dir, "filter.txt"),
    "-map",
    "[v]",
    "-map",
    "[a]",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "16",
    "-pix_fmt",
    "yuv420p",
    "-r",
    String(FPS),
    "-video_track_timescale",
    "90000",
    "-c:a",
    "aac",
    "-b:a",
    AUDIO_BITRATE,
    "-movflags",
    "+faststart",
    output,
  ]);
}
