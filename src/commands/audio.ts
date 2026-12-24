// `studio audio [script]`: enhance a take's sound and put it into the recording.
//
// For each take of the script (the folder of its `edits=` cut, with a `take:` record naming the source):
//   1. the recording's own sound is written once to audio/<source name>.wav, and kept: it is the original
//   2. Auphonic enhances it (src/tools/helpers/auphonic-enhance, the settings picked by ear for video: no Studio Voice, light
//      clean-up, a soft compressor, -16 LUFS) → audio/<source name>_enhanced.auph.wav, sample-exact against 1
//   3. that sound replaces the audio in the file the scripts play (the take's picture file, else the source
//      itself): the picture is copied untouched, only the sound track changes
//   4. project.yaml's take: records it (audio: file, by, in)
//
// A take whose record already has audio: is left alone, so the sound is never enhanced twice; and once
// audio/<name>.wav exists it is never taken from the video again (the video may carry the enhanced sound by
// then). --rerun enhances again from that original. --enhanced <file> uses a file already made instead of
// calling Auphonic (which bills its input minutes). --dry-run says what would happen and changes nothing.
//
// Auphonic is optional: without AUPHONIC_API_KEY (src/env.ts, .env.example) or uv to run the tool, a take is
// left as it is with a notice, and --enhanced <file> still works. STUDIO_AUPHONIC_ENHANCE names another tool
// that takes the same arguments.
//
// Proxies are not touched: they are built from the file in 3, so the next compile picks the new sound up.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { videoHash } from "../lib/cache";
import { currentScript } from "../project";
import { readTake, withTake, type TakeRecord } from "../take";
import { callerPath, resolveExample } from "./common";
import { takesOf } from "./status";

/** The settings for video, picked by ear (gentler than a podcast's): what `by: auphonic gentle` means. */
export const AUPHONIC_GENTLE = [
  ...["--loudness-target", "-16", "--no-studiovoice", "--denoise-amount", "12", "--deverb-amount", "6"],
  ...["--compressor", "soft", "--leveler-strength", "30"],
];

const STUDIO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * Why Auphonic cannot be used here, or null: it needs AUPHONIC_API_KEY, and uv to run src/tools/helpers/auphonic-enhance
 * (STUDIO_AUPHONIC_ENHANCE names another tool with the same arguments, which then has to run by itself).
 */
export function auphonicProblem(env: NodeJS.ProcessEnv = process.env): string | null {
  if (!env.AUPHONIC_API_KEY)
    return "AUPHONIC_API_KEY is not set (the environment, ~/.config/studio/.env or the project's .env; .env.example)";
  if (env.STUDIO_AUPHONIC_ENHANCE) return null;
  const hasUv = (env.PATH ?? "").split(path.delimiter).some((dir) => existsSync(path.join(dir, "uv")));
  return hasUv
    ? null
    : "uv is not installed (src/tools/helpers/auphonic-enhance runs with it: https://docs.astral.sh/uv/)";
}

function auphonicTool(env: NodeJS.ProcessEnv = process.env): string {
  if (env.STUDIO_AUPHONIC_ENHANCE) return env.STUDIO_AUPHONIC_ENHANCE;
  return path.join(STUDIO_ROOT, "src/tools/helpers", "auphonic-enhance");
}

const seconds = (file: string, stream: string): number =>
  parseFloat(
    execFileSync(
      "ffprobe",
      ["-v", "error", "-select_streams", stream, "-show_entries", "stream=duration", "-of", "csv=p=0", file],
      { encoding: "utf-8" },
    ),
  );

/** What `studio audio` will do to one take, decided from its record and the files there. */
export interface AudioPlan {
  /** why nothing is to be done, when nothing is */
  skip?: string;
  source: string;
  /** the file whose sound track is replaced */
  target: string;
  original: string;
  enhanced: string;
  extract: boolean;
}

