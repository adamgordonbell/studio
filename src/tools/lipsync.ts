// Lip sync: how far a recording's picture is from its voice, measured from the lips, and the record of it.
//
// A camera through a capture card arrives later than a microphone through an audio interface, and a wireless mic
// arrives later than its camera. Neither is drift: it is one steady offset per recording, different for each
// recorder and setup (measured 2026-11-24: desk takes 48–100 ms picture-late, a Pocket take 150 ms picture-early).
// `avsync` cannot see it — that compares a render to its source, and the offset is already in the source.
//
//   scripts/measure-lipsync.py   the measurement (lip release vs the sound's return on p/b/m; no transcript)
//   <video>.sync.json            the reading, beside the recording, naming it by its picture + sound hash
//   src/pipeline.ts              applies it (applyPictureShifts): each piece of the picture starts later in the
//                                recording, handed to the tag as a fraction of a frame; the sound is untouched
//
// The sound is the master clock (words, cues and the Descript cut are all in its time), so the fix moves the
// picture. The source file is never rewritten; `motion lipsync <file> --bake <out>` makes a corrected copy for a
// file that leaves Studio.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pictureSoundHash } from "../lib/cache";
import { venvPython } from "../lib/python";
import { lineJson } from "../sidecars";

export class LipsyncError extends Error {}

export interface LipsyncReading {
  ok: boolean;
  /** why there is no reading (no face, too few lip events, no clear peak) */
  reason?: string;
  /** picture minus sound, ms: positive = the picture is late */
  offsetMs?: number;
  /** lip events in the peak, and its spread */
  events?: number;
  sdMs?: number;
  semMs?: number;
  /** all lip closures paired with a sound onset (the peak is a share of these) */
  pairs?: number;
  /** frames read, frames with no face (or, following the face, not the stretch's face), and whether windows were sampled */
  frames?: number;
  noFace?: number;
  sampled?: boolean;
  /** the same reading over each quarter of the take: they differ when the offset drifts or changes at a cut */
  quarters?: { fromS: number; toS: number; events: number; offsetMs: number | null }[];
  /** fixed: one crop for the whole take; follow: the crop follows the face from stretch to stretch */
  mode?: "fixed" | "follow";
  /** follow: seconds read, seconds with a readable face, and the share */
  coverage?: { readS: number; faceS: number; share: number };
  /** the offset in equal time buckets of about 20 s (2 to 8 of them) */
  buckets?: { fromS: number; toS: number; events: number; offsetMs: number | null }[];
  /** follow: each stretch where the face held still (face = its height as a share of the frame's) */
  segments?: { fromS: number; toS: number; face: number; events: number; offsetMs: number | null }[];
  /** a line through the lip events' offsets against time; no slope when there are too few events to say */
  trend?: { events: number; spanS: number; msPerMin?: number; seMsPerMin?: number; overSpanMs?: number; note: string };
}

/** What a sidecar keeps of a reading: the fields compile reads, and no more. */
const SIDECAR_FIELDS = [
  "ok",
  "reason",
  "frames",
  "noFace",
  "pairs",
  "sampled",
  "offsetMs",
  "events",
  "sdMs",
  "semMs",
  "quarters",
] as const;

interface SyncSidecar {
  video: string;
  hash: string;
  data: LipsyncReading;
}

/** Below this the picture is left alone: the method's own zero is good to about ±10 ms. */
export const APPLY_FROM_MS = 15;
/** Quarters further apart than this are reported: one offset no longer describes the take. */
const DRIFT_MS = 30;

const STUDIO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** `host.mp4` → `host.sync.json`, beside it. */
export function syncSidecarPath(video: string): string {
  const abs = path.resolve(video);
  return path.join(path.dirname(abs), `${path.basename(abs, path.extname(abs))}.sync.json`);
}

