// ensurePipeline: everything a command needs before it can read composition.json — the inputs are
// checked, face bounds, masks and shared links are in place, the transcript is synced and the script
// compiled (docs/architecture.md § Pipeline). Every render, still, clip and preview runs it first, so
// the composition is never stale.

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  unlinkSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { detectFaces } from "../compiler/init";
import { parse } from "../compiler/parse";
import { applyAlignment, extractSpokenWords, loadCompositionTranscript, syncResult } from "../compiler/sync";
import { isDeckSrc } from "../deck/materialize";
import { ensureCacheLink, getOutDir, sharedOutDir } from "../paths";
import { ensureProxies } from "../compiler/proxies";
import { compile, faceBoundsFilename, foregroundFilename, pendingForegroundMasks } from "../pipeline";
import { planComposition } from "../planner/plan-composition";
import { readRenderLock } from "../render/lock";
import type { Composition } from "../types/composition";
import type { AnalysisMode } from "../layers";
import type { FaceBoundsSample, Timeline } from "../types/timeline";
import { ROOT, resolveExample } from "./common";
import { brandAssetsDir, sharedClipsDir, themePresets } from "../theme-dirs";
import { fontsUseBrand } from "../fonts";
import { isNewLayout, loadScript, projectDirOf, resolveScriptPaths, scriptFor } from "../project";
import { syncWordsSidecar } from "../sidecars";
import { deckFiles } from "../deck/over";
import { span } from "../lib/trace";
import { uncoveredKeeps } from "../take";
import { venvPythonOrExit } from "../lib/python";
import { reconcileCommand, reconcileScript, timedWords } from "../tools/reconcile";

export interface PipelineResult {
  projectDir: string;
  outDir: string;
  /** out/composition.json — the renderer's props file */
  timelinePath: string;
}

/**
 * What a command's render reads for each recording: "proxy" reads its proxy where it has a current one and the
 * recording where not (preview, still, filmstrip, compare, explain, clip, --fast); "recording" always reads the
 * recording and never builds or touches a proxy (the full-quality render). A --range or --changed render reads
 * what the output it splices into was rendered from (src/commands/render.ts, readsFor).
 */
export type Reads = "proxy" | "recording";

/**
 * The props file a render reads: composition.json as it is for "recording", or with each recording that has a
 * current proxy swapped for it (out/composition.proxied.json) for "proxy". The one place that decides which file
 * a render reads; run it after anything that rewrites composition.json (forceCaptions). A recording whose proxy
 * was deleted, or that changed since its proxy was made, is read as it is.
 */
export function propsFor(projectDir: string, reads: Reads): string {
  const outDir = getOutDir(projectDir);
  const compositionPath = path.join(outDir, "composition.json");
  if (reads === "recording") return compositionPath;
  const manifest = path.join(outDir, "proxies", "manifest.json");
  const recordings = existsSync(manifest) ? Object.keys(JSON.parse(readFileSync(manifest, "utf-8")) as object) : [];
  let props = readFileSync(compositionPath, "utf-8");
  const swaps = Object.entries(ensureProxies(recordings, projectDir, outDir));
  for (const [recording, proxy] of swaps) props = props.split(JSON.stringify(recording)).join(JSON.stringify(proxy));
  if (swaps.length) console.log(`Proxies for ${swaps.map(([r]) => path.basename(r)).join(", ")}`);
  // always written, so a preview started on it picks up each recompile
  const out = path.join(outDir, "composition.proxied.json");
  writeFileSync(out, props);
  return out;
}

/**
 * `analysis`: "background" (compile, preview) never waits for the person matte, which a background worker makes;
 * "needed" (the default: render, still, clip, …) makes what the composition draws through it first
 * (src/layers.ts AnalysisMode, docs/architecture.md § The analysis store).
 */
export function ensurePipeline(example: string, opts: { reads?: Reads; analysis?: AnalysisMode } = {}): PipelineResult {
  return span("pipeline", () => runPipeline(example, opts));
}