export function planAudio(
  dir: string,
  take: TakeRecord | null,
  opts: { rerun?: boolean; enhanced?: string },
): AudioPlan {
  const none = { source: "", target: "", original: "", enhanced: "", extract: false };
  if (!take?.source) return { ...none, skip: "no take: record naming the source (project.yaml)" };
  const source = path.resolve(dir, take.source);
  const target = take.picture?.file ? path.resolve(dir, take.picture.file) : source;
  const stem = path.basename(source).replace(/\.[^.]+$/, "");
  const original = path.join(dir, "audio", `${stem}.wav`);
  const enhanced = opts.enhanced ? path.resolve(opts.enhanced) : path.join(dir, "audio", `${stem}_enhanced.auph.wav`);
  const plan = { source, target, original, enhanced, extract: !existsSync(original) };
  if (take.audio?.file && !opts.rerun && !opts.enhanced)
    return { ...plan, skip: `already enhanced (${take.audio.file}, ${take.audio.by ?? "?"}); --rerun to do it again` };
  if (!existsSync(target)) return { ...plan, skip: `${path.relative(dir, target)} is not on this machine` };
  // the original has to come from the recording before anything replaced its sound
  if (plan.extract && take.audio?.file)
    return {
      ...plan,
      skip: `audio/${stem}.wav (the original sound) is gone and the recording already carries the enhanced one`,
    };
  if (plan.extract && !existsSync(source)) return { ...plan, skip: `${take.source} is not on this machine` };
  return plan;
}

/** Replace `target`'s sound with `sound`, the picture copied as it is. Refuses a sound of another length. */
export function replaceSound(target: string, sound: string): void {
  const [have, want] = [seconds(sound, "a:0"), seconds(target, "v:0")];
  if (Math.abs(have - want) > 0.5)
    throw new Error(
      `${path.basename(sound)} is ${have.toFixed(2)} s and ${path.basename(target)} ${want.toFixed(2)} s: not the same take`,
    );
  const tmp = `${target}.sound-partial.mp4`;
  execFileSync(
    "ffmpeg",
    [
      ...["-y", "-v", "error", "-i", target, "-i", sound, "-map", "0:v", "-map", "1:a:0"],
      ...["-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", tmp],
    ],
    { stdio: "inherit" },
  );
  // a DVC-tracked file is a read-only hard link into the cache: replace the link, never write through it
  rmSync(target, { force: true });
  renameSync(tmp, target);
}

/**
 * What is wrong with the arguments, or null. This command can bill Auphonic, so an argument it does not know
 * stops it: `studio audio short --help` once ran the enhancement because --help was ignored.
 */
export function audioArgsProblem(args: string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--dry-run" || a === "--rerun") continue;
    if (a === "--enhanced") {
      const file = args[++i];
      if (!file || file.startsWith("--")) return "--enhanced needs a file";
      continue;
    }
    return `unknown argument ${a}`;
  }
  return null;
}

/** Why a file handed to --enhanced cannot be used, or null. */
export function givenProblem(file: string): string | null {
  if (existsSync(file)) return null;
  if (existsSync(`${file}.dvc`))
    return `${file} is a DVC pointer with no file behind it: dvc pull ${path.basename(file)}.dvc (in ${path.dirname(file)})`;
  return `${file} does not exist`;
}

