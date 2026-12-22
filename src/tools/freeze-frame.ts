// A freeze card's frame (docs/photo-cards.md § Freeze cards): `photo-card @freeze "…"` is a photo card made from the
// camera's own frame at the cue. At compile, the composition is evaluated at the card's start (plus at=) to find the
// camera's picture there, the one the viewer is looking at: its recording, the frame on screen (srcFrame: lip sync,
// cuts and all), its crop and box, and its grade, look and teeth. That frame is read out of the recording at full
// size into the analysis cache, and the picture's crop and box at the card's start and end are kept for the move.
//
//   <cache>/analysis/<picture hash 16>.freeze.<frame>.png                 the frame, the recording's size
//   <cache>/analysis/<picture hash 16>.freeze.<frame>.matte-<q>.png       the recording's own matte at that frame
//
// The matte: when the recording has a per-frame person matte covering that time (docs/layers.md; any quality,
// best first), its frame is the card's matte, so the cut-out is the one the live picture's layers use. Otherwise
// the card runs the still matte on the frame, as on any photo.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { makeFileAtomic } from "../lib/atomic";
import { FPS, picturesAtFrame, sourcesIn } from "../compositor/evaluate";
import { msToFrame } from "../compositor/frames";
import { matteFrameAt } from "../compositor/matte";
import { probeSource } from "../compositor/probe";
import type { DrawOp, Effect, Sources } from "../compositor/types";
import type { LiveView } from "../compositor/photo-card";
import { isDeckSrc, isDeckVideo } from "../deck/materialize";
import { pictureHash } from "../lib/cache";
import type { Composition, LayerEntry } from "../types/composition";
import { MATTE_QUALITIES, matteIndexFile, readMatteIndex } from "./matte";
import { migrateMattes, storeDir } from "../store";
import { loadMouthTracks } from "./mouth";
import { loadMattes } from "./matte";

export interface FreezeFrame {
  /** the frame (absolute path) */
  file: string;
  /** the recording it came from (as the composition names it), its frame index and time */
  src: string;
  srcFrame: number;
  srcTimeMs: number;
  /** where the camera's picture is at the card's start and at its end */
  live: { in: LiveView; out: LiveView };
  /** the picture's grade, look and teeth (no blur) */
  effects: Effect[];
  /** the recording's own matte at that frame (absolute path), when it has one there */
  matte?: string;
}

const CAMERAS = new Set(["video", "pip"]);

/** A deck is never the camera: its entry file (.md), or the video compile made of it (out/deck-<name>/<name>.mp4),
 *  which is what the composition plays. */
const isDeck = (src: string) => isDeckSrc(src) || isDeckVideo(src);

/** The camera's picture at output frame `frame`: the biggest recording picture on screen, if any. */
export function cameraPictureAt(
  composition: Composition,
  frame: number,
  ctx: { sources: Sources; fps: number } & Parameters<typeof picturesAtFrame>[2],
): DrawOp | undefined {
  return picturesAtFrame(composition, frame, ctx)
    .filter((o) => !o.still && CAMERAS.has(o.component) && !isDeck(o.src) && ctx.sources[o.src])
    .filter((o) => o.dst.w > 0 && o.dst.h > 0)
    .sort((a, b) => b.dst.w * b.dst.h - a.dst.w * a.dst.h)[0];
}

/** The freeze card's frame, read from the recording once (null when no camera is on screen at the card). */
export function ensureFreezeFrame(
  composition: Composition,
  entry: LayerEntry,
  atMs: number,
  o: { projectDir: string; analysisDir: string; log?: (s: string) => void },
): FreezeFrame | null {
  // the frame is evaluated whole, so everything it draws is probed: a deck video (never the camera), and an
  // overlay's or a photo's image on screen at the card
  const sources: Sources = {};
  for (const src of sourcesIn(composition).video) {
    if (isDeckSrc(src) || sources[src]) continue;
    const abs = path.resolve(o.projectDir, src);
    if (existsSync(abs)) sources[src] = probeSource(abs);
  }
  const ctx = {
    sources,
    fps: FPS,
    mattes: loadMattes(composition, o.projectDir),
    mouths: loadMouthTracks(composition, o.projectDir),
  };
  const first = msToFrame(entry.startMs + atMs, FPS);
  const pic = cameraPictureAt(composition, first, ctx);
  if (!pic) return null;
  // the picture after the card, where the exit lands: the same recording, else where the card started
  const after = cameraPictureAt(composition, msToFrame(entry.endMs, FPS), ctx);
  const out = after?.src === pic.src ? after : pic;
  const abs = path.resolve(o.projectDir, pic.src);
  const info = sources[pic.src];
  const hash = pictureHash(abs);
  const stem = path.join(o.analysisDir, `${hash.slice(0, 16)}.freeze.${pic.srcFrame}`);
  mkdirSync(o.analysisDir, { recursive: true });
  const file = `${stem}.png`;
  if (!existsSync(file)) {
    o.log?.(`Photo card: freezing ${path.basename(pic.src)} at frame ${pic.srcFrame}`);
    // an accurate seek to the frame's own timestamp: the first frame at or after it is that frame
    makeFileAtomic(file, (tmp) => {
      execFileSync("ffmpeg", [
        "-v",
        "error",
        "-y",
        "-ss",
        (pic.srcFrame / info.fps).toFixed(6),
        "-i",
        abs,
        "-frames:v",
        "1",
        "-pix_fmt",
        "rgb24",
        tmp,
      ]);
    });
  }
  return {
    file,
    src: pic.src,
    srcFrame: pic.srcFrame,
    srcTimeMs: pic.srcTimeMs,
    live: { in: { crop: pic.crop, dst: pic.dst }, out: { crop: out.crop, dst: out.dst } },
    effects: pic.effects.filter((e) => e.type !== "blur"),
    matte: recordingMatte(o.analysisDir, hash, pic.srcTimeMs, stem, [info.width, info.height]),
  };
}

/** The recording's per-frame person matte at `srcTimeMs`, as a grey PNG at the recording's size, if one covers it. */
function recordingMatte(
  analysisDir: string,
  hash: string,
  srcTimeMs: number,
  stem: string,
  size: [number, number],
): string | undefined {
  migrateMattes(analysisDir, hash);
  for (const q of MATTE_QUALITIES) {
    const store = storeDir(analysisDir, hash);
    const index = readMatteIndex(matteIndexFile(store, q));
    const f = index && matteFrameAt(index, srcTimeMs);
    if (!f) continue;
    const out = `${stem}.matte-${q}.png`;
    if (existsSync(out)) return out;
    makeFileAtomic(out, (tmp) => {
      execFileSync("ffmpeg", [
        "-v",
        "error",
        "-y",
        "-ss",
        (f.timeMs / 1000).toFixed(4),
        "-i",
        // a chunk's file is a name beside its index, in the recording's store
        path.join(store, f.file),
        "-frames:v",
        "1",
        "-vf",
        `scale=${size[0]}:${size[1]}:flags=bicubic,format=gray`,
        tmp,
      ]);
    });
    return out;
  }
  return undefined;
}
