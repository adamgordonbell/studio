// Motion Script — unified CLI: `just motion <command>` (docs/architecture.md § Execution).
// This file only parses argv and dispatches. The commands live in src/commands/*, the pipeline
// prerequisites in src/commands/pipeline.ts (ensurePipeline), and the render machinery — the render
// lock, output landing, AAC priming fix, range splice — in src/render/*. Importing this module does
// nothing; main() runs only when the file is the script Node was started with.

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { UsageError } from "./commands/common";
import { cmdDataDrop, cmdDataPull, cmdDataPush, cmdDataTrimExcept } from "./commands/data";
import { ensurePipeline, syncFromDescript } from "./commands/pipeline";
import { cmdAnalyse } from "./commands/analyse";
import { runAnalysis } from "./tools/analysis-worker";
import { cmdCache } from "./commands/cache";
import { cmdStatus } from "./commands/status";
import { cmdNew } from "./commands/new";
import { cmdAudio } from "./commands/audio";
import { cmdPreview } from "./commands/preview";
import { cmdPreviewNative } from "./commands/preview-native";
import { cmdReview } from "./commands/review";
import { cmdPacing } from "./commands/pacing";
import { cmdCompare, cmdCues, cmdExplain, cmdFaceJumps, cmdFilmstrip, cmdStill, cmdZoomGraph } from "./commands/qa";
import { cmdClip, cmdRender } from "./commands/render";
import { cmdEject } from "./commands/eject";
import { cmdAddCue, cmdAvsync, cmdGrade, cmdLipsync, cmdNormalize } from "./commands/script";
import { callerPath, resolveExample } from "./commands/common";
import { compile } from "./pipeline";
import { parseEngine, type Engine } from "./render/native";
import { parseTime } from "./render/splice";
import { runReconcile } from "./tools/reconcile";
import { cmdDeckLayout } from "./tools/deck-layout";
import { cmdLint } from "./tools/lint";
import { cmdMigrateClicks } from "./tools/migrate-clicks";
import { cmdFrameUse } from "./tools/frame-use";
import { cmdActivity } from "./tools/activity";
import { startTrace } from "./lib/trace";
import { loadEnvForCli } from "./env";

