// Grade: a recording's white balance and levels, measured once, kept beside it, applied by the renderer.
//
// The grade is the `lightgrade` curve (src/tools/helpers/lightgrade), one straight line per colour channel: grey-world
// gains over the neutral parts of the frame, then levels from the luma percentiles. `prep whiten` used to bake it
// into a re-encoded copy; here it is a few numbers, so the picture is never re-encoded for colour and the grade can
// change without a new file.
//
//   lightgrade filter <png>      the measurement, on one frame: a quarter of the way into the cut's kept time
//                                (25% into the file when it has no cut, as grade-whiten.py samples it)
//   <video>.grade.json           the numbers, beside the recording, naming it by its picture hash
//   src/pipeline.ts applyGrades  stamps them on every entry that plays the recording
//   src/renderer/grade.tsx       the SVG filter SrcVideo applies, on the recording or its proxy alike
//
// A recording studio.yaml calls a `camera` (src/project.ts recordingKinds) is measured by compile itself when it has
// no current sidecar; a `screen` is never graded; one with no kind gets only what a sidecar says (gradeAction).
//
// Teeth whitening is drawn at render (src/effects.ts). A recording graded by the retired `prep whiten` has no sidecar,
// and its take record (picture.grade cut|full) keeps compile from grading it again.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pictureHash } from "../lib/cache";
import { lineJson } from "../sidecars";
import type { Grade } from "../renderer/grade";
import type { RecordingKind } from "../project";
import { readTake } from "../take";
import { venvPython } from "../lib/python";

const STUDIO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export interface GradeReading extends Grade {
  /** seconds into the recording of the frame it was measured on */
  atS: number;
}

interface GradeSidecar {
  video: string;
  hash: string;
  data: GradeReading;
}

/** `host.mp4` → `host.grade.json`, beside it. */
export function gradeSidecarPath(video: string): string {
  const abs = path.resolve(video);
  return path.join(path.dirname(abs), `${path.basename(abs, path.extname(abs))}.grade.json`);
}

/**
 * lightgrade's filter (`lutrgb=r=clip((val*G-B)*S+6\,0\,255):g=…:b=…`) back to its numbers. It prints them rounded
 * (gain and scale to 4 places, black to 2), the numbers the retired grade-whiten.py applied.
 */
export function parseLightgradeFilter(filter: string): Grade {
  const ch = [...filter.matchAll(/val\*([\d.]+)-(-?[\d.]+)\)\*([\d.]+)\+6/g)];
  if (ch.length !== 3) throw new Error(`lightgrade: unexpected filter ${filter}`);
  const [r, g, b] = ch.map((m) => ({ gain: Number(m[1]), black: Number(m[2]), scale: Number(m[3]) }));
  return { gain: [r.gain, g.gain, b.gain], black: r.black, scale: r.scale };
}

/** The ffmpeg filter for a grade: what the retired grade-whiten.py applied, for comparing against the renderer. */
export function lutrgbFilter(g: Grade): string {
  const ch = g.gain.map((gn) => `clip((val*${gn}-${g.black})*${g.scale}+6\\,0\\,255)`);
  return `lutrgb=r=${ch[0]}:g=${ch[1]}:b=${ch[2]}`;
}

/**
 * Where to sample the grade, s into the recording: a quarter of the way through the kept time, mapped back to the
 * recording (`keepsMs` in the cut's order), so the frame is one the video shows; a quarter of the way into the file
 * when there is no cut. 25% of a 20-minute take can be minutes before a cut that keeps only its last part.
 */
export function gradeSampleS(durS: number, keepsMs?: [number, number][], share = 0.25): number {
  const keeps = (keepsMs ?? []).filter(([a, b]) => b > a);
  const total = keeps.reduce((n, [a, b]) => n + b - a, 0);
  if (!total) return durS * share;
  let left = total * share;
  for (const [a, b] of keeps) {
    if (left < b - a) return (a + left) / 1000;
    left -= b - a;
  }
  return keeps[keeps.length - 1][1] / 1000;
}

/** Where else to sample when a frame will not do, in order: shares of the kept time (gradeSampleS). */
const SAMPLE_SHARES = [0.25, 0.5, 0.75, 0.1, 0.9, 0.4, 0.6];

/** A frame this dark (8-bit luma, mean and brightest) is black: nothing to balance (lightgrade reads NaN gains). */
const BLACK_MEAN = 24;
const BLACK_MAX = 40;