/**
 * Run the measurement (about a quarter of the take's length for 4K; a finished video, where the crop follows the
 * face, about half its length). `faces` is a face-bounds file, when one exists. `crop` forces one crop for the
 * whole take or a crop that follows the face; by default it follows only when the face moves between samples.
 */
export function measureLipsync(
  video: string,
  opts: { audio?: string; faces?: string; shiftMs?: number; crop?: "fixed" | "follow" } = {},
): LipsyncReading {
  const args = [path.join(STUDIO_ROOT, "scripts/measure-lipsync.py"), path.resolve(video), "--json"];
  if (opts.crop) args.push("--crop", opts.crop);
  if (opts.audio) args.push("--audio", path.resolve(opts.audio));
  if (opts.faces && existsSync(opts.faces)) args.push("--faces", path.resolve(opts.faces));
  if (opts.shiftMs) args.push("--shift-ms", String(opts.shiftMs));
  let out: string;
  try {
    out = execFileSync(venvPython(STUDIO_ROOT), args, {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"], // MediaPipe logs to stderr on every start
      maxBuffer: 1 << 24,
    });
  } catch (err) {
    throw new LipsyncError(`measure-lipsync.py failed on ${path.basename(video)}: ${(err as Error).message}`);
  }
  const line = out.trim().split("\n").pop() ?? "";
  try {
    return JSON.parse(line) as LipsyncReading;
  } catch {
    throw new LipsyncError(`measure-lipsync.py printed no result for ${path.basename(video)}`);
  }
}

/** The recorded reading for this exact picture + sound, or why there is none. */
export function readSyncSidecar(video: string): { reading?: LipsyncReading; stale?: boolean } {
  const file = syncSidecarPath(video);
  if (!existsSync(file)) return {};
  let side: SyncSidecar;
  try {
    side = JSON.parse(readFileSync(file, "utf-8")) as SyncSidecar;
  } catch {
    return { stale: true };
  }
  if (side.hash !== pictureSoundHash(video)) return { stale: true };
  return { reading: side.data };
}

export function writeSyncSidecar(video: string, reading: LipsyncReading): string {
  const file = syncSidecarPath(video);
  const data = Object.fromEntries(
    SIDECAR_FIELDS.filter((k) => reading[k] !== undefined).map((k) => [k, reading[k]]),
  ) as unknown as LipsyncReading;
  const side: SyncSidecar = { video: path.basename(video), hash: pictureSoundHash(video), data };
  writeFileSync(file, lineJson(side) + "\n");
  return file;
}

/**
 * How far to move a video's picture when it is played, ms (positive = earlier, since the picture was late).
 * 0 with no reading, an unreadable take, or an offset too small to act on. A sidecar for another version of the
 * file is not applied, and said so once.
 */
export function pictureShiftMs(video: string): number {
  if (!existsSync(video)) return 0;
  const { reading, stale } = readSyncSidecar(video);
  if (stale) {
    console.warn(
      `⚠ ${path.basename(syncSidecarPath(video))} is for another version of ${path.basename(video)}: not applied (just motion lipsync <file> --write)`,
    );
    return 0;
  }
  if (!reading?.ok || reading.offsetMs === undefined) return 0;
  const ms = Math.round(reading.offsetMs);
  return Math.abs(ms) >= APPLY_FROM_MS ? ms : 0;
}

/**
 * Where a camera recording's lip sync stands, for compile and `studio status`: measured (and whether compiles move
 * the picture), measured with no reading, for another version of the file, or never measured. A recording is a
 * camera when it has face positions (<video>.faces.json); screen captures have none and are skipped (null).
 */