export const USAGE = `Motion Script CLI - video post-production pipeline

Pipeline:
  motion compile <example>                          Sync + compile only (no render); the person matte in the background
  motion analyse <example> [--status] [--depth]     The analysis store's work now: the person matte of every kept range;
                                                    --depth also the depth video of the cut (Core ML, Apple silicon)
  motion render <example> [--fast] [--range s-e | --changed] [--engine=remotion]  Full or partial render
  motion preview <example>                          Open Remotion Studio
  motion preview <example> --engine=native [--preview-proxy] [--scale k] [--width pt]
                                                    A native window: real-time playback, scrubbing, frame comments
  motion review <example> [--scale 0.5] [--crf 30]  A small native render with the frame number, time, timecode
                                                    and script burned in: out/<script>-review.mp4, to watch anywhere
  motion eject <example> <dest>                     Standalone Remotion project: times baked in, media copied

Visual QA (times accept seconds or m:ss, e.g. 275 or 4:35):
  motion still <time>… <example> [--captions]       Frame PNGs (out/screenshots/<script>-<sss.s>.png), one batch;
         [--sheet <file.jpg>]                       --sheet tiles them with their times
  motion clip <start-end> <example>                 Render frame range to MP4
  motion filmstrip <start> <end> <example>          Thumbnail grid vs reference
  motion compare <time> <example> [--captions]      Side-by-side vs reference

Project:
  motion new <dir> [--brand <name>] [--deck] [--frame 9:16]   An empty project (studio new <name>); --deck adds a deck as the frame
  motion audio <project> [--dry-run] [--rerun]      Enhance a take's sound (Auphonic) and put it into the recording;
         [--enhanced <file>]                        recorded in project.yaml take:, so it is not done twice
  motion status <project>                           Each take: its Descript cut, the recording, what was done to its
                                                    picture and sound (project.yaml take:), and the last renders

Debug:
  motion explain <time> <example>                   Show active layers at time
  motion cues <example>                             List deck cues: time, state, words, on screen
  motion pacing <example> [--gap 4] [--no-render]   Quiet stretches: no visual event (and, from the last render, little motion) for --gap s
  motion zoom-graph <example>                       SVG graph of camera zoom
  motion face-jumps <example> [--fps N]              Detect jump cuts (face position + one-frame expression snaps) and whether each is hidden

Script tools:
  motion normalize <example>                        Convert dur=/pad= to anchors
  motion add-cue <example> <time> <word> "<cue>"    Anchor the word spoken at <time> and add > [n]: <cue>
         [--cue <time> <word> "<cue>"]…             (several at once; or --json '[[time, word, cue], …]')
  motion migrate-clicks <example> [--write]         Bold phrases that click a deck → italic, if the clicks don't move
  motion avsync <example> [times…] [--points N]     Render's audio offset vs the primary source, ±2 ms verdict
         [--render <file>] [--source-start <s>] [--no-video] [--fast]
  motion lipsync <example|file.mp4> [--write]       How far a recording's picture is from its voice, from the lips;
         [--video <name>] [--audio <wav>]           --write keeps it beside the recording and compiles then correct it
         [--bake <out.mp4>] [--follow|--fixed]      (--bake: a corrected copy of a file, for one that leaves Studio);
                                                    on a finished video the crop follows the face through its layouts
                                                    and it reports face coverage, offset per 20 s and drift in ms/min
  motion frame-use <example|file.mp4>               How much of the frame the render uses, where it is empty, where
         [--place <name>=<W>,<H>[@x,y;x,y…]]…       nothing changes for too long, and the moments to look at first
         [--hold <s>] [--min <share>] [--sheet f]   (with a sheet); --place: where a box that size (percent) covers
         [--render <file>] [--json]                 the least, as one spot and as a moving plan. Any video file works
  motion activity <file.mp4>                        Where a video's picture stays empty (default, ranked by area x
         [--busy|--captions|--heatmap] [-n N]       time), is busy, or has captions over moving content; --pace
         [--pace [short|fast|slow]]                 [short|fast|slow]: waits for something new longer than good
                                                    videos of the kind allow; --heatmap:
         [--sheet [f]] [--json [--raw]]             the share of the video each part is empty. Measured once per
                                                    picture and cached (~/.cache/studio/activity, unused 14 days:
                                                    removed); --sheet alone writes it to the cache, kept a day
  motion lint <example> [--sheet f] [--json]         Every check that needs no render, on the last compile: the
                                                    composition warnings, then the deck checks below
  motion deck-layout <example> [--sheet f] [--json]  Deck content in the caption lane while captions are on, and
         [--lane <top>,<bottom>]                    content under a hole (the camera or a shot covers it); from the
                                                    last compile's deck capture, no render needed
  motion grade <example|file.mp4> [--write]         A recording's white balance and levels (the lightgrade curve, from
         [--at <s>] [--video <name>]                a frame 25% into the cut); --write keeps it and renders apply it
                                                    as a filter
                                                    (with more than one VIDEO, --write takes the one studio.yaml calls
                                                    a camera, else needs --video; compile grades a camera by itself)
  motion reconcile <example> [<old timeline.json>]  Carry anchors and cues across a re-cut: dry-run diff of the script
         [--transcript <file>] [--write]            (script.md; studio reconcile <script> for one of several) against
                                                    the cut's transcript; --write saves and re-compiles

Cache:
  motion cache <example> [gc|clear]                 A project's cache: sizes; gc removes what nothing current uses (old
         [--days N] [--dry-run]                     slide captures, unused proxies and pre-cut sound, day-old stills);
                                                    clear removes the deck cache

Assets (DVC):
  motion data-pull [example]                        Pull an example's assets from the DVC remote (omit for full pull)
  motion data-push <example>                        Push example assets to the DVC remote
  motion data-drop <example>                        Delete local asset copies to free disk space (keeps pointers)
  motion data-trim-except <example>                 Drop all examples except this one

Options:
  --fast        Half-res render
  --range s-e   Re-render only a time range (splice into previous output)
  --changed     Re-render only what changed since the last render (splice into previous output)
  --captions    Force captions on for all phrases
  --engine=remotion  render, still, clip, filmstrip and compare with Remotion instead of the native renderer
                (renderer/: Rust + Skia, the default); STUDIO_ENGINE=remotion does the same. Unasked, a render
                falls back to Remotion when the frames use a component with no native ops (cards, panels…) or the
                renderer is not built and there is no cargo (with one, rustup's first, it is built once). --engine=native
                insists: it fails when the renderer is not built, and leaves those components out. A --range or
                --changed render uses the engine its output was rendered with unless told otherwise; --changed
                with the other engine renders in full.
                preview takes --engine=native for its native window (Remotion Studio stays its default).

render, render --range/--changed and clip hold out/.render.lock for the example while they run: a
second one refuses, naming the holder, and preview's recompile waits for it. Outputs are written to
a .partial.mp4 and moved into place complete.`;

function usage(): never {
  console.log(USAGE);
  process.exit(0);
}

/** The value after `flag` in args, and args without either. */
function takeOption(args: string[], flag: string): { value: string | undefined; rest: string[] } {
  const i = args.indexOf(flag);
  if (i < 0) return { value: undefined, rest: args };
  return { value: args[i + 1], rest: args.filter((_, k) => k !== i && k !== i + 1) };
}