export function cmdAudio(example: string, args: string[]): void {
  const problem = audioArgsProblem(args);
  if (problem) {
    console.error(`✗ studio audio: ${problem}\n  studio audio [script] [--dry-run] [--rerun] [--enhanced <file>]`);
    process.exit(1);
  }
  const root = resolveExample(example);
  const dryRun = args.includes("--dry-run");
  const rerun = args.includes("--rerun");
  const e = args.indexOf("--enhanced");
  const given = e >= 0 ? callerPath(args[e + 1]) : undefined;
  const missing = given ? givenProblem(given) : null;
  if (missing) {
    console.error(`✗ studio audio: ${missing}`);
    process.exit(1);
  }
  const script = currentScript(root);
  const takes = takesOf(root).takes.filter((t) => t.scripts.includes(script));
  if (!takes.length) {
    console.error(`✗ ${script}.md has no recording with a cut (VIDEO … edits=): studio pull ${script} …`);
    process.exit(1);
  }
  for (const t of takes) {
    const rel = (p: string) => path.relative(root, p);
    const record = readTake(t.dir);
    const plan = planAudio(t.dir, record, { rerun, enhanced: given });
    if (plan.skip) {
      console.log(`${rel(t.dir)}: ${plan.skip}`);
      continue;
    }
    const steps = [
      plan.extract ? `the recording's sound → ${rel(plan.original)}` : `original sound: ${rel(plan.original)}`,
      given ? `enhanced sound given: ${rel(plan.enhanced)}` : `Auphonic (gentle) → ${rel(plan.enhanced)}`,
      `into ${rel(plan.target)} (picture copied, sound replaced)`,
    ];
    console.log(`${rel(t.dir)}:\n${steps.map((s) => `  ${s}`).join("\n")}`);
    const unavailable = given ? null : auphonicProblem();
    if (unavailable)
      console.log(
        `  ⚠ skipped, nothing changed: ${unavailable}\n    (--enhanced <file> puts in a sound enhanced some other way)`,
      );
    if (dryRun || unavailable) continue;

    mkdirSync(path.dirname(plan.original), { recursive: true });
    if (plan.extract)
      execFileSync("ffmpeg", ["-y", "-v", "error", "-i", plan.source, "-vn", "-c:a", "pcm_s24le", plan.original], {
        stdio: "inherit",
      });
    if (given && path.relative(t.dir, plan.enhanced).startsWith("..")) {
      // a file from somewhere else is kept with the take, like one made here
      const kept = path.join(t.dir, "audio", `${path.basename(plan.original, ".wav")}_enhanced${path.extname(given)}`);
      copyFileSync(plan.enhanced, kept);
      plan.enhanced = kept;
    }
    if (!given) {
      if (rerun) rmSync(plan.enhanced, { force: true });
      execFileSync(
        auphonicTool(),
        [plan.original, "--out-dir", path.dirname(plan.enhanced), "--title", script, ...AUPHONIC_GENTLE],
        { stdio: "inherit" },
      );
    }
    if (!existsSync(plan.enhanced)) {
      console.error(`✗ no ${rel(plan.enhanced)}`);
      process.exit(1);
    }
    // <name>.words.json is stamped with the file's hash; new sound is a new file with the same words at the same
    // times (the enhanced sound is sample-exact), so the stamp follows it instead of asking for a re-transcribe
    const wordsPath = plan.target.replace(/\.[^.]+$/, ".words.json");
    const words = existsSync(wordsPath) ? (JSON.parse(readFileSync(wordsPath, "utf-8")) as { hash?: string }) : null;
    const follows = words?.hash === videoHash(plan.target);
    replaceSound(plan.target, plan.enhanced);
    if (follows)
      writeFileSync(wordsPath, readFileSync(wordsPath, "utf-8").replace(words.hash!, videoHash(plan.target)));

    const yamlPath = path.join(t.dir, "project.yaml");
    const inFile = path.relative(t.dir, plan.target);
    const audio = {
      file: path.relative(t.dir, plan.enhanced),
      by: given ? (record?.audio?.by ?? "given") : "auphonic gentle",
      in: inFile,
    };
    writeFileSync(yamlPath, withTake(readFileSync(yamlPath, "utf-8"), { ...record!, audio }));
    console.log(`  → ${rel(yamlPath)} take.audio`);
    if (existsSync(`${plan.target}.dvc`))
      console.log(`  ${rel(plan.target)} is DVC-tracked and has changed: dvc add ${rel(plan.target)}`);
  }
}