export function lipsyncState(video: string): { text: string; unmeasured?: boolean } | null {
  const faces = path.join(path.dirname(video), `${path.basename(video, path.extname(video))}.faces.json`);
  if (!existsSync(video) || !existsSync(faces)) return null;
  const { reading, stale } = readSyncSidecar(video);
  if (stale) return { text: "measured for another version of the file: not applied", unmeasured: true };
  if (!reading) return { text: "not measured", unmeasured: true };
  if (!reading.ok || reading.offsetMs === undefined) return { text: `no reading (${reading.reason ?? "unknown"})` };
  const ms = Math.round(reading.offsetMs);
  const said = ms === 0 ? "in sync" : `picture ${Math.abs(ms)} ms ${ms > 0 ? "late" : "early"}`;
  return { text: Math.abs(ms) >= APPLY_FROM_MS ? `${said}, moved by compiles` : `${said}, left as is` };
}

/** The quarters' spread, when it is wide enough that one offset does not describe the take. */
export function driftMs(reading: LipsyncReading): number | null {
  const q = (reading.quarters ?? []).filter((x) => x.offsetMs !== null && x.events >= 5).map((x) => x.offsetMs!);
  if (q.length < 2) return null;
  const spread = Math.max(...q) - Math.min(...q);
  return spread > DRIFT_MS ? Math.round(spread) : null;
}

export function formatReading(name: string, r: LipsyncReading): string {
  if (!r.ok || r.offsetMs === undefined) return `${name}: no reading (${r.reason ?? "unknown"})`;
  const ms = Math.round(r.offsetMs);
  const side = ms > 0 ? "late" : "early";
  const lines = [
    Math.abs(ms) < APPLY_FROM_MS
      ? `${name}: in sync (picture ${Math.abs(ms)} ms ${side}, ±${Math.round(r.semMs ?? 0)} ms, ${r.events} lip events)`
      : `${name}: picture ${Math.abs(ms)} ms ${side} (±${Math.round(r.semMs ?? 0)} ms, ${r.events} lip events)`,
  ];
  if (r.coverage)
    lines.push(
      `  face readable in ${Math.round(r.coverage.faceS)} of ${Math.round(r.coverage.readS)} s ` +
        `(${Math.round(r.coverage.share * 100)}%), ${r.segments?.length ?? 0} stretches where it holds still`,
    );
  const drift = driftMs(r);
  if (drift !== null) {
    lines.push(`  ⚠ it moves ${drift} ms through the take; one offset will not fix all of it:`);
    for (const q of r.quarters ?? [])
      if (q.offsetMs !== null) lines.push(`    ${q.fromS}–${q.toS} s: ${Math.round(q.offsetMs)} ms (${q.events})`);
  } else if (r.mode === "follow" && r.buckets) {
    for (const b of r.buckets)
      lines.push(
        `    ${Math.round(b.fromS)}–${Math.round(b.toS)} s: ` +
          (b.offsetMs === null ? "no lip events" : `${Math.round(b.offsetMs)} ms (${b.events})`),
      );
  }
  if (r.trend) lines.push(`  trend: ${r.trend.note}`);
  return lines.join("\n");
}

/**
 * A copy of `video` with its sound moved by `shiftMs` against the picture (positive = the picture was late, so
 * the sound is delayed to meet it). The picture is copied as it is; the sound is re-encoded with real silence
 * added at the start, or its start trimmed. Offsetting timestamps in the container instead is not kept by every
 * player, and ffmpeg rounded such a shift onto the frame grid (109 ms came out as 133).
 */
export function bakeShift(video: string, shiftMs: number, out: string): void {
  if (path.resolve(video) === path.resolve(out))
    throw new LipsyncError("--bake needs a different file than the source");
  const s = (Math.abs(shiftMs) / 1000).toFixed(3);
  const af = shiftMs > 0 ? `adelay=${Math.abs(shiftMs)}:all=1` : `atrim=start=${s},asetpts=PTS-STARTPTS`;
  execFileSync(
    "ffmpeg",
    ["-v", "error", "-y", "-i", video, "-map", "0:v:0", "-map", "0:a:0", "-c:v", "copy"].concat([
      "-af",
      af,
      "-c:a",
      "aac",
      "-b:a",
      "256k",
      "-movflags",
      "+faststart",
      out,
    ]),
    { stdio: "inherit" },
  );
}
