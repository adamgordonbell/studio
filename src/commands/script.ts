// Script tools: normalize, add-cue, avsync, lipsync, grade. They edit or measure against script.md and its outputs.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { TranscriptCaption } from "../compiler/resolve";
import { normalizeScript } from "../normalize";
import { getOutDir } from "../paths";
import { compile } from "../pipeline";
import { clockHundredths } from "../lib/clock";
import { readRenderLock } from "../render/lock";
import { addCues, AddCueError, parseAddCueArgs } from "../tools/add-cue";
import { avsync, AvsyncError, formatReport, inferSourceStart, parseAvsyncArgs, primarySource } from "../tools/avsync";
import {
  bakeShift,
  formatReading,
  LipsyncError,
  measureLipsync,
  pictureShiftMs,
  readSyncSidecar,
  syncSidecarPath,
  writeSyncSidecar,
} from "../tools/lipsync";
import {
  formatGrade,
  GradeUnavailableError,
  gradeSidecarPath,
  measureGrade,
  readGradeSidecar,
  writeGradeSidecar,
} from "../tools/grade";
import { isDeckSrc } from "../deck/materialize";
import type { VideoDeclaration } from "../compiler/ast";
import { parseKeeps } from "../compiler/keeps";
import type { Timeline } from "../types/timeline";
import { resolveExample, UsageError } from "./common";
import { runSync } from "./pipeline";
import { loadScript, recordingKinds, scriptFor, type RecordingKind } from "../project";

export function cmdNormalize(example: string): void {
  const projectDir = resolveExample(example);
  const outDir = getOutDir(projectDir);
  const scriptPath = scriptFor(projectDir);
  const transcriptPath = path.join(outDir, "transcript.json");

  if (!existsSync(scriptPath)) {
    console.error(`✗ Missing ${scriptPath}`);
    process.exit(1);
  }
  if (!existsSync(transcriptPath)) {
    console.error(`✗ Missing ${transcriptPath} — run 'just init ${example}' first`);
    process.exit(1);
  }

  // Sync first (ensure transcript matches current script)
  runSync(scriptPath, transcriptPath);

  const scriptText = readFileSync(scriptPath, "utf-8");
  const transcript = JSON.parse(readFileSync(transcriptPath, "utf-8")) as TranscriptCaption[];

  const result = normalizeScript(scriptText, transcript);

  for (const w of result.warnings) {
    console.warn(`⚠ Line ${w.line}: ${w.reason}`);
  }

  if (result.changed === 0) {
    console.log("→ Nothing to normalize");
    return;
  }

  writeFileSync(scriptPath, result.script);
  console.log(`→ Normalized ${result.changed} action(s) in ${scriptPath}`);

  // Re-compile to verify
  compile(scriptPath);
  console.log("→ Re-compiled successfully after normalize");
}