function runPipeline(example: string, opts: { reads?: Reads; analysis?: AnalysisMode }): PipelineResult {
  const projectDir = resolveExample(example);
  const outDir = getOutDir(projectDir);
  const hostVideo = path.join(projectDir, "host.mp4");
  const transcriptPath = path.join(outDir, "transcript.json");
  const scriptPath = scriptFor(projectDir);
  const timelinePath = path.join(outDir, "composition.json");

  // 1. Validate — primary video must exist (read from script.md VIDEO decl, fallback host.mp4)
  let primaryVideo = hostVideo;
  let recordings = [hostVideo];
  if (existsSync(scriptPath)) {
    const videos = loadScript(projectDir).ast.videos;
    if (videos[0]) primaryVideo = path.join(projectDir, videos[0].src);
    recordings = videos.filter((v) => !isDeckSrc(v.src)).map((v) => path.join(projectDir, v.src));
  }
  if (!existsSync(primaryVideo)) {
    // a DVC pointer beside it (or a link to nowhere) means the footage exists, just not on this machine
    const pulled = existsSync(`${primaryVideo}.dvc`) || lstatSync(primaryVideo, { throwIfNoEntry: false });
    console.error(
      `✗ Missing ${primaryVideo}` +
        (pulled ? `\n  The footage is not on this machine: just motion data-pull ${example}` : ""),
    );
    process.exit(1);
  }

  // 2. Init — either source-transcript.json or transcript.json must exist. The project's word timings
  // (media/…/host.words.json) restore it into a fresh cache, and record a new one.
  syncWordsSidecar(recordings, outDir);
  const sourceTranscriptPath = path.join(outDir, "source-transcript.json");
  if (!existsSync(sourceTranscriptPath) && !existsSync(transcriptPath)) {
    console.error(
      `✗ Missing transcript\n  Need either ${sourceTranscriptPath} or ${transcriptPath}\n  studio pull brings Descript's word timings (media/<script>/<name>.words.json); 'just init ${example}' transcribes with Whisper instead`,
    );
    process.exit(1);
  }

  // 3. script.md must exist
  if (!existsSync(scriptPath)) {
    console.error(`✗ Missing ${scriptPath}`);
    process.exit(1);
  }

  // 3b. Descript — a folder made by studio pull follows its composition: pull the cut if it changed.
  // Before face detection: a host file graded only over the cut is regraded here when the cut grew,
  // and everything derived from it (face bounds by content hash, proxies by mtime) follows.
  span("descript sync", () => {
    syncFromDescript(projectDir);
  });
  const regraded = span("keep coverage", () => ensureKeepCoverage(projectDir));

  // 4. Face-detect — auto-run per VIDEO source if missing (local, fast, free, cached)
  const scriptContent = readFileSync(scriptPath, "utf-8");
  const ast = resolveScriptPaths(parse(scriptContent), projectDir);
  // foreground masks are cached by existence alone: drop a regraded video's so 4b rebuilds it
  for (const v of ast.videos) {
    const target = path.join(outDir, foregroundFilename(v.name ?? "default"));
    if (regraded.includes(path.resolve(projectDir, v.src)) && existsSync(target)) rmSync(target);
  }
  const videoDeclsForFace =
    ast.videos.length > 0
      ? ast.videos.map((v) => ({ name: v.name ?? "default", src: v.src, edits: v.edits }))
      : [{ name: "default", src: "host.mp4" }];
  for (const vd of videoDeclsForFace) {
    if (isDeckSrc(vd.src)) continue; // a deck's video is made by materialize, and has no face
    const videoAbsPath = path.join(projectDir, vd.src);
    const edits = "edits" in vd && vd.edits ? path.join(projectDir, vd.edits) : undefined;
    span(
      "face bounds",
      () => {
        detectFaces(videoAbsPath, outDir, vd.name, {
          edits,
          analysisDir: sharedOutDir(projectDir, outDir, "analysis"),
        });
      },
      { video: vd.src },
    );
  }

  // 4b. Foreground masks — one per recorded VIDEO without a mask= of its own, when the script uses
  // bg=blur (a deck's video is drawn and has nothing to cut out). The planner reads masks[name].
  for (const m of pendingForegroundMasks(ast.videos, outDir, scriptContent)) {
    span("foreground mask", () => {
      generateForegroundMask(path.join(projectDir, m.src), m.target, m.name);
    });
  }

  // A render reads composition.json and the deck videos by path while it runs: say so before
  // rewriting them under it (render, re-render and clip hold the lock themselves).
  const holder = readRenderLock(outDir);
  if (holder && holder.pid !== process.pid) {
    console.warn(
      `⚠ pid ${holder.pid} (${holder.command}) is rendering this example: compiling now rewrites its inputs`,
    );
  }

  // 4c. Link Studio's shared folders into the project, which Remotion serves, for a script that uses
  // them (names the folder, or a verb whose component defaults to a file in it), so other projects
  // aren't littered with links they never follow:
  //   shared/  background loops any video can use: the brand theme's shared/, else $STUDIO_SHARED_DIR
  //   brand/   the brand theme's public/ — its logo, sounds and videos (studio.yaml `brand:`); a brand with no
  //            theme folder gets the built-in default's
  // A real folder of either name is the project's own and is left alone (docs/themes.md).
  // …or that a slide of one of its decks plays (<Clip src="shared/…">)
  const deckEntries = [...scriptContent.matchAll(/^VIDEO\s+\S+\s+(\S+\.md)\b/gm)].map((m) => m[1]);
  const clipSrcs = [...deckEntries, "deck/slides.md"]
    .map((d) => path.join(projectDir, d))
    .filter((d) => existsSync(d))
    // a slide with a sound (frontmatter `sfx:`) may play one of the brand's (brand/sfx/)
    .flatMap((d) => [
      // only whether to make the links: the deck's text naming the folder is enough (the clips themselves are
      // read from the capture, deck/clip.ts)
      ...deckFiles(d).map((f) => `\n${readFileSync(f, "utf-8")}`),
      /^sfx:/m.test(readFileSync(d, "utf-8")) ? "\nbrand/sfx" : "",
    ])
    .join("");
  linkShared(path.join(projectDir, "shared"), () => sharedClipsDir(projectDir), /\bshared\/|\blist-section-intro\b/);
  // …or whose fonts are the brand theme's (fonts: brand/fonts/…, docs/fonts.md)
  const brandFonts = fontsUseBrand(projectDir) ? "\nbrand/" : "";
  linkShared(path.join(projectDir, "brand"), () => brandAssetsDir(projectDir), /\bbrand\/|\bname-card\b/, brandFonts);

  function linkShared(linkPath: string, find: () => string | undefined, usedBy: RegExp, more = "") {
    if (!usedBy.test(scriptContent + clipSrcs + more)) return;
    // a real folder is the project's own
    if (lstatExists(linkPath) && !lstatSync(linkPath).isSymbolicLink()) return;
    const target = find();
    if (!target || !existsSync(target)) {
      // Studio ships no stock clips: a script that reaches for shared/ needs a folder of them (docs/themes.md)
      if (path.basename(linkPath) === "shared")
        console.warn(
          "⚠ this script uses shared/ (or list-section-intro, which plays shared/shots/plexus-network.mp4) but no " +
            "shared clips were found: add a shared/ folder to the project or set STUDIO_SHARED_DIR",
        );
      return;
    }
    // a link made for another brand (studio.yaml changed) or by another Studio checkout is re-pointed
    if (lstatExists(linkPath) && readlinkSync(linkPath) !== target) unlinkSync(linkPath); // not rmSync: it refuses a link to a folder
    if (!lstatExists(linkPath)) symlinkSync(target, linkPath);
  }

  // 4c'. The cache link: <project>/.studio → the cache dir (and an old visible `out` link retired)
  if (outDir !== path.join(projectDir, "out")) {
    mkdirSync(outDir, { recursive: true });
    ensureCacheLink(projectDir, outDir);
  }

  // 5. Sync — always run (cheap, <0.5s)
  span("sync transcript", () => {
    runSync(scriptPath, transcriptPath);
  });

  // 6. Compile — always run (cheap, <1s with cached proxies). The proxies are made only for a command that reads
  // them: a full-quality render reads the recordings and makes none.
  span("compile", () => {
    compile(scriptPath, { proxies: (opts.reads ?? "proxy") === "proxy", analysis: opts.analysis ?? "needed" });
  });

  return { projectDir, outDir, timelinePath };
}

