// Visual QA and debug commands: still, filmstrip, compare, explain, cues, zoom-graph, face-jumps.
// They read the composition (after ensurePipeline) and write into out/screenshots or stdout.

import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parse } from "../compiler/parse";
import { FPS } from "../compositor/frames";
import { deckCues, deckIndex, isDeckSrc, stateLabel } from "../deck/materialize";
import { getOutDir, publicDirFor } from "../paths";
import { faceBoundsFilename, loadEditMaps, loadFaceSamples } from "../pipeline";
import { classifySnaps, detectFaceJumps, type Snap } from "../planner/lint";
import { collectBuilt } from "../render/built";
import { chooseEngine, nativeStills, type Engine } from "../render/native";
import type { Composition } from "../types/composition";
import type { Timeline } from "../types/timeline";
import { DECK_PAD_MS } from "../verb-registry";
import { generateZoomGraph } from "../zoom-graph";
import { ROOT, resolveExample } from "./common";
import { ensurePipeline, forceCaptions, propsFor } from "./pipeline";
import {
  currentScript,
  isNewLayout,
  loadScript,
  referenceFor,
  referenceTime,
  resolveScriptPaths,
  scriptFor,
} from "../project";
import { venvPythonOrExit } from "../lib/python";

/** A still's file name: the script and the time, so a batch of them sorts in time order (my-short-0031.0.png). */
export function stillName(script: string, seconds: number): string {
  return `${script}-${seconds.toFixed(1).padStart(6, "0")}.png`;
}

/** 91.5 → "1:31.5", for a sheet's labels. */
export function clockLabel(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = (seconds - m * 60).toFixed(1).padStart(4, "0");
  return `${m}:${s}`;
}

/**
 * Frames of the composition at `timelinePath` as PNGs, with the engine asked for, else native (chooseEngine: it
 * falls back to Remotion when one of these frames shows a component with no native ops, or the renderer can't
 * be built).
 */
async function renderStills(
  projectDir: string,
  timelinePath: string,
  stills: { frame: number; output: string }[],
  asked: Engine | undefined,
  onProgress?: (done: number, total: number) => void,
): Promise<void> {
  const composition = JSON.parse(readFileSync(timelinePath, "utf-8")) as Composition;
  const windows = stills.map(({ frame }) => ({ fromMs: (frame * 1000) / FPS, toMs: ((frame + 1) * 1000) / FPS }));
  if (chooseEngine(asked, composition, { root: ROOT, windows }) === "native") {
    nativeStills({ propsPath: timelinePath, publicDir: publicDirFor(projectDir), frames: stills, cwd: ROOT });
    return;
  }
  const server = await import("../remotion-server"); // Remotion, loaded only by commands that render
  if (onProgress) {
    await server.renderStillsBatch({ projectDir, timelinePath, frames: stills, onProgress });
  } else if (stills.length === 1) {
    await server.renderStillFast({ projectDir, timelinePath, frame: stills[0].frame, output: stills[0].output });
  } else {
    await server.renderStillsBatch({
      projectDir,
      timelinePath,
      frames: stills.map(({ frame, output }) => ({ frame, output })),
    });
  }
}

/**
 * One or more stills of the composition, rendered in one batch (the bundle is made once). Each is
 * out/screenshots/<script>-<sss.s>.png and its path is printed; --sheet tiles them into one image with each one's time.
 */