/** `--engine=<name>` or `--engine <name>` out of args: the engine asked for (flag, else $STUDIO_ENGINE), if any. */
function takeEngine(args: string[]): { engine: Engine | undefined; rest: string[] } {
  const eq = args.find((a) => a.startsWith("--engine="));
  if (eq) return { engine: parseEngine(eq.slice("--engine=".length)), rest: args.filter((a) => a !== eq) };
  const { value, rest } = takeOption(args, "--engine");
  if (args.includes("--engine") && !value) usage();
  return { engine: value || process.env.STUDIO_ENGINE ? parseEngine(value) : undefined, rest };
}

/** args without `flag`, and whether it was there. */
function takeFlag(args: string[], flag: string): { on: boolean; rest: string[] } {
  return { on: args.includes(flag), rest: args.filter((a) => a !== flag) };
}

export async function dispatch(args: string[]): Promise<void> {
  const command = args[0];
  if (!command || command === "--help" || command === "-h") usage();

  switch (command) {
    case "render": {
      const { engine, rest: r0 } = takeEngine(args);
      const { value: range, rest: r1 } = takeOption(r0, "--range");
      const { on: fast, rest: r2 } = takeFlag(r1, "--fast");
      const { on: captions, rest: r3 } = takeFlag(r2, "--captions");
      const { on: changed, rest: positional } = takeFlag(r3, "--changed");
      const example = positional[1];
      if (!example) usage();
      cmdRender(example, { range, changed, fast, captions, engine });
      break;
    }
    case "still": {
      const { engine, rest: r0 } = takeEngine(args);
      const { on: captions, rest: positional } = takeFlag(r0, "--captions");
      // still <t> [<t>…] <example> [<t>…]: every argument that reads as a time is one (bin/studio puts the
      // project after the first)
      const s = positional.indexOf("--sheet");
      const sheet = s >= 0 ? callerPath(positional[s + 1] ?? "") : undefined;
      const rest = s >= 0 ? positional.filter((_, i) => i !== s && i !== s + 1) : positional;
      const isTime = (a: string) => /^\d+(\.\d+)?$|^\d+:\d{1,2}(\.\d+)?$/.test(a);
      const times = rest.slice(1).filter(isTime).map(parseTime);
      const example = rest.slice(1).find((a) => !isTime(a));
      if (!times.length || !example || (s >= 0 && !positional[s + 1])) usage();
      await cmdStill(times, example, { captions, sheet, engine });
      break;
    }
    case "clip": {
      const { engine, rest } = takeEngine(args);
      const frames = rest[1];
      const example = rest[2];
      if (!frames || !example) usage();
      cmdClip(frames, example, engine);
      break;
    }
    case "filmstrip": {
      const { engine, rest: r0 } = takeEngine(args);
      const { on: captions, rest: positional } = takeFlag(r0, "--captions");
      const start = parseTime(positional[1]);
      const end = parseTime(positional[2]);
      const example = positional[3];
      if (isNaN(start) || isNaN(end) || !example) usage();
      await cmdFilmstrip(start, end, example, { captions, engine });
      break;
    }
    case "compare": {
      const { engine, rest: r0 } = takeEngine(args);
      const { on: captions, rest: positional } = takeFlag(r0, "--captions");
      const seconds = parseTime(positional[1]);
      const example = positional[2];
      if (isNaN(seconds) || !example) usage();
      await cmdCompare(seconds, example, { captions, engine });
      break;
    }
    case "pacing": {
      const { on: noRender, rest } = takeFlag(args, "--no-render");
      const gi = rest.indexOf("--gap");
      const gapSec = gi >= 0 ? Number(rest[gi + 1]) : 4;
      const example = (gi >= 0 ? rest.filter((_, i) => i !== gi && i !== gi + 1) : rest)[1];
      if (!example || Number.isNaN(gapSec)) usage();
      cmdPacing(example, { gapSec, noRender });
      break;
    }
    case "cache": {
      const example = args[1];
      if (!example) usage();
      cmdCache(example, args.slice(2));
      break;
    }
    case "new": {
      if (!args[1]) usage();
      cmdNew(args[1], args.slice(2));
      break;
    }
    case "audio": {
      if (!args[1]) usage();
      cmdAudio(args[1], args.slice(2));
      break;
    }
    case "status": {
      const example = args[1];
      if (!example) usage();
      cmdStatus(example);
      break;
    }
    case "cues": {
      const example = args[1];
      if (!example) usage();
      cmdCues(example);
      break;
    }
    case "explain": {
      const seconds = parseTime(args[1]);
      const example = args[2];
      if (isNaN(seconds) || !example) usage();
      cmdExplain(seconds, example);
      break;
    }
    case "zoom-graph": {
      const example = args[1];
      if (!example) usage();
      cmdZoomGraph(example);
      break;
    }
    case "eject": {
      const example = args[1];
      if (!example || !args[2]) usage();
      cmdEject(example, args[2]);
      break;
    }
    case "analyse": {
      if (args.includes("--worker")) {
        runAnalysis({ worker: true });
        break;
      }
      const example = args.slice(1).find((a) => !a.startsWith("--"));
      if (!example) usage();
      cmdAnalyse(example, { status: args.includes("--status"), depth: args.includes("--depth") });
      break;
    }
    case "compile": {
      const example = args[1];
      if (!example) usage();
      ensurePipeline(example, { analysis: "background" }); // sync + compile; the person matte in the background
      break;
    }
    case "normalize": {
      const example = args[1];
      if (!example) usage();
      cmdNormalize(example);
      break;
    }
    case "migrate-clicks": {
      cmdMigrateClicks(args.slice(1));
      break;
    }
    case "add-cue": {
      const example = args[1];
      if (!example) usage();
      cmdAddCue(example, args.slice(1));
      break;
    }
    case "avsync": {
      cmdAvsync(args.slice(1));
      break;
    }
    case "lipsync": {
      cmdLipsync(args.slice(1));
      break;
    }
    case "grade": {
      cmdGrade(args.slice(1));
      break;
    }
    case "activity": {
      cmdActivity(args.slice(1));
      break;
    }
    case "frame-use": {
      cmdFrameUse(args.slice(1));
      break;
    }
    case "lint": {
      cmdLint(args.slice(1));
      break;
    }
    case "deck-layout": {
      // the deck half of lint, on its own (the name the shorts' notes use)
      cmdDeckLayout(args.slice(1));
      break;
    }
    case "reconcile": {
      runReconcile(args.slice(1), { resolveExample, recompile: compile, usage, syncCut: syncFromDescript });
      break;
    }
    case "review": {
      const { value: crfArg, rest: r0 } = takeOption(args, "--crf");
      const { value: scaleArg, rest: positional } = takeOption(r0, "--scale");
      const example = positional[1];
      if (!example) usage();
      cmdReview(example, {
        crf: crfArg ? parseInt(crfArg, 10) : undefined,
        scale: scaleArg ? parseFloat(scaleArg) : undefined,
      });
      break;
    }
    case "preview": {
      const { engine, rest: r0 } = takeEngine(args);
      const { value: portArg, rest: r1 } = takeOption(r0, "--port");
      const { on: previewProxy, rest: r2 } = takeFlag(r1, "--preview-proxy");
      const { value: scaleArg, rest: r3 } = takeOption(r2, "--scale");
      const { value: widthArg, rest: positional } = takeOption(r3, "--width");
      const example = positional[1];
      if (!example) usage();
      if (engine === "native") {
        cmdPreviewNative(example, {
          previewProxy,
          scale: scaleArg ? parseFloat(scaleArg) : undefined,
          width: widthArg ? parseFloat(widthArg) : undefined,
        });
      } else {
        cmdPreview(example, portArg ? parseInt(portArg, 10) : 3000);
      }
      break;
    }
    case "face-jumps": {
      const { value: fpsArg, rest: positional } = takeOption(args, "--fps");
      const sampleFps = fpsArg !== undefined ? parseFloat(fpsArg) : undefined;
      const example = positional[1];
      if (!example) usage();
      cmdFaceJumps(example, sampleFps);
      break;
    }
    case "data-pull": {
      const example = args[1];
      cmdDataPull(example);
      break;
    }
    case "data-push": {
      const example = args[1];
      if (!example) usage();
      cmdDataPush(example);
      break;
    }
    case "data-drop": {
      const example = args[1];
      if (!example) usage();
      cmdDataDrop(example);
      break;
    }
    case "data-trim-except": {
      const example = args[1];
      if (!example) usage();
      cmdDataTrimExcept(example);
      break;
    }
    default:
      console.error(`Unknown command: ${command}`);
      usage();
  }
}

async function main(): Promise<void> {
  loadEnvForCli(); // API keys: the environment, then ~/.config/studio/.env, then the project's .env (src/env.ts)
  startTrace(`motion ${process.argv.slice(2).join(" ")}`); // STUDIO_TRACE=1: where the time went
  try {
    await dispatch(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) usage();
    throw err;
  }
}

/** True when this file is the script Node was started with (`npx tsx src/cli.ts …`), not an import. */
export function isEntryPoint(moduleUrl: string, script = process.argv[1]): boolean {
  if (!script) return false;
  try {
    return realpathSync(script) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

if (isEntryPoint(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