/**
 * A host file processed only over its cut (prep/prep-headroom.py --keep, or the retired `prep whiten --keep`)
 * is black everywhere else, and carries <file>.keeps.json: the .msm, the ranges it processed, the argv that made it,
 * and the script that takes that argv (`script`; none means `prep whiten`, which is only warned about now).
 * When the cut pulled from Descript now reaches outside those ranges, replay that argv (it reads the
 * new .msm) so the render never shows black. Returns the absolute paths of the files regraded.
 */
/** A video's picture length in ms (its audio can run longer); Infinity when unreadable, so nothing is clamped. */
export function sourceDurationMs(file: string): number {
  try {
    const out = execFileSync(
      "ffprobe",
      ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=duration", "-of", "csv=p=0", file],
      // stderr dropped: a file ffprobe cannot read is answered with Infinity below, not a message
      { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] },
    );
    const s = parseFloat(out);
    return Number.isFinite(s) ? s * 1000 : Infinity;
  } catch {
    return Infinity;
  }
}

export function ensureKeepCoverage(projectDir: string): string[] {
  const dir = path.join(projectDir, "inputs", "host");
  if (!existsSync(dir)) return [];
  const regraded: string[] = [];
  for (const name of readdirSync(dir).filter((f) => f.endsWith(".keeps.json"))) {
    const side = JSON.parse(readFileSync(path.join(dir, name), "utf-8")) as {
      msm: string;
      processedMs: [number, number][];
      argv: string[];
      script?: string;
    };
    if (!existsSync(side.msm)) continue;
    const sourceEndMs = sourceDurationMs(side.argv[0]);
    const missing = uncoveredKeeps(readFileSync(side.msm, "utf-8"), side.processedMs, sourceEndMs);
    if (!missing.length) continue;
    const video = path.join(dir, name.replace(/\.keeps\.json$/, ""));
    const list = missing.map(([a, b]) => `${(a / 1000).toFixed(1)}-${(b / 1000).toFixed(1)}s`).join(", ");
    if (!side.script || side.script.endsWith("grade-whiten.py")) {
      // made by `prep whiten`, which is retired: teeth and the grade are drawn at render now (docs/effects.md)
      console.warn(
        `⚠ ${path.basename(video)}: the cut now also uses ${list}, which \`prep whiten\` left black, and \`prep whiten\` ` +
          "is retired. Move the take to the raw recording and `teeth:` (docs/effects.md § What the old steps did).",
      );
      continue;
    }
    console.log(`→ ${path.basename(video)}: the cut now also uses ${list}; regrading the cut's frames...`);
    execFileSync(venvPythonOrExit(ROOT), [path.join(ROOT, side.script), ...side.argv], {
      cwd: ROOT,
      stdio: "inherit",
    });
    regraded.push(path.resolve(video));
  }
  return regraded;
}