export async function cmdStill(
  times: number[],
  example: string,
  opts: { captions?: boolean; sheet?: string; engine?: Engine } = {},
): Promise<void> {
  const { projectDir, outDir: pipelineOutDir } = ensurePipeline(example);
  if (opts.captions) forceCaptions(pipelineOutDir, projectDir);
  const outDir = path.join(getOutDir(projectDir), "screenshots");
  mkdirSync(outDir, { recursive: true });
  const script = isNewLayout(projectDir) ? currentScript(projectDir) : path.basename(projectDir);
  const stills = times.map((t) => ({ t, frame: Math.round(t * FPS), output: path.join(outDir, stillName(script, t)) }));
  const timelinePath = propsFor(projectDir, "proxy");
  await renderStills(
    projectDir,
    timelinePath,
    stills.map(({ frame, output }) => ({ frame, output })),
    opts.engine,
  );
  const made = stills.filter((s) => existsSync(s.output));
  for (const s of stills)
    console.log(
      existsSync(s.output) ? `+ ${clockLabel(s.t).padStart(7)}  ${s.output}` : `✗ ${clockLabel(s.t)}: not rendered`,
    );
  if (!opts.sheet || !made.length) return;

  // the sheet: each still at a third of its size, its time under it (not over it, so a caption is not covered)
  const tiles = made.map((s) => `-label "${clockLabel(s.t)}" "${s.output}"`).join(" ");
  const cols = Math.min(made.length, 6);
  mkdirSync(path.dirname(opts.sheet), { recursive: true });
  execSync(
    `montage -font /System/Library/Fonts/Helvetica.ttc -pointsize 22 -background "#222" -fill white ${tiles} ` +
      `-tile ${cols}x -geometry 360x+6+6 "${opts.sheet}"`,
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  console.log(`→ ${opts.sheet}  (${made.length} stills)`);
}

export async function cmdFilmstrip(
  start: number,
  end: number,
  example: string,
  opts: { captions?: boolean; engine?: Engine } = {},
): Promise<void> {
  const { projectDir, outDir, timelinePath } = ensurePipeline(example);
  if (opts.captions) forceCaptions(outDir, projectDir);
  const screenshotsDir = path.join(outDir, "screenshots");
  const tmpDir = path.join(screenshotsDir, "filmstrip-tmp");
  mkdirSync(tmpDir, { recursive: true });

  const filmComposition = JSON.parse(readFileSync(timelinePath, "utf-8")) as Composition;
  const maxSec = filmComposition.durationMs / 1000;
  const effStart = Math.max(0, start);
  const effEnd = Math.min(end, maxSec);
  if (effStart >= effEnd) {
    console.log(`⚠ Range ${start}s-${end}s is outside video duration (${maxSec}s)`);
    return;
  }
  if (end > maxSec) {
    console.log(`⚠ Clamped end from ${end}s to ${effEnd.toFixed(1)}s (video duration: ${maxSec.toFixed(1)}s)`);
  }

  const duration = effEnd - effStart;
  const MAX_FRAMES = 20;
  let step: number, thumbW: number, thumbH: number, labelSize: number;
  if (duration <= 5) {
    step = 0.2;
    thumbW = 640;
    thumbH = 360;
    labelSize = 24;
  } else if (duration <= 15) {
    step = 0.5;
    thumbW = 480;
    thumbH = 270;
    labelSize = 20;
  } else if (duration <= 30) {
    step = 1;
    thumbW = 384;
    thumbH = 216;
    labelSize = 16;
  } else {
    step = 2;
    thumbW = 320;
    thumbH = 180;
    labelSize = 14;
  }
  // Cap total frames — for wide ranges, increase step to fit
  if (duration / step > MAX_FRAMES) {
    step = duration / MAX_FRAMES;
  }

  const maxCols = 10;
  const renderedFrames: string[] = [];
  const referenceFrames: string[] = [];
  const reference = referenceFor(projectDir);
  const hasRef = reference !== undefined;

  // Collect frame requests
  const frameRequests: { t: number; ts: string; frameNum: number; pngPath: string }[] = [];
  for (let t = effStart; t <= effEnd; t += step) {
    const ts = t.toFixed(1).replace(".", "_");
    const frameNum = Math.floor(t * FPS);
    const pngPath = path.join(tmpDir, `r-${ts}.png`);
    frameRequests.push({ t, ts, frameNum, pngPath });
  }

  // Render all stills in one batch (one bundle, or one studio-render run)
  await renderStills(
    projectDir,
    propsFor(projectDir, "proxy"),
    frameRequests.map((r) => ({ frame: r.frameNum, output: r.pngPath })),
    opts.engine,
    (done, total) => {
      if (process.stdout.isTTY) {
        process.stdout.clearLine(0);
        process.stdout.cursorTo(0);
        process.stdout.write(`Rendered ${done}/${total} frames`);
      }
    },
  );
  console.log();

  // Post-process: resize, label, collect reference frames
  for (const { t, ts, pngPath } of frameRequests) {
    if (!existsSync(pngPath)) {
      console.log(`⚠ Skipping frame at ${t}s (render failed)`);
      continue;
    }
    const label = `${t.toFixed(1)}s`;
    const jpgPath = path.join(tmpDir, `r-${ts}.jpg`);
    execSync(
      `magick "${pngPath}" -resize ${thumbW}x${thumbH} -font /System/Library/Fonts/Helvetica.ttc -pointsize ${labelSize} -fill white -stroke black -strokewidth 1 -gravity SouthWest -annotate +4+4 "${label}${hasRef ? " rendered" : ""}" -stroke none "${jpgPath}"`,
      { stdio: ["pipe", "pipe", "pipe"], cwd: ROOT },
    );
    renderedFrames.push(jpgPath);

    if (hasRef) {
      const refJpg = path.join(tmpDir, `ref-${ts}.jpg`);
      execSync(`ffmpeg -y -ss ${referenceTime(reference, t)} -i "${reference}" -frames:v 1 -q:v 2 "${refJpg}"`, {
        stdio: ["pipe", "pipe", "pipe"],
        cwd: ROOT,
      });
      execSync(
        `magick "${refJpg}" -resize ${thumbW}x${thumbH} -font /System/Library/Fonts/Helvetica.ttc -pointsize ${labelSize} -fill white -stroke black -strokewidth 1 -gravity SouthWest -annotate +4+4 "${label} reference" -stroke none "${refJpg}"`,
        { stdio: ["pipe", "pipe", "pipe"], cwd: ROOT },
      );
      referenceFrames.push(refJpg);
    }
  }

  if (renderedFrames.length === 0) {
    console.log("⚠ No frames rendered");
    execSync(`rm -rf "${tmpDir}"`, { cwd: ROOT });
    return;
  }

  const cols = Math.min(renderedFrames.length, maxCols);
  const outPath = path.join(screenshotsDir, `filmstrip-${start}-${end}s.jpg`);

  if (hasRef) {
    // Pairs: each rendered frame with the reference's beside it, wrapped so the sheet stays readable at any
    // number of frames (one long row of sixteen pairs was 10,000 px wide)
    const allFrames = renderedFrames.flatMap((f, i) => [`"${f}"`, `"${referenceFrames[i]}"`]).join(" ");
    const pairsPerRow = Math.max(1, Math.floor(2600 / (2 * (thumbW + 4))));
    execSync(
      `montage -font /System/Library/Fonts/Helvetica.ttc ${allFrames} -tile ${2 * pairsPerRow}x -geometry ${thumbW}x${thumbH}+2+2 "${outPath}"`,
      {
        stdio: ["pipe", "pipe", "pipe"],
        cwd: ROOT,
      },
    );
  } else {
    const allFrames = renderedFrames.map((f) => `"${f}"`).join(" ");
    execSync(
      `montage -font /System/Library/Fonts/Helvetica.ttc ${allFrames} -tile ${cols}x -geometry ${thumbW}x${thumbH}+2+2 "${outPath}"`,
      {
        stdio: ["pipe", "pipe", "pipe"],
        cwd: ROOT,
      },
    );
  }

  execSync(`rm -rf "${tmpDir}"`, { cwd: ROOT });
  console.log(`→ ${outPath}  (${renderedFrames.length} frames, step=${step}s, ${cols} cols, ${thumbW}x${thumbH})`);
}

export async function cmdCompare(
  seconds: number,
  example: string,
  opts: { captions?: boolean; engine?: Engine } = {},
): Promise<void> {
  const { projectDir, outDir: pipelineOutDir } = ensurePipeline(example);
  if (opts.captions) forceCaptions(pipelineOutDir, projectDir);
  const outDir = path.join(getOutDir(projectDir), "screenshots");
  mkdirSync(outDir, { recursive: true });

  const refVideo = referenceFor(projectDir);
  if (!refVideo) {
    console.error(
      "✗ No reference video: compare needs reference/<script>.mp4 (or reference.mp4 in an old-layout folder)",
    );
    process.exit(1);
  }

  const frameNum = Math.round(seconds * FPS);
  const renderedPng = path.join(outDir, "compare-rendered.png");
  await renderStills(
    projectDir,
    propsFor(projectDir, "proxy"),
    [{ frame: frameNum, output: renderedPng }],
    opts.engine,
  );

  const renderedJpg = path.join(outDir, "compare-rendered.jpg");
  execSync(`magick "${renderedPng}" "${renderedJpg}"`, {
    stdio: ["pipe", "pipe", "pipe"],
    cwd: ROOT,
  });

  const refJpg = path.join(outDir, "compare-reference.jpg");
  execSync(`ffmpeg -y -ss ${referenceTime(refVideo, seconds)} -i "${refVideo}" -frames:v 1 -q:v 2 "${refJpg}"`, {
    stdio: ["pipe", "pipe", "pipe"],
    cwd: ROOT,
  });

  const outPath = path.join(outDir, `compare-${seconds}s.jpg`);
  execSync(
    `montage -font /System/Library/Fonts/Helvetica.ttc "${renderedJpg}" "${refJpg}" -tile 2x1 -geometry 960x540+4+4 -set label '' "${outPath}"`,
    {
      stdio: ["pipe", "pipe", "pipe"],
      cwd: ROOT,
    },
  );
  execSync(
    `magick "${outPath}" -font /System/Library/Fonts/Helvetica.ttc -pointsize 28 -fill white -gravity NorthWest -annotate +20+8 "Rendered @ ${seconds}s" -gravity NorthEast -annotate +20+8 "Reference @ ${referenceTime(refVideo, seconds).toFixed(2)}s" "${outPath}"`,
    { stdio: ["pipe", "pipe", "pipe"], cwd: ROOT },
  );

  console.log(`→ ${outPath}`);
}

/**
 * Every deck cue, in the order it fires: when, what state it moves the deck to, the words it sits
 * on, and whether the deck is on screen. The review sheet for click placement.
 */
export function cmdCues(example: string): void {
  const { projectDir, outDir, timelinePath } = ensurePipeline(example);
  const timeline = JSON.parse(readFileSync(path.join(outDir, "timeline.json"), "utf-8")) as Timeline;
  const composition = JSON.parse(readFileSync(timelinePath, "utf-8")) as Composition;
  const built = collectBuilt(projectDir, outDir, timelinePath);
  const tokens = timeline.tokens;
  const clock = (ms: number) => `${Math.floor(ms / 60000)}:${((ms % 60000) / 1000).toFixed(1).padStart(4, "0")}`;
  // the script's decks, in declaration order (out/ may hold deck dirs from names since dropped)
  const ast = loadScript(projectDir).ast;
  const names = ast.videos.filter((v) => isDeckSrc(v.src)).map((v) => v.name ?? "default");

  for (const name of names) {
    const deck = built.decks[name];
    const shows = (ms: number) =>
      composition.layers.some((l) =>
        l.entries.some((e) => (e.props as Record<string, unknown>).src === deck.src && e.startMs <= ms && ms < e.endMs),
      );
    // the fold the deck was rendered from (deckClicks), cue by cue: pad and the settle before a cut
    // to the deck included, so the sheet shows each cue where it fires
    const src = ast.videos.find((v) => (v.name ?? "default") === name)?.src;
    const index = src ? deckIndex(path.resolve(projectDir, src)) : undefined;
    const cues = deckCues(timeline.actions, name, names, index);
    console.log(`\n  Deck ${name}: ${cues.length} cues\n`);
    for (const { action: a, atMs: at, slide, click } of cues) {
      const state = { slide, click };
      const w = tokens.findIndex((t) => t.startMs >= a.startMs);
      const before = tokens.slice(Math.max(0, w - 4), w).map((t) => t.text);
      const after = tokens.slice(w + 1, w + 6).map((t) => t.text);
      const words = w < 0 ? "" : `${before.join(" ")} **${tokens[w].text}** ${after.join(" ")}`.trim();
      const pad =
        a.padStart !== undefined && a.padStart !== DECK_PAD_MS ? ` pad=${(a.padStart / 1000).toFixed(2)}` : "";
      const cue = a.verb === "slide" ? `slide ${state.slide}${state.click ? `:${state.click}` : ""}` : a.verb;
      const at2 = stateLabel(index, slide, click);
      console.log(
        `  ${clock(at).padStart(7)}  ${at2.padEnd(Math.max(5, at2.length))} ${shows(at) ? " " : "·"} ${(cue + pad).padEnd(16)} ${words}`,
      );
    }
    console.log("\n  · = the deck is off screen at that moment\n");
  }
}

export function cmdExplain(seconds: number, example: string): void {
  const projectDir = resolveExample(example);
  const compositionPath = path.join(getOutDir(projectDir), "composition.json");
  if (!existsSync(compositionPath)) {
    console.error(`✗ Missing ${compositionPath} — run compile first`);
    process.exit(1);
  }

  const composition = JSON.parse(readFileSync(compositionPath, "utf-8")) as Composition;
  const timeMs = seconds * 1000;

  console.log(`\n  Active at ${seconds}s (${timeMs}ms)\n`);

  // Find active entries across all layers
  const active: {
    layer: string;
    component: string;
    startMs: number;
    endMs: number;
    props: Record<string, unknown>;
  }[] = [];
  for (const layer of composition.layers) {
    for (const entry of layer.entries) {
      if (timeMs >= entry.startMs && timeMs < entry.endMs) {
        active.push({
          layer: layer.name,
          component: entry.component,
          startMs: entry.startMs,
          endMs: entry.endMs,
          props: entry.props as Record<string, unknown>,
        });
      }
    }
  }

  if (active.length > 0) {
    for (const a of active) {
      const s = (a.startMs / 1000).toFixed(1);
      const e = (a.endMs / 1000).toFixed(1);
      const propsStr =
        Object.keys(a.props).length > 0
          ? "  " +
            Object.entries(a.props)
              .filter(([k]) => k !== "pages" && k !== "zoomSegments") // skip large arrays
              .map(([k, v]) => `${k}=${typeof v === "string" ? `"${v}"` : JSON.stringify(v)}`)
              .join(" ")
          : "";
      console.log(`  ${a.component.padEnd(14)} [${s}s – ${e}s]  (${a.layer})${propsStr}`);
    }
  } else {
    console.log("  (no active entries)");
  }

  console.log("");
}

export function cmdZoomGraph(example: string): void {
  const { outDir, timelinePath } = ensurePipeline(example);
  generateZoomGraph(timelinePath, path.join(outDir, "zoom-graph.svg"));
}

/**
 * Detect bad jump cuts: face-position jumps (from face-bounds), then expression snaps (a one-frame face
 * change with the head still; scripts/detect-snaps.py, cached per video) with whether each is hidden.
 * --fps re-runs face detection at a finer sample rate first.
 */
export function cmdFaceJumps(example: string, sampleFps?: number): void {
  const projectDir = resolveExample(example);
  const outDir = getOutDir(projectDir);
  const scriptContent = readFileSync(scriptFor(projectDir), "utf-8");
  const ast = resolveScriptPaths(parse(scriptContent), projectDir);

  // Re-run face detection at higher fps if requested
  if (sampleFps) {
    for (const vd of ast.videos) {
      const name = vd.name ?? "default";
      const videoPath = path.resolve(projectDir, vd.src);
      const fbName = faceBoundsFilename(name);
      console.log(`→ Running face detection on ${vd.src} at ${sampleFps}fps...`);
      execSync(
        `"${venvPythonOrExit(ROOT)}" scripts/generate-face-bounds.py "${videoPath}" --output "${fbName}" --out-dir "${outDir}" --fps ${sampleFps}`,
        { stdio: "inherit" },
      );
    }
  }

  // in output time, as the composition is: a cut video's samples go through its cut
  const faceSamplesMap = loadFaceSamples(ast.videos, projectDir, outDir);
  // Load composition for fullscreen/overlay info
  const compositionPath = path.join(outDir, "composition.json");
  if (!existsSync(compositionPath)) {
    console.error("No composition.json found — run compile first.");
    process.exit(1);
  }
  const composition = JSON.parse(readFileSync(compositionPath, "utf-8")) as Composition;
  const jumps = detectFaceJumps(faceSamplesMap, composition);
  if (jumps.length === 0) {
    console.log("No face jumps detected.");
  } else {
    console.log(`\nFound ${jumps.length} face jump(s) (sorted by severity):\n`);
    for (const j of jumps) {
      const t = j.timeMs / 1000;
      const min = Math.floor(t / 60);
      const sec = (t % 60).toFixed(1);
      const pct = (j.delta * 100).toFixed(0);
      console.log(`  ${j.videoName} @ ${min}:${sec.padStart(4, "0")}  Δ${pct}%`);
    }
  }
  reportSnaps(ast.videos, projectDir, outDir, composition);
}

function reportSnaps(
  videos: { name?: string | null; src: string; edits?: string | null; cuts?: string | null }[],
  projectDir: string,
  outDir: string,
  composition: Composition,
): void {
  const editMaps = loadEditMaps(videos, projectDir, Number.MAX_SAFE_INTEGER);
  for (const vd of videos) {
    const name = vd.name ?? "default";
    const videoPath = path.resolve(projectDir, vd.src);
    const snapsPath = path.join(outDir, `snaps-${name}.json`);
    if (!existsSync(snapsPath) || statSync(snapsPath).mtimeMs < statSync(videoPath).mtimeMs) {
      console.log(`→ Looking for expression snaps in ${vd.src}...`);
      const fb = path.join(outDir, faceBoundsFilename(name));
      execSync(
        `"${venvPythonOrExit(ROOT)}" scripts/detect-snaps.py "${videoPath}" --out "${snapsPath}"${existsSync(fb) ? ` --face-bounds "${fb}"` : ""}`,
        { stdio: "inherit", cwd: ROOT },
      );
    }
    const found = JSON.parse(readFileSync(snapsPath, "utf-8")) as { fps: number; snaps: Snap[] };
    const fps = found.fps;
    // found in the recording; the composition is in output time: a cut video's snaps go through its cut (the ones
    // in parts cut away are gone, and their frames become the output's)
    const editMap = editMaps[name];
    const snaps = editMap
      ? editMap
          .samplesToComposition(found.snaps)
          .map(({ keepMs: _keep, ...s }) => ({ ...s, frame: Math.round((s.timeMs * fps) / 1000) }))
      : found.snaps;
    if (snaps.length === 0) {
      console.log(`No expression snaps in ${name}.`);
      continue;
    }
    console.log(`\nExpression snaps in ${name} (one-frame face change, head still — a cut inside a pause):\n`);
    for (const s of classifySnaps(snaps, composition, fps)) {
      const at = `${(s.timeMs / 1000).toFixed(3)}s (frame ${s.frame}, ${s.ratio}×)`;
      const c = s.cover;
      const verdict =
        c.kind === "on-cut"
          ? `hidden: a change lands on the cut (${(c.changeMs / 1000).toFixed(3)}s)`
          : c.kind === "masked"
            ? "hidden: an overlay or another shot is on screen"
            : c.kind === "near"
              ? `SHOWS: nearest change is ${Math.abs(c.offsetFrames)} frame(s) ${c.offsetFrames > 0 ? "late" : "early"} (${(c.changeMs / 1000).toFixed(3)}s) — nudge its pad= onto the cut`
              : "SHOWS: nothing covers it — punch in on the cut (`> [n]: camera static zoom=1.15 pad=…`), a layout switch, or a card";
      console.log(`  ${at}  ${verdict}`);
    }
  }
}
