// motion pacing: where nothing happens on screen for a while — slow spots that could use a graphic,
// a camera switch or a sync point.
//
// Two signals:
//   - events, from the composition (exact): shot and graphic starts, camera switches, PiP changes,
//     list reveals, graphic beats, shot sync points.
//   - motion, from the last render's pixels (if there is one): frame-to-frame change, which sees
//     movement inside a clip (a pointer, a scroll) that the composition can't.
// A stretch is quiet when it has no event for --gap seconds AND (with a render) little motion.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Composition } from "../types/composition";
import type { Timeline } from "../types/timeline";
import { ensurePipeline } from "./pipeline";

const clock = (ms: number) => `${Math.floor(ms / 60000)}:${((ms % 60000) / 1000).toFixed(1).padStart(4, "0")}`;

/** Every moment the picture changes by design, in composition ms, sorted and deduplicated. */
export function compositionEvents(composition: Composition): number[] {
  const at: number[] = [];
  for (const layer of composition.layers) {
    if (layer.name === "audio") continue;
    for (const e of layer.entries) {
      at.push(e.startMs);
      const p = e.props as Record<string, unknown>;
      // shot sync points and graphic beats are relative to the entry
      for (const s of (p.sync as { atMs: number }[] | undefined) ?? []) at.push(e.startMs + s.atMs);
      for (const b of (p.marks as number[] | undefined) ?? []) at.push(e.startMs + b);
      for (const it of (p.items as { revealMs?: number }[] | undefined) ?? [])
        if (typeof it.revealMs === "number") at.push(it.revealMs);
    }
  }
  const sorted = at.filter((t) => t >= 0 && t <= composition.durationMs).sort((a, b) => a - b);
  return sorted.filter((t, i) => i === 0 || t - sorted[i - 1] > 50);
}

/** Mean absolute frame difference (0–255) per sample, sampled at `fps`, from a video. */
function motionTrack(video: string, fps = 4): number[] {
  const w = 96;
  const h = 54;
  const raw = execFileSync(
    "ffmpeg",
    ["-v", "error", "-i", video, "-vf", `fps=${fps},scale=${w}:${h},format=gray`, "-f", "rawvideo", "-"],
    { maxBuffer: 1 << 30 },
  );
  const size = w * h;
  const n = Math.floor(raw.length / size);
  const out: number[] = [0];
  for (let f = 1; f < n; f++) {
    let sum = 0;
    for (let i = 0; i < size; i++) sum += Math.abs(raw[f * size + i] - raw[(f - 1) * size + i]);
    out.push(sum / size);
  }
  return out;
}

export interface QuietStretch {
  startMs: number;
  endMs: number;
}

/** Gaps between events longer than gapMs; with motion, split out the parts that move. */
export function quietStretches(
  events: number[],
  durationMs: number,
  gapMs: number,
  motion?: { fps: number; values: number[]; threshold: number },
): QuietStretch[] {
  const bounds = [0, ...events, durationMs];
  const out: QuietStretch[] = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const a = bounds[i];
    const b = bounds[i + 1];
    if (b - a < gapMs) continue;
    if (!motion) {
      out.push({ startMs: a, endMs: b });
      continue;
    }
    // within the gap, only the runs that stay still for gapMs count
    const step = 1000 / motion.fps;
    let runStart: number | undefined;
    for (let t = a; t <= b; t += step) {
      const v = motion.values[Math.round(t / step)] ?? 0;
      const still = v < motion.threshold && t < b;
      if (still && runStart === undefined) runStart = t;
      if (!still && runStart !== undefined) {
        if (t - runStart >= gapMs) out.push({ startMs: runStart, endMs: t });
        runStart = undefined;
      }
    }
    if (runStart !== undefined && b - runStart >= gapMs) out.push({ startMs: runStart, endMs: b });
  }
  return out;
}

export function cmdPacing(example: string, opts: { gapSec: number; noRender: boolean }): void {
  const { projectDir, outDir, timelinePath } = ensurePipeline(example);
  const composition = JSON.parse(readFileSync(timelinePath, "utf-8")) as Composition;
  const timeline = JSON.parse(readFileSync(path.join(outDir, "timeline.json"), "utf-8")) as Timeline;
  const events = compositionEvents(composition);
  const gapMs = opts.gapSec * 1000;

  // the newest render, if any, for the pixel signal (it must match this composition's length)
  const renders = [path.join(projectDir, "out/latest.mp4"), path.join(projectDir, "out/latest-fast.mp4")]
    .filter(existsSync)
    .sort(
      (x, y) =>
        Number(execFileSync("stat", ["-f", "%m", y], { encoding: "utf-8" })) -
        Number(execFileSync("stat", ["-f", "%m", x], { encoding: "utf-8" })),
    );
  let motion: { fps: number; values: number[]; threshold: number } | undefined;
  let renderNote = "events only (no render)";
  if (!opts.noRender && renders[0]) {
    const lenMs =
      Number(
        execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", renders[0]], {
          encoding: "utf-8",
        }),
      ) * 1000;
    if (Math.abs(lenMs - composition.durationMs) < 500) {
      motion = { fps: 4, values: motionTrack(renders[0]), threshold: 1.0 };
      renderNote = `events + motion from ${path.relative(projectDir, renders[0])}`;
    } else {
      renderNote = `events only (${path.relative(projectDir, renders[0])} is ${clock(lenMs)}, the composition ${clock(composition.durationMs)}: re-render for motion)`;
    }
  }

  const quiet = quietStretches(events, composition.durationMs, gapMs, motion);
  const intervals = events.slice(1).map((t, i) => t - events[i]);
  const median = intervals.length ? [...intervals].sort((a, b) => a - b)[Math.floor(intervals.length / 2)] : 0;
  console.log(
    `\n  Pacing: ${events.length} visual events in ${clock(composition.durationMs)} ` +
      `(one every ${(composition.durationMs / Math.max(1, events.length) / 1000).toFixed(1)}s on average, median gap ${(median / 1000).toFixed(1)}s)`,
  );
  console.log(`  ${renderNote}; quiet = nothing for ${opts.gapSec}s+\n`);
  if (quiet.length === 0) {
    console.log("  No quiet stretches.");
    return;
  }
  for (const q of quiet) {
    const words = timeline.tokens
      .filter((t) => t.startMs >= q.startMs && t.startMs < q.endMs)
      .map((t) => t.text)
      .join(" ");
    const onScreen = composition.layers
      .filter((l) => l.name !== "audio")
      .flatMap((l) =>
        l.entries.filter((e) => e.startMs <= q.startMs + 1 && q.startMs < e.endMs).map((e) => ({ l: l.name, e })),
      )
      .map(({ l, e }) => {
        const src = (e.props as Record<string, unknown>).src;
        return typeof src === "string" ? `${l}:${path.basename(src)}` : `${l}:${e.component}`;
      });
    console.log(
      `  ${clock(q.startMs)}–${clock(q.endMs)}  ${((q.endMs - q.startMs) / 1000).toFixed(1)}s  [${onScreen.join(", ")}]`,
    );
    if (words) console.log(`      "${words.length > 160 ? words.slice(0, 157) + "…" : words}"`);
  }
  console.log("");
}