/**
 * The folders that follow a Descript composition: each holds project.yaml (studio pull wrote it, with descript:)
 * beside the .edits.msm files `descript sync-edits` rewrites. The old layout has one, the project folder. In the
 * new layout a script's cut lives with its recording (`VIDEO head full/head.mp4 edits=full/Host.edits.msm`),
 * so its composition's project.yaml sits beside that cut, and a project with several videos follows several.
 */
export function descriptFolders(projectDir: string): string[] {
  const follows = (dir: string) => {
    const yaml = path.join(dir, "project.yaml");
    return existsSync(yaml) && /^descript:/m.test(readFileSync(yaml, "utf-8"));
  };
  if (!isNewLayout(projectDir)) return follows(projectDir) ? [projectDir] : [];
  const dirs = loadScript(projectDir)
    .ast.videos.filter((v) => v.edits)
    .map((v) => path.dirname(path.resolve(projectDir, v.edits!)));
  return [...new Set(dirs)].filter(follows);
}

/**
 * A project made from a Descript composition is kept in step with it: before each compile, `descript
 * sync-edits` rewrites the .edits.msm files when the cut changed in Descript, so editing there and re-rendering
 * here is the whole loop. Unreachable Descript (offline, expired login) warns and compiles the cut on disk;
 * STUDIO_DESCRIPT_SYNC=0 skips the check.
 */
export function syncFromDescript(projectDir: string): void {
  if (process.env.STUDIO_DESCRIPT_SYNC === "0") return;
  for (const dir of descriptFolders(projectDir)) {
    try {
      // tsx itself, not `npx tsx`: this runs before every command, and npx spends ~0.2 s finding it
      execFileSync("node_modules/.bin/tsx", ["cli/sync-edits.ts", dir], {
        cwd: path.join(ROOT, "descript"),
        stdio: "inherit",
        timeout: 90_000,
      });
    } catch (err) {
      // a code of its own (descript/cli/exit.ts) came with its reason; a timeout or a signal has none
      if (typeof (err as { status?: number | null }).status !== "number")
        console.warn(`⚠ Descript sync failed (${(err as Error).message}); using the cut on disk`);
    }
  }
}

/**
 * Cut the person out of one video (src/tools/helpers/generate-mask.py: MediaPipe → alpha-merged VP9) into
 * `target`: the script writes foreground[-<name>].webm and its mask[-<name>].mp4 into --out, the
 * target's directory (the unnamed default keeps the bare filenames, as foregroundFilename does).
 */
