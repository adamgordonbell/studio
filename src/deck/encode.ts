// From captured frames to the deck's videos. Each segment is encoded once per layer, to a chunk kept beside its
// frames (in the segment cache when there is one), and a video is its chunks joined without re-encoding. So a
// run that re-captured three segments encodes three chunks, not the whole video (hash.ts chunkName).
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { chunkName } from "./hash";
import { behindFrame, overFrame, type Seg } from "./segments";

const execFileP = promisify(execFile);

/**
 * The ffconcat list for the segments' frames: each frame for 1/fps, the last of a segment held to the
 * end of its gap, and the final frame repeated (the demuxer needs it to honour the last duration).
 */
export function concatList(segs: Seg[], fps: number): string {
  const list: string[] = ["ffconcat version 1.0"];
  for (const seg of segs) {
    const n = seg.frames!.length;
    for (const [f, file] of seg.frames!.entries())
      list.push(`file '${file}'`, `duration ${((f === n - 1 ? seg.cap - f : 1) / fps).toFixed(6)}`);
  }
  const lastFile = list.filter((l) => l.startsWith("file")).at(-1)!;
  list.push(lastFile);
  return list.join("\n") + "\n";
}

/** One of a deck's videos: the slide (mp4), or its over content alone with alpha (webm). */
export interface Layer {
  video: string;
  ext: string;
  /** a segment frame's picture for this layer */
  frame: (f: string) => string;
  encode: string[];
  mux: string[];
}

/** The videos a deck render writes: `out`, `overOut` when the deck has over content, and `behindOut` (its behind
 *  content, encoded as the over pass is) when it has some. */
export function videoLayers(out: string, overOut: string, fps: number, withOver: boolean, behindOut?: string): Layer[] {
  // keyframe every 6 frames, like Studio's proxies, so Remotion can seek it without a proxy
  const base: Layer = {
    video: out,
    ext: "mp4",
    frame: (f: string) => f,
    // no B-frames: every chunk then starts at time 0 on a keyframe, so chunks join without re-encoding
    encode: ["-vf", `fps=${fps},format=yuv420p`, "-c:v", "libx264", "-crf", "16", "-preset", "veryfast"].concat([
      "-g",
      "6",
      "-bf",
      "0",
    ]),
    // index at the front: with it at the end, the preview stalls when the deck first comes on screen
    mux: ["-movflags", "+faststart"],
  };
  // VP9 with alpha: a pass that shows one kind of content alone on a transparent page (over, behind)
  const alpha = (video: string, frame: (f: string) => string, ext = "webm"): Layer => ({
    video,
    // the ext names the segment's chunk too, so each alpha pass keeps its own
    ext,
    frame,
    // VP9 with alpha, which Remotion's <Video> draws with its alpha (as the kit graphics' overlays)
    encode: [
      "-vf",
      // bt709, and tagged as such: Remotion reads it as bt709, and untagged frames came out with shifted colours
      `fps=${fps},scale=out_color_matrix=bt709,format=yuva420p`,
      "-c:v",
      "libvpx-vp9",
      "-pix_fmt",
      "yuva420p",
      "-b:v",
      "0",
      "-crf",
      "24",
      ...["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709"],
    ].concat(["-deadline", "realtime", "-cpu-used", "8", "-row-mt", "1", "-auto-alt-ref", "0", "-g", "6"]),
    mux: ["-metadata:s:v:0", "alpha_mode=1"],
  });
  const layers = [
    base,
    ...(withOver ? [alpha(overOut, overFrame)] : []),
    ...(behindOut ? [alpha(behindOut, behindFrame, "behind.webm")] : []),
  ];
  return layers;
}

/**
 * Encodes chunks, a few ffmpegs at a time, each once. The capture starts a segment's chunks as soon as it has
 * its frames, so most of the encoding is done by the time the capture ends (Remotion does the same with one
 * ffmpeg it feeds frames as they render; ours are per segment, so they can be kept).
 */
export function chunkEncoder(fps: number) {
  const chunkJobs = new Map<string, Promise<string>>();
  let encoded = 0;
  let encoding = 0;
  const waiting: (() => void)[] = [];
  const encodeSlots = Math.max(2, Math.floor(os.availableParallelism() / 3));
  const encodeChunk = (seg: Seg, layer: Layer): Promise<string> => {
    const sdir = path.dirname(seg.frames![0]);
    const chunk = path.join(sdir, chunkName(seg.frames!.length, seg.cap, layer.ext));
    let job = chunkJobs.get(chunk);
    if (!job) {
      job = (async () => {
        if (fs.existsSync(chunk)) return chunk;
        if (encoding >= encodeSlots) await new Promise<void>((r) => waiting.push(r));
        else encoding++;
        try {
          // named after its chunk, like tmp: two chunks of one segment with the same length (a state the script
          // comes back to, held for the same time but captured to a different frame) run at once
          const list = `${chunk}.${process.pid}.txt`;
          const tmp = `${chunk}.partial-${process.pid}.${layer.ext}`;
          fs.writeFileSync(list, concatList([{ ...seg, frames: seg.frames!.map(layer.frame) }], fps));
          await execFileP(
            "ffmpeg",
            ["-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", list]
              .concat(layer.encode)
              .concat(["-frames:v", String(seg.cap), tmp]),
          );
          fs.rmSync(list);
          fs.renameSync(tmp, chunk);
          encoded++;
        } finally {
          // hand the slot straight to the next in line, or give it back
          const next = waiting.shift();
          if (next) next();
          else encoding--;
        }
        return chunk;
      })();
      chunkJobs.set(chunk, job);
    }
    return job;
  };
  /** Before a segment's folder is replaced (a state captured again, by another worker or to a longer gap): wait
   *  for the chunks being encoded from it and forget them, so none reads frames or writes files into a folder that
   *  is going away, and none is handed out later for a file that went with it. */
  const release = async (dir: string): Promise<void> => {
    const mine = [...chunkJobs].filter(([chunk]) => path.dirname(chunk) === dir);
    await Promise.allSettled(mine.map(([, job]) => job));
    for (const [chunk] of mine) chunkJobs.delete(chunk);
  };
  return { encodeChunk, release, encoded: () => encoded };
}

/** Join a layer's chunks into its video, `durationMs` long, renamed into place. */
export function joinChunks(layer: Layer, chunks: string[], dir: string, durationMs: number): void {
  const list = path.join(dir, `list-${layer.ext}.txt`);
  const partial = `${layer.video}.partial-${process.pid}.${layer.ext}`;
  fs.writeFileSync(list, "ffconcat version 1.0\n" + chunks.map((c) => `file '${c}'\n`).join(""));
  execFileSync(
    "ffmpeg",
    ["-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", list]
      .concat(["-t", String(durationMs / 1000), "-c", "copy"])
      .concat(layer.mux, [partial]),
    { stdio: "inherit" },
  );
  // Renamed into place, never written through: two renders racing (the preview's watcher and a
  // compile) or a hard link to the old file left it half overwritten.
  fs.renameSync(partial, layer.video);
}