/** `> [n]: <cue>` on the word spoken at a time (src/tools/add-cue.ts), then re-compile to check it. */
export function cmdAddCue(example: string, args: string[]): void {
  const projectDir = resolveExample(example);
  const scriptPath = scriptFor(projectDir);
  const timelinePath = path.join(getOutDir(projectDir), "timeline.json");
  if (!existsSync(timelinePath)) {
    console.error(`✗ Missing ${timelinePath} — run 'just motion compile ${example}' first`);
    process.exit(1);
  }
  try {
    const { requests } = parseAddCueArgs(args);
    if (requests.length === 0) throw new UsageError();
    const tokens = (JSON.parse(readFileSync(timelinePath, "utf-8")) as Timeline).tokens;
    const { script, placements } = addCues(readFileSync(scriptPath, "utf-8"), tokens, requests);
    writeFileSync(scriptPath, script);
    for (const p of placements) {
      const how = p.marker === "existing" ? "existing anchor" : `${p.marker} added`;
      console.log(
        `→ ${clockHundredths(p.atMs)} ${tokens[p.tokenIdx].text}  line ${p.line}  > [${p.anchor}]: ${p.request.body}  (${how})`,
      );
    }
  } catch (err) {
    if (err instanceof AddCueError) {
      console.error(`✗ ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
  if (readRenderLock(getOutDir(projectDir))) {
    console.log("→ script.md updated; a render holds the lock, so compile it yourself when that finishes");
    return;
  }
  compile(scriptPath);
  console.log("→ Re-compiled successfully after add-cue");
}

/** The render's audio offset from the script's primary video source (src/tools/avsync.ts). */
export function cmdAvsync(args: string[]): void {
  try {
    const opts = parseAvsyncArgs(args);
    if (!opts.example) throw new UsageError();
    const projectDir = resolveExample(opts.example);
    const outDir = getOutDir(projectDir);
    const render = opts.render ?? path.join(outDir, opts.fast ? "output-fast.mp4" : "output.mp4");
    const ast = loadScript(projectDir).ast;
    const source = primarySource(projectDir, ast.videos);
    const report = avsync({
      render,
      source,
      sourceStartSec: opts.sourceStartSec ?? inferSourceStart(render),
      times: opts.times.length > 0 ? opts.times : undefined,
      points: opts.points,
      video: opts.video,
    });
    console.log(`\n${formatReport(report)}\n`);
    if (report.verdict.status !== "in sync") process.exit(1);
  } catch (err) {
    if (err instanceof AvsyncError) {
      console.error(`✗ ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
}

const VIDEO_EXT = /\.(mp4|mov|mkv|webm)$/i;

/**
 * Lip sync of a recording (src/tools/lipsync.ts): how far its picture is from its voice.
 *
 *   motion lipsync <example> [--video <name>] [--write]     each recording of the script (or one)
 *   motion lipsync <file.mp4> [--audio <wav>] [--write] [--bake <out.mp4>]
 *   [--follow | --fixed]   force the crop to follow the face, or one crop for the take (default: follows only
 *                          when the face moves between samples, as in a finished video with a picture-in-picture)
 *
 * --write keeps the reading beside the recording (<video>.sync.json); every compile after that plays the
 * picture moved by it. --bake writes a corrected copy of a file instead (its sound moved, its picture copied),
 * for one that leaves Studio.
 */
export function cmdLipsync(args: string[]): void {
  const flag = (name: string) => {
    const i = args.indexOf(name);
    if (i < 0) return undefined;
    const v = args[i + 1];
    args.splice(i, 2);
    return v;
  };
  const has = (name: string) => {
    const i = args.indexOf(name);
    if (i >= 0) args.splice(i, 1);
    return i >= 0;
  };
  const audio = flag("--audio");
  const bake = flag("--bake");
  const only = flag("--video");
  const shift = flag("--shift-ms");
  const write = has("--write");
  const follow = has("--follow");
  const fixed = has("--fixed");
  if (follow && fixed) throw new UsageError();
  const target = args[0];
  if (!target) throw new UsageError();

  // what to measure: a file as given, or the script's recordings (with the faces the pipeline already found)
  let jobs: { name: string; video: string; faces?: string }[];
  if (VIDEO_EXT.test(target) && existsSync(target)) {
    const abs = path.resolve(target);
    jobs = [{ name: path.basename(abs), video: abs, faces: abs.replace(VIDEO_EXT, ".faces.json") }];
  } else {
    const projectDir = resolveExample(target);
    const outDir = getOutDir(projectDir);
    jobs = loadScript(projectDir)
      .ast.videos.filter((v) => !isDeckSrc(v.src) && (!only || (v.name ?? "default") === only))
      .map((v) => {
        const name = v.name ?? "default";
        const fb = path.join(outDir, name === "default" ? "face-bounds.json" : `face-bounds-${name}.json`);
        return { name: v.src, video: path.resolve(projectDir, v.src), faces: fb };
      });
    if (!jobs.length) {
      console.error(only ? `✗ No recorded VIDEO named ${only}` : "✗ The script has no recorded VIDEO");
      process.exit(1);
    }
    if (audio || bake) {
      console.error("✗ --audio and --bake take a file, not a project");
      process.exit(1);
    }
  }

  try {
    for (const job of jobs) {
      if (!existsSync(job.video)) {
        console.error(`✗ Missing ${job.video}`);
        process.exit(1);
      }
      console.log(`→ measuring ${job.name} (about a quarter of its length for 4K; half for a finished video)...`);
      const reading = measureLipsync(job.video, {
        audio,
        faces: job.faces,
        shiftMs: shift ? parseInt(shift, 10) : undefined,
        crop: follow ? "follow" : fixed ? "fixed" : undefined,
      });
      console.log(formatReading(job.name, reading));
      if (shift) continue; // a test of the measurement, never recorded
      if (write && !audio) {
        const file = writeSyncSidecar(job.video, reading);
        const ms = pictureShiftMs(job.video);
        console.log(
          `  → ${path.relative(process.cwd(), file)}` +
            (ms
              ? `: compiles now play the picture ${Math.abs(ms)} ms ${ms > 0 ? "earlier" : "later"}`
              : ": nothing to move"),
        );
      } else if (!bake && reading.ok) {
        const had = readSyncSidecar(job.video).reading;
        console.log(
          had
            ? `  (${path.basename(syncSidecarPath(job.video))} holds ${Math.round(had.offsetMs ?? 0)} ms; --write replaces it)`
            : "  (not recorded: --write keeps it and compiles apply it)",
        );
      }
      if (bake) {
        if (!reading.ok || reading.offsetMs === undefined) {
          console.error("✗ No reading to bake");
          process.exit(1);
        }
        bakeShift(job.video, Math.round(reading.offsetMs), bake);
        console.log(
          `  → ${bake}: sound moved ${Math.abs(Math.round(reading.offsetMs))} ms to meet the picture (picture copied as it is)`,
        );
      }
    }
  } catch (err) {
    if (err instanceof LipsyncError) {
      console.error(`✗ ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
}

/** Why `motion grade` will not run as asked. */
export class GradeArgsError extends Error {}

/**
 * Which of a project's VIDEOs `motion grade` measures, and which of those --write may record. A screen recording is
 * a VIDEO too and must not be white-balanced. With more than one recorded VIDEO, --write writes the one studio.yaml
 * calls a camera when there is exactly one, and otherwise needs --video to name it (naming a screen forces it).
 * Without --write every one is measured and printed, marked with whether --write would record it.
 */
export function pickGradeVideos(
  videos: VideoDeclaration[],
  only: string | undefined,
  write: boolean,
  kinds: Record<string, RecordingKind> = {},
): { name: string; src: string; edits?: string; kind?: RecordingKind; writable: boolean }[] {
  const recorded = videos
    .filter((v) => !isDeckSrc(v.src))
    .map((v) => ({ name: v.name ?? "default", src: v.src, edits: v.edits, kind: kinds[path.normalize(v.src)] }));
  const list = recorded.map((v) => `${v.name} (${v.src}${v.kind ? `, ${v.kind}` : ""})`).join(", ");
  if (!recorded.length) throw new GradeArgsError("The script has no recorded VIDEO");
  if (only) {
    const picked = recorded.filter((v) => v.name === only);
    if (!picked.length) throw new GradeArgsError(`No recorded VIDEO named ${only}: ${list}`);
    return picked.map((v) => ({ ...v, writable: true }));
  }
  const cameras = recorded.filter((v) => v.kind === "camera");
  const writable = (v: (typeof recorded)[number]) =>
    recorded.length === 1 ? v.kind !== "screen" : cameras.length === 1 && v === cameras[0];
  if (write) {
    const chosen = recorded.filter(writable);
    if (!chosen.length)
      throw new GradeArgsError(
        `--write on a project with more than one VIDEO needs --video <name> (or one VIDEO marked camera in ` +
          `studio.yaml recordings:), so a screen recording is never graded: ${list}`,
      );
    return chosen.map((v) => ({ ...v, writable: true }));
  }
  return recorded.map((v) => ({ ...v, writable: writable(v) }));
}

/**
 * `motion grade <example|file.mp4> [--write] [--at <s>] [--video <name>]`: each recording's white balance and levels
 * (src/tools/grade.ts), printed; --write keeps them in <video>.grade.json, and compiles then play the recording
 * through them. Which VIDEOs --write may record: pickGradeVideos. The frame is inside the VIDEO's cut when it has
 * one (gradeSampleS); --at chooses it.
 */
export function cmdGrade(args: string[]): void {
  const i = args.indexOf("--at");
  const at = i >= 0 ? parseFloat(args.splice(i, 2)[1]) : undefined;
  const v = args.indexOf("--video");
  const only = v >= 0 ? args.splice(v, 2)[1] : undefined;
  const w = args.indexOf("--write");
  if (w >= 0) args.splice(w, 1);
  const write = w >= 0;
  const target = args[0];
  if (!target) throw new UsageError();

  let jobs: {
    name: string;
    video: string;
    writable: boolean;
    flag?: string;
    kind?: RecordingKind;
    keepsMs?: [number, number][];
  }[];
  if (VIDEO_EXT.test(target) && existsSync(target)) {
    jobs = [{ name: path.basename(target), video: path.resolve(target), writable: true }];
  } else {
    const projectDir = resolveExample(target);
    try {
      jobs = pickGradeVideos(loadScript(projectDir).ast.videos, only, write, recordingKinds(projectDir)).map((p) => {
        const edits = p.edits ? path.resolve(projectDir, p.edits) : undefined;
        return {
          name: p.src,
          video: path.resolve(projectDir, p.src),
          writable: p.writable,
          flag: p.name,
          kind: p.kind,
          keepsMs: edits && existsSync(edits) ? parseKeeps(readFileSync(edits, "utf-8")) : undefined,
        };
      });
    } catch (err) {
      if (!(err instanceof GradeArgsError)) throw err;
      console.error(`✗ ${err.message}`);
      process.exit(1);
    }
  }
  for (const job of jobs) {
    if (!existsSync(job.video)) {
      console.error(`✗ Missing ${job.video}`);
      process.exit(1);
    }
    let grade: ReturnType<typeof measureGrade>;
    try {
      grade = measureGrade(job.video, { atS: at, keepsMs: job.keepsMs });
    } catch (err) {
      if (!(err instanceof GradeUnavailableError)) throw err;
      console.log(`⚠ ${job.name}: not graded. ${err.message}`);
      continue;
    }
    console.log(
      formatGrade(job.name, grade) +
        ` (frame at ${grade.atS.toFixed(1)} s${job.keepsMs?.length && at === undefined ? ", inside the cut" : ""})`,
    );
    const had = readGradeSidecar(job.video).grade;
    if (write) {
      console.log(
        `  → ${path.relative(process.cwd(), writeGradeSidecar(job.video, grade))}: compiles now play it graded`,
      );
      if (job.kind === "screen")
        console.log("  (studio.yaml calls it a screen recording: compile does not grade it until that says camera)");
    } else if (!job.writable) {
      console.log(
        `  (would be written by --write --video ${job.flag}${job.kind === "screen" ? "; studio.yaml calls it a screen recording" : ""})`,
      );
    } else {
      console.log(
        had
          ? `  (${path.basename(gradeSidecarPath(job.video))} holds ${formatGrade("", had).slice(2)}; --write replaces it)`
          : "  (would be written by --write; compiles then apply it)",
      );
    }
  }
}