/** Whether the frame at `atS` of `video` is black (a `prep headroom --keep` file is black outside its cut). */
function blackFrame(video: string, atS: number): boolean {
  const raw = execFileSync(
    "ffmpeg",
    [
      ...["-v", "error", "-ss", String(atS), "-i", video, "-frames:v", "1"],
      ...["-vf", "scale=64:36,format=gray", "-f", "rawvideo", "-"],
    ],
    { maxBuffer: 1 << 20 },
  );
  if (!raw.length) return true;
  let sum = 0;
  let max = 0;
  for (const v of raw) {
    sum += v;
    if (v > max) max = v;
  }
  return sum / raw.length < BLACK_MEAN && max < BLACK_MAX;
}

const finiteGrade = (g: Grade): boolean => [...g.gain, g.black, g.scale].every((v) => Number.isFinite(v));

/**
 * Measure a recording's grade from one frame, `atS` in. Without `atS`, a quarter of the way through the kept time
 * (gradeSampleS: inside the cut when it has one), and failing that further shares of it: a black frame, or one
 * lightgrade cannot read (NaN gains), is passed over for the next.
 */
export function measureGrade(video: string, opts: { atS?: number; keepsMs?: [number, number][] } = {}): GradeReading {
  const dur = parseFloat(
    execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", video], {
      encoding: "utf-8",
    }),
  );
  const times =
    opts.atS !== undefined ? [opts.atS] : [...new Set(SAMPLE_SHARES.map((k) => gradeSampleS(dur, opts.keepsMs, k)))];
  const tool = lightgradeCommand();
  if (!tool) throw new GradeUnavailableError();
  const dir = mkdtempSync(path.join(os.tmpdir(), "grade-"));
  try {
    const png = path.join(dir, "f.png");
    for (const at of times) {
      if (blackFrame(video, at)) continue;
      execFileSync("ffmpeg", ["-v", "error", "-y", "-ss", String(at), "-i", video, "-frames:v", "1", png]);
      const filter = execFileSync(tool[0], [...tool.slice(1), "filter", png], { encoding: "utf-8" }).trim();
      let g: Grade;
      try {
        g = parseLightgradeFilter(filter);
      } catch {
        continue;
      }
      if (finiteGrade(g)) return { ...g, atS: +at.toFixed(3) };
    }
    const where = times.map((t) => `${t.toFixed(1)} s`).join(", ");
    throw new Error(
      `grade: no frame of ${path.basename(video)} to measure (black or unreadable at ${where}); ` +
        "give one with `studio grade --at <s>`, or grade=off on its VIDEO line",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Thrown by measureGrade when nothing here can run lightgrade: grading is optional, so callers skip it. */
export class GradeUnavailableError extends Error {
  constructor() {
    super(
      "lightgrade cannot run here: it needs uv on the PATH, or Studio's .venv (pip install -r requirements.txt); " +
        "STUDIO_LIGHTGRADE names another copy",
    );
    this.name = "GradeUnavailableError";
  }
}

const onPath = (name: string, env: NodeJS.ProcessEnv): string | undefined =>
  (env.PATH ?? "")
    .split(path.delimiter)
    .map((dir) => path.join(dir, name))
    .find((p) => existsSync(p));

/**
 * How to run lightgrade, or null when nothing here can: STUDIO_LIGHTGRADE if set; else the copy in the repo
 * (src/tools/helpers/lightgrade), by itself when uv is installed (it is a uv script) and with Studio's .venv Python (src/lib/python.ts)
 * otherwise; else a `lightgrade` on the PATH.
 */
export function lightgradeCommand(env: NodeJS.ProcessEnv = process.env): string[] | null {
  if (env.STUDIO_LIGHTGRADE) return [env.STUDIO_LIGHTGRADE];
  const script = path.join(STUDIO_ROOT, "src/tools/helpers", "lightgrade");
  if (existsSync(script)) {
    if (onPath("uv", env)) return [script];
    try {
      return [venvPython(STUDIO_ROOT), script];
    } catch {
      // no venv here or in the main checkout: a lightgrade on the PATH, below
    }
  }
  const found = onPath("lightgrade", env);
  return found ? [found] : null;
}

/** The recorded grade for this exact picture, or why there is none. */
export function readGradeSidecar(video: string): { grade?: GradeReading; stale?: boolean } {
  const file = gradeSidecarPath(video);
  if (!existsSync(file)) return {};
  let side: GradeSidecar;
  try {
    side = JSON.parse(readFileSync(file, "utf-8")) as GradeSidecar;
  } catch {
    return { stale: true };
  }
  if (side.hash !== pictureHash(video)) return { stale: true };
  return { grade: side.data };
}

export function writeGradeSidecar(video: string, grade: GradeReading): string {
  const file = gradeSidecarPath(video);
  const side: GradeSidecar = { video: path.basename(video), hash: pictureHash(video), data: grade };
  writeFileSync(file, lineJson(side) + "\n");
  return file;
}

/**
 * The grade a compile stamps for a recording: none without a sidecar (the picture plays as it is), and none for a
 * sidecar made on another version of the file, said so once.
 */
export function gradeFor(video: string): Grade | undefined {
  if (!existsSync(video)) return undefined;
  const { grade, stale } = readGradeSidecar(video);
  if (stale) {
    console.warn(
      `⚠ ${path.basename(gradeSidecarPath(video))} is for another version of ${path.basename(video)}: not applied (just motion grade <file> --write)`,
    );
    return undefined;
  }
  if (!grade) return undefined;
  const { gain, black, scale } = grade;
  return { gain, black, scale };
}

export function formatGrade(name: string, g: Grade): string {
  return (
    `${name}: gains r ${g.gain[0].toFixed(3)} g ${g.gain[1].toFixed(3)} b ${g.gain[2].toFixed(3)}, ` +
    `black ${g.black.toFixed(1)}, scale ${g.scale.toFixed(3)}`
  );
}

/**
 * What compile does with a recording's grade:
 *   none      play it as it is
 *   use       the sidecar's grade
 *   measure   measure it now, keep the sidecar, and use that
 * `grade=off` on its VIDEO line, or kind `screen`, is none. A `camera` already graded into its file (its take record
 * says picture.grade cut or full: `prep whiten`) is none; any other camera without a current sidecar is measured.
 * With no kind, only a current sidecar grades it, as before kinds existed.
 */
export function gradeAction(o: {
  kind?: RecordingKind;
  off?: boolean;
  baked?: boolean;
  sidecar: "current" | "stale" | "none";
}): "none" | "use" | "measure" {
  if (o.off || o.kind === "screen") return "none";
  if (o.kind === "camera") return o.baked ? "none" : o.sidecar === "current" ? "use" : "measure";
  return o.sidecar === "current" ? "use" : "none";
}

/**
 * Whether a recording's take record says its picture was graded into the file (`prep whiten`: picture.grade cut or
 * full, for picture.file). The record is the project.yaml beside its cut, or in the recording's own folder.
 */
export function gradedByTake(video: string, dirs: string[]): boolean {
  for (const dir of new Set(dirs)) {
    const pic = readTake(dir)?.picture;
    if (
      pic?.file &&
      path.resolve(dir, pic.file) === path.resolve(video) &&
      (pic.grade === "cut" || pic.grade === "full")
    )
      return true;
  }
  return false;
}

/**
 * The grade compile stamps for a recording (gradeAction), measuring and keeping it when it is a camera with none.
 * `name` is how the lines it prints call it.
 */
export function compileGrade(
  video: string,
  o: { name: string; kind?: RecordingKind; off?: boolean; baked?: boolean; keepsMs?: [number, number][] },
): Grade | undefined {
  if (!existsSync(video)) return undefined;
  if (!o.kind) return o.off ? undefined : gradeFor(video); // as before kinds: the sidecar only, stale one warned
  const { grade, stale } = readGradeSidecar(video);
  const action = gradeAction({ ...o, sidecar: grade ? "current" : stale ? "stale" : "none" });
  if (action === "none") return undefined;
  if (action === "use") return { gain: grade!.gain, black: grade!.black, scale: grade!.scale };
  if (stale) console.log(`Grade: ${path.basename(video)} changed since its grade was measured: measuring again`);
  let g: GradeReading;
  try {
    g = measureGrade(video, { keepsMs: o.keepsMs });
  } catch (err) {
    if (!(err instanceof GradeUnavailableError)) throw err;
    console.log(`Grade: ${o.name} is not graded: ${err.message}`);
    return undefined;
  }
  writeGradeSidecar(video, g);
  console.log(`Grade: measured ${o.name} (${o.kind}) ${formatGrade("", g).slice(2)}, frame at ${g.atS.toFixed(1)} s`);
  return { gain: g.gain, black: g.black, scale: g.scale };
}

/**
 * Whether a recording's take record says teeth whitening was baked into its file (`prep whiten`: picture.whiten
 * a strength, for picture.file). The teeth effect (docs/effects.md) is then not applied again on top.
 */
export function whitenedByTake(video: string, dirs: string[]): string | undefined {
  for (const dir of new Set(dirs)) {
    const pic = readTake(dir)?.picture;
    if (pic?.file && path.resolve(dir, pic.file) === path.resolve(video) && pic.whiten && pic.whiten !== "off")
      return pic.whiten;
  }
  return undefined;
}