export function generateForegroundMask(video: string, target: string, name: string): void {
  console.log(`→ Generating foreground mask for ${name} (one-time, ~2min)...`);
  const args = ["src/tools/helpers/generate-mask.py", video, "--out", path.dirname(target)];
  if (name !== "default") args.push("--name", name);
  execFileSync(venvPythonOrExit(ROOT), args, { stdio: "inherit", cwd: ROOT });
  if (!existsSync(target)) {
    console.error(`✗ generate-mask.py produced no ${target}`);
    process.exit(1);
  }
}

/**
 * What to do when sync finds too many changes in one place. Usually the cut changed (words removed in Descript)
 * and the script still says them: then reconcile can carry the script across, and this says what it would do and
 * the command. When it can't (the script itself was rewritten), the old advice.
 */
export function reconcileHint(
  projectDir: string,
  script: string,
  captions: { text: string; startMs: number }[],
): string {
  try {
    const result = reconcileScript(script, timedWords(captions));
    if (result.changed) {
      const { cut, added, heard } = result.stats;
      const lost = result.notes.filter((n) => n.kind !== "heard").length;
      const cmd = reconcileCommand(projectDir);
      return (
        `\nThe cut no longer says what the script does (${cut} words cut, ${added} added, ${heard} heard differently` +
        `${lost ? `; ${lost} changes to review` : ""}).` +
        `\n  ${cmd}            shows the script following the cut (a dry run)` +
        `\n  ${cmd} --write    saves it and compiles`
      );
    }
  } catch {
    // reconcile can't make sense of it either: the old advice
  }
  return "\nEdit smaller sections, or re-run init to generate a new script from the transcript.";
}

/** In-process sync: the script's word edits into the transcript, timings preserved (src/compiler/sync.ts). */
export function runSync(scriptPath: string, transcriptPath: string): void {
  const projectDir = projectDirOf(scriptPath);
  const script = readFileSync(scriptPath, "utf-8");

  // Use loadCompositionTranscript to handle source-transcript.json + EditMap derivation
  const captions = loadCompositionTranscript(projectDir);
  const scriptWords = extractSpokenWords(script);

  const { ops, matches: _matches, inserts, deletes, corrections, badWindow } = syncResult(scriptWords, captions);

  if (badWindow) {
    console.error(
      `\n✗ Too many changes in one region: ${badWindow.changes}/10 ops are insertions/deletions (${(badWindow.ratio * 100).toFixed(0)}%).`,
    );
    console.error(`Window: ${badWindow.words.join("  ")}`);
    console.error(reconcileHint(projectDir, script, captions));
    process.exit(1);
  }

  if (inserts === 0 && deletes === 0 && corrections === 0) {
    return; // already in sync — quiet
  }

  const newCaptions = applyAlignment(ops, scriptWords, captions);
  writeFileSync(transcriptPath, JSON.stringify(newCaptions, null, 2));
  console.log(`→ Synced transcript: ${corrections} corrected, ${inserts} inserted, ${deletes} deleted`);
}

/** `--captions`: re-plan with every captions-off directive dropped, so every phrase is captioned. */
export function forceCaptions(outDir: string, projectDir: string): void {
  const timelinePath = path.join(outDir, "timeline.json");
  const compositionPath = path.join(outDir, "composition.json");

  const timeline = JSON.parse(readFileSync(timelinePath, "utf-8")) as Timeline;
  const composition = JSON.parse(readFileSync(compositionPath, "utf-8")) as Composition;

  // Remove any captions verb actions from the flat timeline
  timeline.actions = timeline.actions.filter((a) => a.verb !== "captions");

  // Load per-video face bounds
  const faceSamplesMap: Record<string, FaceBoundsSample[]> = {};
  for (const [name] of Object.entries(timeline.videos)) {
    const fbName = faceBoundsFilename(name);
    const fbPath = path.join(outDir, fbName);
    if (existsSync(fbPath)) {
      const data = JSON.parse(readFileSync(fbPath, "utf-8")) as { samples?: FaceBoundsSample[] };
      if (data.samples) faceSamplesMap[name] = data.samples;
    }
  }

  const newComposition = planComposition({
    timeline,
    presets: themePresets(projectDir),
    faceSamplesMap,
    width: composition.width,
    height: composition.height,
  });

  writeFileSync(compositionPath, JSON.stringify(newComposition, null, 2));
  console.log("→ Forced captions on (re-planned without captions-off directives)");
}

/** A path exists as a file, folder or link (even a broken one). */
function lstatExists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}
