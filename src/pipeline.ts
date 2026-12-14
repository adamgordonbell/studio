// Motion Script pipeline orchestration
// Connects compiler stages (parse → resolve → flatten) with planner

import { ffprobe } from "./lib/ffprobe-memo";
import { snapToSeams } from "./compiler/seam-snap";
import { foldShotSyncs, stampLiveShots, stampShotLengths, stampShotZooms, videoLengthMs } from "./compiler/shot-sync";
import { stampChartData } from "./compiler/chart-data";
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { parse, ParseError } from "./compiler/parse";
import type { ScriptAST } from "./compiler/ast";
import { resolve } from "./compiler/resolve";
import { flatten } from "./compiler/flatten";
import { ensureProxies, ensureCutAudio } from "./compiler/proxies";
import { lipsyncState, pictureShiftMs } from "./tools/lipsync";
import { compileGrade, gradedByTake, whitenedByTake } from "./tools/grade";
import {
  applyEffects,
  currentProxy,
  effectsByPath,
  lookOf,
  readEffects,
  TEETH_DEFAULTS,
  type PictureEffects,
} from "./effects";
import { MouthUnavailableError } from "./tools/mouth";
import { matteQualityFor } from "./tools/matte";
import { ensureMouthAndMatte } from "./tools/onepass";
import type { Grade } from "./renderer/grade";
import { EditMap } from "./compiler/edit-map.js";
import type { TimeMap } from "./compiler/edit-map.js";
import { parseCutsFile } from "./compiler/cuts.js";
import { extractSpokenWords, syncResult, applyAlignment, loadCompositionTranscript } from "./compiler/sync";
import { planComposition } from "./planner/plan-composition";
import { applySfx, readSfxConfig } from "./sfx";
import { isLibrarySound } from "./sfx/library";
import { lintComposition, type LintWarning } from "./planner/lint";
import type { TranscriptCaption } from "./compiler/resolve";
import type { Timeline, FlatAction, FaceBoundsFile, FaceBoundsSample, VideoMask, PipBounds } from "./types/timeline";
import type { Composition, OverlayEntry, AudioProps, VideoProps, EntryTiming } from "./types/composition";
import { applyMattes, type AnalysisMode } from "./layers";
import { applyPhotoCards } from "./photo-cards";
import { FREEZE_SRC } from "./verb-registry";
import { applyParallax } from "./parallax";
import { applyCutouts } from "./tools/subject-lift";
import { applyCallouts } from "./callouts/resolve";
import { getOutDir, sharedOutDir, toPublicPath } from "./paths";
import {
  deckClicks,
  deckIndex,
  deckVideoPath,
  isDeckSrc,
  materializeDeck,
  type DeckClick,
  type MaterializeOptions,
} from "./deck/materialize";
import { faceBoxes, faceVarSlides, lastFaces, saveFaces, withFaces } from "./deck/face-vars";
import { FPS, sourcesIn, type EvalContext } from "./compositor/evaluate";
import { probeSources } from "./compositor/probe";
import { deckSlides } from "./deck/hash";
import { deckSceneDefaults } from "./deck/scene-defaults";
import { boldSceneDefaults } from "./deck/scene-defaults-bold";
import { unusedBoldAnchors } from "./compiler/unused-anchors";
import { deckSfx } from "./deck/sfx";
import { attachDeckBehind, attachDeckOver, behindFileFor, layRegionPips, overFileFor } from "./deck/over";
import { attachDeckClips, clipsIn, type PlacedClip } from "./deck/clip";
import { collapsedDeckCues, deckStepsPastClicks } from "./deck/cue-lint";

/** `shot <deck>` sits above the PiP (9), below the mask (10). */
const DECK_SHOT_Z = 9.5;
import { attachRegions, holeCutWindows, regionsFileFor, type RegionsFile } from "./regions/regions";
import { materializeGraphics } from "./graphic/materialize";
import { span } from "./lib/trace";
import { themePresets } from "./theme-dirs";
import { resolveFonts } from "./fonts";
import { applyLook, readLook } from "./look";
import { accentOf, projectDirOf, recordingKinds, resolveMedia, resolveScriptPaths } from "./project";
import { writeCompositionLock } from "./sidecars";

/** Derive the face-bounds JSON filename for a video name. */
/**
 * A recording's face samples, from recording time to output time through its cut: in output order (a cut can play
 * a later take first), once per time a stretch plays, none from the parts cut away, each stamped with the stretch
 * of output its take plays in (keepMs) so no lookup reaches across a seam into another take.
 */
export function faceSamplesToOutputTime(samples: FaceBoundsSample[], editMap: EditMap): FaceBoundsSample[] {
  return editMap.samplesToComposition(samples);
}

interface CutVideo {
  name?: string | null;
  src: string;
  edits?: string | null;
  cuts?: string | null;
}

/**
 * Each cut video's EditMap, by video name: its `edits=` keeps, or its `cuts=` drops over a recording
 * `sourceDurationMs` long (the last keep runs to there). `log` says what was loaded.
 */
export function loadEditMaps(
  videos: CutVideo[],
  projectDir: string,
  sourceDurationMs: number,
  log = false,
): Record<string, EditMap> {
  const editMaps: Record<string, EditMap> = {};
  for (const vd of videos) {
    const name = vd.name ?? "default";

    // Mutual exclusion check
    if (vd.edits && vd.cuts) {
      throw new Error(`VIDEO ${name} has both edits= and cuts=, use one or the other`);
    }

    if (vd.edits) {
      const editsPath = path.resolve(projectDir, vd.edits);
      if (existsSync(editsPath)) {
        editMaps[name] = EditMap.parseEditsFile(readFileSync(editsPath, "utf-8"));
        if (log) console.log(`Loaded edit map for ${name} from ${vd.edits} (${editMaps[name].keeps.length} keeps)`);
      } else {
        console.warn(`Warning: edits file not found: ${vd.edits}`);
      }
    } else if (vd.cuts) {
      const cutsPath = path.resolve(projectDir, vd.cuts);
      if (existsSync(cutsPath)) {
        const drops = parseCutsFile(readFileSync(cutsPath, "utf-8"));
        if (drops.length > 0) {
          editMaps[name] = EditMap.fromDrops(drops, sourceDurationMs);
          if (log) console.log(`Loaded ${drops.length} cut range(s) for ${name} from ${vd.cuts}`);
        }
      } else {
        console.warn(`Warning: cuts file not found: ${vd.cuts}`);
      }
    }
  }
  return editMaps;
}

/**
 * Each video's face samples (out/<face bounds file>, recording time) in output time, keyed by video name: the
 * samples of a cut video mapped through its cut (faceSamplesToOutputTime). For the commands that read a compile's
 * composition beside the face bounds (lint, face-jumps); compile maps its own.
 */
export function loadFaceSamples(
  videos: CutVideo[],
  projectDir: string,
  outDir: string,
): Record<string, FaceBoundsSample[]> {
  // a recording's samples stop where it does, so a cuts= list's last keep can run on without its length
  const editMaps = loadEditMaps(videos, projectDir, Number.MAX_SAFE_INTEGER);
  const out: Record<string, FaceBoundsSample[]> = {};
  for (const vd of videos) {
    const name = vd.name ?? "default";
    const fbPath = path.join(outDir, faceBoundsFilename(name));
    if (!existsSync(fbPath)) continue;
    const samples = (JSON.parse(readFileSync(fbPath, "utf-8")) as FaceBoundsFile).samples;
    out[name] = editMaps[name] ? faceSamplesToOutputTime(samples, editMaps[name]) : samples;
  }
  return out;
}

export function faceBoundsFilename(name: string): string {
  return name === "default" ? "face-bounds.json" : `face-bounds-${name}.json`;
}

/** The generated foreground mask (VP9+alpha silhouette, scripts/generate-mask.py) for a video name, under the out dir. */
export function foregroundFilename(name: string): string {
  return name === "default" ? "foreground.webm" : `foreground-${name}.webm`;
}

/** A VIDEO declaration as the mask steps see it. */
export interface MaskVideoDecl {
  name?: string | null;
  src: string;
  mask?: string;
}

/**
 * The videos `stack bg=blur` still needs a foreground mask generated for: every VIDEO that is a real
 * recording (a deck's video is drawn, and has no person to cut out), declares no mask= of its own,
 * and has no generated mask under the out dir yet.
 */
export function pendingForegroundMasks(
  videos: MaskVideoDecl[],
  outDir: string,
  scriptContent: string,
): { name: string; src: string; target: string }[] {
  if (!scriptContent.includes("bg=blur")) return [];
  const out: { name: string; src: string; target: string }[] = [];
  for (const vd of videos) {
    if (isDeckSrc(vd.src) || vd.mask) continue;
    const name = vd.name ?? "default";
    const target = path.join(outDir, foregroundFilename(name));
    if (existsSync(target)) continue;
    out.push({ name, src: vd.src, target });
  }
  return out;
}

/** Generated foreground masks found under the out dir, for the videos that declare no mask= (name → mask). */
export function autoForegroundMasks(
  videos: MaskVideoDecl[],
  projectDir: string,
  outDir: string,
): Record<string, VideoMask> {
  const masks: Record<string, VideoMask> = {};
  for (const vd of videos) {
    if (vd.mask || isDeckSrc(vd.src)) continue;
    const name = vd.name ?? "default";
    const file = path.join(outDir, foregroundFilename(name));
    if (existsSync(file)) masks[name] = { type: "video", src: toPublicPath(projectDir, file) };
  }
  return masks;
}

// ---------------------------------------------------------------------------
// Pure pipeline — no file I/O for primary inputs/outputs
// ---------------------------------------------------------------------------

interface CompilePipelineOptions {
  /** Project root directory (needed for mask resolution, proxy generation, stack folders, asset validation) */
  projectDir: string;
  /** the script's name: its keeps and needs in each recording's analysis store (src/store.ts) */
  script?: string;
  /** whether compile waits for the person matte its layout draws through (src/layers.ts AnalysisMode) */
  analysis?: AnalysisMode;
  /** Output directory (needed for proxy generation and legacy mask detection) */
  outDir: string;
  /** When true, transcript is already in composition time — skip edit/cut application to transcript.
   *  Set when the caller (compile()) has already derived the composition transcript from source-transcript + edits. */
  transcriptAlreadyEdited?: boolean;
  /** The default video's length; the composition runs to its end, not just to the last word. */
  videoDurationMs?: number;
  /**
   * Make the proxies the commands that read them want (src/compiler/proxies.ts). The composition names the
   * recordings either way; a full-quality render never reads a proxy, so its compile makes none.
   */
  buildProxies?: boolean;
  /** The output's renderScale (OUTPUT 4k → 2): decks are captured at it, so their slides aren't upscaled. */
  deckScale?: number;
  /**
   * Stop once each deck's clicks are known, before any deck is captured or anything is planned or written
   * (`motion migrate-clicks`). `"bold"` compiles under the old scene rule, where a bold phrase with no cue clicks
   * (src/deck/scene-defaults-bold.ts), and reports each such click through `onBoldClick`.
   */
  deckClicksOnly?:
    | { sceneRule: "italic" }
    | { sceneRule: "bold"; onBoldClick: (row: number, anchor: number, word: string) => void };
}

interface CompilePipelineResult {
  timeline: Timeline;
  composition: Composition;
  durationMs: number;
  warnings: LintWarning[];
}

/** What `deckClicksOnly` compiles to: each deck's states over time (deckClicks), by deck name */
export interface DeckClicksResult {
  deckClicks: Record<string, DeckClick[]>;
}

/**
 * Core compilation pipeline: AST + transcript → timeline + composition.
 *
 * Takes already-loaded data (no file reads for primary inputs, no file writes).
 * Still requires projectDir/outDir for intermediate I/O steps (proxy generation,
 * mask file resolution, stack folder listing, asset validation).
 */
function compilePipeline(
  ast: ScriptAST,
  transcript: TranscriptCaption[],
  faceSamplesMap: Record<string, FaceBoundsSample[]>,
  dimensions: { width: number; height: number },
  options: CompilePipelineOptions & { deckClicksOnly: NonNullable<CompilePipelineOptions["deckClicksOnly"]> },
): DeckClicksResult;
function compilePipeline(
  ast: ScriptAST,
  transcript: TranscriptCaption[],
  faceSamplesMap: Record<string, FaceBoundsSample[]>,
  dimensions: { width: number; height: number },
  options: CompilePipelineOptions,
): CompilePipelineResult;
function compilePipeline(
  ast: ScriptAST,
  transcript: TranscriptCaption[],
  faceSamplesMap: Record<string, FaceBoundsSample[]>,
  dimensions: { width: number; height: number },
  options: CompilePipelineOptions,
): CompilePipelineResult | DeckClicksResult {
  const { projectDir, outDir } = options;

  // Load edit/cut files and build EditMaps per video
  const lastWordEndMs = transcript.length > 0 ? transcript[transcript.length - 1].endMs : 0;
  const sourceDurationMs = Math.max(lastWordEndMs, options.videoDurationMs ?? 0);
  const editMaps = loadEditMaps(ast.videos, projectDir, sourceDurationMs, true);

  // Apply edits to transcript before resolve — filter dropped words, remap timestamps.
  // Skip if transcript was already derived from source-transcript + edits by the caller.
  const defaultVideoName = ast.videos[0].name ?? "default";
  let processedTranscript = transcript;
  if (!options.transcriptAlreadyEdited && editMaps[defaultVideoName]) {
    processedTranscript = editMaps[defaultVideoName].applyToTranscript(transcript);
    console.log(`Applied edits: ${transcript.length} → ${processedTranscript.length} transcript words`);
  }

  // Resolve AST + transcript → internal phrase-shaped timeline
  const compilerTimeline = resolve(ast, processedTranscript);
  // A bold phrase with no cue does nothing: say so (src/compiler/unused-anchors.ts)
  const scriptWarnings = unusedBoldAnchors(
    ast,
    compilerTimeline.phrases.flatMap((p) => p.tokens),
  );
  // Deck scenes: italic phrases click, the slide's exit step plays as the deck leaves (src/deck/scene-defaults.ts)
  const sceneDecks = ast.videos
    .filter((v) => isDeckSrc(v.src))
    .map((v) => ({
      name: v.name ?? "default",
      index: deckIndex(path.resolve(projectDir, v.src)),
      ...(v.pad !== undefined ? { padMs: Number(v.pad) * 1000 } : {}),
    }));
  const rule = options.deckClicksOnly;
  if (rule?.sceneRule === "bold") boldSceneDefaults(compilerTimeline.phrases, sceneDecks, rule.onBoldClick);
  else scriptWarnings.push(...deckSceneDefaults(compilerTimeline.phrases, sceneDecks));
  // Slide sounds: a slide's frontmatter `sfx:` plays wherever a cue lands on it (src/deck/sfx.ts)
  deckSfx(compilerTimeline.phrases, sceneDecks, (name) => {
    for (const dir of ["sfx", "media/sfx", "brand/sfx"])
      for (const ext of [".mp3", ".wav", ".m4a", ""]) {
        const rel = path.join(dir, name + ext);
        if (existsSync(path.join(projectDir, rel)) && statSync(path.join(projectDir, rel)).isFile()) return rel;
      }
    return undefined;
  });

  // Hide Descript cuts: picture changes near a seam move onto it (src/compiler/seam-snap.ts).
  // STUDIO_SEAM_SNAP=0 turns it off.
  if (process.env.STUDIO_SEAM_SNAP !== "0") {
    const seams = Object.values(editMaps).flatMap((m) => m.keeps.slice(1).map((k) => k.compositionStartMs));
    // a `shot <deck>` stays on its word: its slide cue fires there, and the deck isn't a cut in the host's face
    const deckSrcNames = new Set(ast.videos.filter((v) => isDeckSrc(v.src)).map((v) => v.name ?? "default"));
    const snapped = snapToSeams(
      compilerTimeline.phrases,
      seams,
      (a) => a.verb === "shot" && deckSrcNames.has((a as { src?: string }).src ?? ""),
    );
    const clock = (ms: number) => `${Math.floor(ms / 60000)}:${((ms % 60000) / 1000).toFixed(2).padStart(5, "0")}`;
    for (const s of snapped) console.log(`Seam snap: ${s.verb} ${clock(s.fromMs)} → ${clock(s.toMs)} (hides the cut)`);
  }

  // Word-timed kit graphics: render each `graphic` with its beats and turn it into a plain
  // overlay/shot on the file, before proxies see it (src/graphic/materialize.ts).
  span("graphics", () => {
    materializeGraphics({ phrases: compilerTimeline.phrases, kit: ast.kit, projectDir, outDir });
  });
  // Word-synced shots: fold each `sync` into the shot above it (src/compiler/shot-sync.ts).
  foldShotSyncs(compilerTimeline.phrases);
  stampShotLengths(compilerTimeline.phrases, projectDir);
  stampLiveShots(
    compilerTimeline.phrases,
    projectDir,
    ast.videos.map((v) => ({ ...v, faces: faceSamplesMap[v.name ?? "default"] })),
  );
  stampShotZooms(compilerTimeline.phrases, projectDir);
  // charts whose data is a CSV next to the script (docs/charts.md)
  stampChartData(compilerTimeline.phrases, projectDir);

  // Resolve per-video masks: read .json files into structured data, keep .webm as paths.
  const rawMasks = compilerTimeline.rawMasks;
  const resolvedMasks: Record<string, VideoMask> = {};
  if (rawMasks) {
    for (const [videoName, maskPath] of Object.entries(rawMasks)) {
      if (maskPath.endsWith(".json")) {
        const absPath = path.resolve(projectDir, maskPath);
        if (existsSync(absPath)) {
          const raw = JSON.parse(readFileSync(absPath, "utf-8")) as { pixels: PipBounds };
          resolvedMasks[videoName] = { type: "clip", bounds: raw.pixels };
        }
      } else {
        resolvedMasks[videoName] = { type: "video", src: maskPath };
      }
    }
  }
  // Generated masks (out/foreground[-<name>].webm) for the videos that declare none
  Object.assign(resolvedMasks, autoForegroundMasks(ast.videos, projectDir, outDir));
  compilerTimeline.masks = Object.keys(resolvedMasks).length > 0 ? resolvedMasks : undefined;

  // Legacy fallback: auto-detect foreground.webm if no masks declared
  if (!compilerTimeline.masks) {
    const foregroundPath = path.join(outDir, "foreground.webm");
    if (existsSync(foregroundPath)) {
      compilerTimeline.mask = toPublicPath(projectDir, foregroundPath);
    }
  }

  // Adjust duration for edits — the transcript-based durationMs is already in composition time
  // since we applied edits before resolve. But we need a proper compositionDuration if edits exist.
  if (editMaps[defaultVideoName]) {
    compilerTimeline.durationMs = editMaps[defaultVideoName].compositionDuration();
  } else if (options.videoDurationMs) {
    // No edits: the video plays to its own end (the tail after the last word, and a last word
    // whose transcript end is early)
    compilerTimeline.durationMs = Math.max(compilerTimeline.durationMs, options.videoDurationMs);
  }

  console.log(`Parsed ${compilerTimeline.phrases.length} phrases from script`);
  console.log(`Transcript has ${processedTranscript.length} tokens`);

  // A cut recording is played piece by piece, each from where it starts in the recording, and its sound from one
  // pre-cut audio file (postProcessEdits, cutAudioEntries). The composition names the recordings themselves; a
  // command that reads proxies swaps their paths in just before it renders (src/commands/pipeline.ts, propsFor).
  // Lip sync: a recording whose picture was measured early or late against its voice (<video>.sync.json,
  // `motion lipsync --write`) is played with the picture moved by that much: each piece starts that much later in
  // the recording (applyPictureShifts).
  const shifts: Record<string, number> = {};
  for (const vd of ast.videos) {
    if (isDeckSrc(vd.src)) continue;
    const ms = pictureShiftMs(path.resolve(projectDir, vd.src));
    if (ms) shifts[vd.src] = ms;
  }
  // a camera recording nobody measured plays as it came: say so (the shorts' recordings were each ~110 ms late)
  const unmeasured = [
    ...new Set(
      ast.videos
        .filter((vd) => !isDeckSrc(vd.src))
        .map((vd) => path.resolve(projectDir, vd.src))
        .filter((f) => lipsyncState(f)?.text === "not measured"),
    ),
  ];
  for (const f of unmeasured)
    console.warn(
      `⚠ lip sync of ${path.relative(projectDir, f)} not measured: it plays as recorded (studio lipsync <script> --write measures it, and compiles then move the picture)`,
    );

  const videoPaths: string[] = Object.values(compilerTimeline.videos);
  if (compilerTimeline.mask) videoPaths.push(compilerTimeline.mask);
  if (compilerTimeline.masks) {
    for (const m of Object.values(compilerTimeline.masks)) {
      if (m.type === "video") videoPaths.push(m.src);
    }
  }
  for (const phrase of compilerTimeline.phrases) {
    for (const action of phrase.actions) {
      if ((action.verb === "shot" || action.verb === "overlay") && action.src) {
        videoPaths.push(action.src);
      }
    }
  }
  if (options.buildProxies) span("proxies", () => ensureProxies(videoPaths, projectDir, outDir, { build: true }));

  // Flatten: phrases → timeline (planner resolves per-video mask selection)
  const timeline = flatten(
    compilerTimeline.phrases,
    compilerTimeline.videos,
    compilerTimeline.durationMs,
    compilerTimeline.mask,
    compilerTimeline.masks,
  );

  // main and head share one edit list: each seam once
  timeline.seamsMs = [
    ...new Set(Object.values(editMaps).flatMap((m) => m.keeps.slice(1).map((k) => k.compositionStartMs))),
  ].sort((a, b) => a - b);

  // An end card holds past the last word: a full-frame graphic with its own `dur=` that runs past the
  // end makes the video longer (silence under it), rather than being cut off where the words stop.
  for (const a of timeline.actions) {
    const x = a as { verb: string; pos?: string; dur?: number; padStart?: number; startMs: number };
    if ((x.verb !== "graphic" && x.verb !== "overlay") || x.pos !== "full" || x.dur == null) continue;
    const end = Math.round(x.startMs + (x.padStart ?? 0) + x.dur);
    if (end > timeline.durationMs) {
      console.log(
        `End card holds to ${(end / 1000).toFixed(1)}s (words end ${(timeline.durationMs / 1000).toFixed(1)}s)`,
      );
      timeline.durationMs = end;
      compilerTimeline.durationMs = end;
    }
  }

  // Materialize deck tracks (VIDEO <name> <slides>.md): fold their slide/click actions into deck
  // states and render the deck to video, then treat it as any other video track.
  const decks = ast.videos.filter((v) => isDeckSrc(v.src));
  const deckNames = decks.map((v) => v.name ?? "default");
  const deckRegions: Record<string, RegionsFile> = {};
  // deck video (as the video entries name it) → its over pass, for decks that draw over their regions' videos
  const deckOvers: Record<string, string> = {};
  // deck video → its behind pass (<Behind>), for decks that draw behind the person in a hole
  const deckBehinds: Record<string, string> = {};
  // deck video → the clips its slides declare (<Clip src=…>), which Studio plays in their regions
  const deckClipsBy: Record<string, { regions: RegionsFile; clips: PlacedClip[] }> = {};
  // decks whose slides use the face box: what they were captured with, to measure again after planning
  const deckFaces: {
    opts: Omit<MaterializeOptions, "clicks">;
    clicks: DeckClick[];
    wants: (slide: number) => boolean;
  }[] = [];
  if (
    decks.length === 0 &&
    timeline.actions.some((a) => a.verb === "slide" || a.verb === "click" || a.verb === "step")
  ) {
    throw new Error("slide/click cues need a deck: declare one with VIDEO <name> <path/to/slides.md>");
  }
  // `shot <deck> [slide=<name>]`: show the deck full frame for the cue's range (or dur=), on the composition's
  // clock (the deck video covers the whole timeline), above the PiP and captions like a section card; slide= goes
  // to that slide as it starts. It isn't planned as a shot (a camera switch under it doesn't end it): taken out of
  // the timeline here, added as its own layer after planning. A slide with `seeThrough: true` shows only what it
  // draws in <Over> (its over pass, with alpha), so the footage shows wherever the slide is transparent.
  const deckShots: (OverlayEntry & { deck: string })[] = [];
  if (decks.length > 0) {
    const slideCues: FlatAction[] = [];
    timeline.actions = timeline.actions.filter((a) => {
      if (a.verb !== "shot" || !deckNames.includes(a.src!)) return true;
      const deck = a.src!;
      const startMs = a.startMs + (typeof a.padStart === "number" ? a.padStart : 0);
      const endMs = Math.min(timeline.durationMs, a.dur != null ? startMs + a.dur : (a.endMs ?? startMs));
      if (endMs <= startMs) throw new Error(`shot ${deck}: give it a word range or dur=`);
      const props: Record<string, unknown> = { sync: [{ atMs: 0, srcMs: startMs }], durationMs: endMs - startMs };
      if (typeof a.slide === "string") {
        slideCues.push({ verb: "slide", slideName: a.slide, click: 0, deck, startMs, padStart: 0, noSettle: true });
        const vd = decks.find((v) => (v.name ?? "default") === deck);
        const fm =
          vd && deckSlides(path.resolve(projectDir, vd.src))?.slides.find((x) => x.frontmatter.name === a.slide);
        if (fm?.frontmatter.seeThrough === true) props.seeThrough = true;
      }
      deckShots.push({ startMs, endMs, component: "shot", props, deck });
      return false;
    });
    if (slideCues.length) {
      timeline.actions.push(...slideCues);
      timeline.actions.sort((x, y) => x.startMs - y.startMs); // stable: same-time actions keep their order
    }
  }
  if (options.deckClicksOnly)
    return {
      deckClicks: Object.fromEntries(
        decks.map((vd) => {
          const name = vd.name ?? "default";
          return [name, deckClicks(timeline.actions, name, deckNames, deckIndex(path.resolve(projectDir, vd.src)))];
        }),
      ),
    };
  if (decks.length > 0) {
    // a slide whose steps run past its clicks: a script that steps there would fail at the capture, after the build
    const deckIndexOf = (name: string) => {
      const vd = decks.find((v) => (v.name ?? "default") === name);
      return vd ? deckIndex(path.resolve(projectDir, vd.src)) : undefined;
    };
    const pastClicks = deckStepsPastClicks(timeline.actions, deckNames, deckIndexOf);
    const reached = pastClicks.filter((w) => w.message.includes("the script reaches"));
    if (reached.length) throw new Error(reached.map((w) => w.message).join("\n"));
    scriptWarnings.push(...pastClicks);
    for (const vd of decks) {
      const name = vd.name ?? "default";
      let clicks = deckClicks(timeline.actions, name, deckNames, deckIndex(path.resolve(projectDir, vd.src)));
      const deckOpts: Omit<MaterializeOptions, "clicks"> = {
        name,
        src: vd.src,
        projectDir,
        outDir,
        durationMs: timeline.durationMs,
        width: dimensions.width,
        height: dimensions.height,
        scale: options.deckScale,
        query: vd.query,
      };
      // a deck that places things by the face box (--face-x/y/w/h) is captured with the last compile's boxes; they
      // are measured again once the composition is planned (below)
      const faceWants = faceVarSlides(path.resolve(projectDir, vd.src));
      if (faceWants) {
        clicks = withFaces(clicks, lastFaces(deckVideoPath(deckOpts), clicks));
        deckFaces.push({ opts: deckOpts, clicks, wants: faceWants });
      }
      const video = span("deck", () => materializeDeck({ ...deckOpts, clicks }), { deck: vd.src });
      captionsOffSlides(timeline, name, clicks, deckSlides(path.resolve(projectDir, vd.src))?.slides ?? []);
      // rendered seekable (-g 6), so it needs no proxy
      timeline.videos[name] = toPublicPath(projectDir, video);
      const regions = regionsFileFor(video);
      if (existsSync(regions)) deckRegions[name] = JSON.parse(readFileSync(regions, "utf8")) as RegionsFile;
      const clips = deckRegions[name] ? clipsIn(deckRegions[name]) : [];
      if (clips.length) {
        const files = clips.map((c) => resolveMedia(projectDir, c.src));
        for (const [i, f] of files.entries())
          if (!existsSync(path.resolve(projectDir, f)))
            throw new Error(`deck ${name}: <Clip src="${clips[i].src}"> is not a file in the project`);
        if (options.buildProxies) ensureProxies(files, projectDir, outDir, { build: true });
        deckClipsBy[timeline.videos[name]] = {
          regions: deckRegions[name],
          clips: clips.map((c, i) => ({
            ...c,
            file: files[i],
            srcDurationMs: videoLengthMs(path.resolve(projectDir, files[i])),
          })),
        };
      }
      const over = overFileFor(video);
      if (existsSync(over)) deckOvers[timeline.videos[name]] = toPublicPath(projectDir, over);
      const behind = behindFileFor(video);
      if (existsSync(behind)) deckBehinds[timeline.videos[name]] = toPublicPath(projectDir, behind);
    }
  }

  // Resolve stack folders → image lists
  resolveStackFolders(timeline, projectDir);

  // Sound effects (docs/sfx.md): an `sfx <name>` naming no file of the project's but a library sound is played by
  // the sfx bus (applySfx, below), not as an audio entry of its own
  const librarySfx = takeLibrarySfx(timeline, projectDir);

  // Validate all referenced assets exist on disk
  validateAssets(timeline, projectDir);

  // Remap face bounds from source time → composition time via EditMap. The planner looks them up in composition
  // time; it was also handed a composition → source lookup until 2026-11-25, so a cut recording's faces were
  // looked up at the wrong time (mapped twice).
  for (const [videoName, samples] of Object.entries(faceSamplesMap)) {
    const editMap = editMaps[videoName];
    if (editMap) faceSamplesMap[videoName] = faceSamplesToOutputTime(samples, editMap);
  }

  // Plan: timeline → composition
  let composition = span("plan", () =>
    planComposition({
      timeline,
      presets: themePresets(projectDir),
      ...(accentOf(projectDir) ? { accent: accentOf(projectDir) } : {}),
      faceSamplesMap,
      width: dimensions.width,
      height: dimensions.height,
    }),
  );

  // Post-process: split entries at edit boundaries, stamp where each starts in its recording.
  // a generated mask (.webm) is made from its recording, so it is cut and shifted with it
  const maskSrcs: Record<string, string> = {};
  for (const [name, m] of Object.entries(timeline.masks ?? {})) if (m.type === "video") maskSrcs[name] = m.src;
  if (Object.keys(editMaps).length > 0)
    composition = postProcessEdits(composition, editMaps, timeline.videos, { maskSrcs });
  composition = cutAudioEntries(composition, editMaps, timeline.videos, (src, editMap) =>
    span(
      "cut audio",
      () =>
        ensureCutAudio(
          src,
          editMap.keeps.map((k) => ({ startMs: k.sourceStartMs, endMs: k.sourceEndMs })),
          projectDir,
          outDir,
        ),
      { audio: src },
    ),
  );
  const shiftsByPath: Record<string, number> = { ...shifts };
  for (const vd of ast.videos) {
    const name = vd.name ?? "default";
    if (shifts[vd.src] && maskSrcs[name]) shiftsByPath[maskSrcs[name]] = shifts[vd.src];
  }
  composition = applyPictureShifts(composition, shiftsByPath);
  // The look (src/look.ts, docs/themes.md § Look): the brand theme's and studio.yaml's photo-card and type colours,
  // and the video-wide glow, stamped on those entries
  composition = applyLook(composition, readLook(projectDir));
  // Sound effects cued by graphics (src/sfx/, docs/sfx.md): off unless studio.yaml has `sfx: auto` or a cue asks
  composition = span(
    "sfx",
    () =>
      applySfx(composition, {
        projectDir,
        outDir,
        config: readSfxConfig(projectDir),
        explicit: librarySfx,
        deck: timeline.actions
          .filter((a) => a.verb === "slide" || a.verb === "click" || a.verb === "step")
          .map((a) => ({ verb: a.verb, startMs: firesAt(a), ...(typeof a.sfx === "string" ? { sfx: a.sfx } : {}) })),
        reservedMs: timeline.actions.filter((a) => a.verb === "sfx").map(firesAt),
        toPublicPath: (abs) => toPublicPath(projectDir, abs),
      }).composition,
  );
  // Grade: a recording with a <video>.grade.json (`motion grade --write`), or one studio.yaml calls a camera
  // (measured here when it has none), is played through its colour curve, on every entry that plays it and on the
  // mask cut from it; `grade=off` on its VIDEO line plays it as it is (src/tools/grade.ts gradeAction)
  const gradesByPath: Record<string, Grade> = {};
  const kinds = recordingKinds(projectDir);
  const fxConfig = effectsByPath(readEffects(projectDir), ast.videos, (n) => resolveMedia(projectDir, n));
  for (const src of new Set(videoPaths)) {
    if (isDeckSrc(src)) continue;
    const abs = path.resolve(projectDir, src);
    const vd = ast.videos.find((v) => v.src === src);
    const edit = vd ? editMaps[vd.name ?? "default"] : undefined;
    const g = span("grade", () =>
      compileGrade(abs, {
        name: vd?.name ?? path.basename(src),
        kind: kinds[path.normalize(src)],
        off: vd?.grade === "off" || fxConfig[src]?.grade?.balance === "off",
        baked: gradedByTake(abs, [
          path.dirname(abs),
          ...(vd?.edits ? [path.dirname(path.resolve(projectDir, vd.edits))] : []),
        ]),
        keepsMs: edit?.keeps.map((k) => [k.sourceStartMs, k.sourceEndMs] as [number, number]),
      }),
    );
    if (g) gradesByPath[src] = g;
  }
  for (const vd of ast.videos) {
    const g = gradesByPath[vd.src];
    if (g && maskSrcs[vd.name ?? "default"]) gradesByPath[maskSrcs[vd.name ?? "default"]] = g;
  }
  composition = applyGrades(composition, gradesByPath);
  // Effects (studio.yaml `effects:`, src/effects.ts, docs/effects.md): a look and teeth whitening per recording,
  // drawn by the native renderer as shaders. Teeth reads the recording's mouth track, analysed here the first time
  // (and for any stretch of a grown cut) and kept by its picture hash.
  const fxByPath: Record<string, PictureEffects> = {};
  for (const [src, cfg] of Object.entries(fxConfig)) {
    const abs = path.resolve(projectDir, src);
    const vd = ast.videos.find((v) => v.src === src);
    const fx: PictureEffects = { look: lookOf(cfg.grade) };
    const baked = cfg.teeth
      ? whitenedByTake(abs, [
          path.dirname(abs),
          ...(vd?.edits ? [path.dirname(path.resolve(projectDir, vd.edits))] : []),
        ])
      : undefined;
    if (baked)
      console.warn(
        `⚠ effects: ${path.basename(src)} has whitening ${baked} baked in (its take record): teeth not applied again`,
      );
    else if (cfg.teeth && existsSync(abs)) {
      const edit = vd ? editMaps[vd.name ?? "default"] : undefined;
      try {
        // a camera's person matte is made over every kept stretch anyway: on Apple silicon, in the same pass
        // (src/tools/onepass.ts)
        const camera = kinds[path.normalize(src)] === "camera";
        const file = span("mouth track", () =>
          ensureMouthAndMatte(abs, {
            analysisDir: sharedOutDir(projectDir, outDir, "analysis"),
            readFrom: currentProxy(projectDir, outDir, src),
            keepsMs: edit?.keeps.map((k) => [k.sourceStartMs, k.sourceEndMs] as [number, number]),
            matte: camera ? { quality: matteQualityFor(false) } : undefined,
            log: (s) => {
              console.log(s);
            },
          }),
        );
        fx.teeth = { ...TEETH_DEFAULTS, ...cfg.teeth, track: toPublicPath(projectDir, file) };
      } catch (err) {
        if (!(err instanceof MouthUnavailableError)) throw err;
        console.log(`Teeth: ${path.basename(src)} is not whitened: ${err.message}`);
      }
    }
    fxByPath[src] = fx;
    if (vd && maskSrcs[vd.name ?? "default"]) fxByPath[maskSrcs[vd.name ?? "default"]] = fx;
  }
  composition = applyEffects(composition, fxByPath);
  // look=cutout collages: each image's subject lifted out (docs/image-collage.md), drawn in its place
  composition = span("cut-outs", () =>
    applyCutouts(composition, {
      projectDir,
      analysisDir: sharedOutDir(projectDir, outDir, "analysis"),
      publicPath: (abs) => toPublicPath(projectDir, abs),
      log: (s) => {
        console.log(s);
      },
    }),
  );
  // The analysis store (src/store.ts): what each recording's cut keeps, for the person matte made of every kept
  // stretch of a camera in the background; and layers behind the person (docs/layers.md), drawn through it
  const storeKeeps: Record<string, [number, number][]> = {};
  const eager = new Set<string>();
  for (const src of new Set(videoPaths)) {
    if (isDeckSrc(src)) continue;
    const vd = ast.videos.find((v) => v.src === src);
    const edit = vd ? editMaps[vd.name ?? "default"] : undefined;
    if (edit) storeKeeps[src] = edit.keeps.map((k) => [k.sourceStartMs, k.sourceEndMs]);
    if (kinds[path.normalize(src)] === "camera") eager.add(src);
  }
  const storeOpts = {
    script: options.script,
    analysis: options.analysis,
    keeps: storeKeeps,
    eager,
  };
  composition = span("person matte", () =>
    applyMattes(composition, {
      projectDir,
      outDir,
      ...storeOpts,
      // its proxy, when one is already made (a full-quality render's compile makes none: the recording is read)
      readFrom: (src) => ensureProxies([src], projectDir, outDir)[src],
      log: (s) => {
        console.log(s);
      },
    }),
  );
  // Photo cards (docs/photo-cards.md): each photo's person matte, and its coverage for the layout
  composition = span("photo cards", () =>
    applyPhotoCards(composition, {
      projectDir,
      outDir,
      log: (s) => {
        console.log(s);
      },
    }),
  );
  // The camera move with depth (docs/parallax.md): a clean plate of the room for the recordings it moves
  composition = span("parallax plate", () =>
    applyParallax(composition, {
      projectDir,
      outDir,
      readFrom: (src) => ensureProxies([src], projectDir, outDir)[src],
      log: (s) => {
        console.log(s);
      },
    }),
  );
  // Every edited video: a switch's incoming half may not reach past its keep
  if (Object.keys(editMaps).length > 0) {
    composition = stampSwitchHandles(composition, editMaps, timeline.videos);
  }

  // Shots and PiPs in a deck's regions: each entry gets its region's boxes over its window
  attachDeckClips(composition, deckClipsBy);
  attachRegions(
    composition,
    deckRegions,
    new Set(Object.values(deckClipsBy).flatMap((d) => d.clips.map((c) => c.id))),
    Object.fromEntries(Object.keys(deckRegions).map((n) => [n, timeline.videos[n]])),
  );
  attachDeckOver(composition, deckOvers);
  attachDeckBehind(composition, deckBehinds);
  pipUnderDeck(composition, deckShots);
  layRegionPips(composition);
  // The deck's behind pass and its cut-out holes need the person matte of the camera in the hole. They are only
  // known now (the deck is materialized, its regions attached), after the matte pass above: run it again for them
  // (made mattes are cached, so the first pass's are not made twice).
  const cutWindows = holeCutWindows(deckRegions);
  if (Object.keys(deckBehinds).length || cutWindows.length)
    composition = span("person matte (deck)", () =>
      applyMattes(composition, {
        projectDir,
        outDir,
        ...storeOpts,
        readFrom: (src) => ensureProxies([src], projectDir, outDir)[src],
        extraPerson: cutWindows,
        log: (s) => {
          console.log(s);
        },
      }),
    );
  if (deckShots.length) {
    const entries = deckShots.map(({ deck, ...e }) => {
      const over = deckOvers[timeline.videos[deck]];
      if (!e.props.seeThrough) return { ...e, props: { ...e.props, src: timeline.videos[deck] } };
      if (!over) throw new Error(`shot ${deck}: its slide is seeThrough, but the deck draws nothing in <Over>`);
      const props = { src: over, fromMs: e.startMs, durMs: e.endMs - e.startMs, fadeInMs: 0, fadeOutMs: 0 };
      return { ...e, component: "deck-over", props };
    });
    composition.layers.push({ name: "deck-shot", zIndex: DECK_SHOT_Z, entries });
    composition.layers.sort((a, b) => a.zIndex - b.zIndex);
  }

  // The face box per click for decks that place things by it (src/deck/face-vars.ts), measured through the planned
  // composition; the deck is captured again, only the clicks whose box moved, when it differs from the one it had
  if (deckFaces.length)
    span("deck face boxes", () => {
      measureDeckFaces(composition, deckFaces, faceSamplesMap, timeline.videos, projectDir);
    });

  stampAudioChannels(composition, projectDir);
  stampCoverFrac(composition, projectDir);
  // Marks on screenshot cards and the frame (docs/callouts.md): each tied to its card, its text found by OCR
  composition = span("callouts", () =>
    applyCallouts(composition, {
      projectDir,
      outDir,
      log: (s) => {
        console.log(s);
      },
    }),
  );
  // the font files the text is drawn in, with their hashes (docs/fonts.md)
  Object.assign(composition, resolveFonts(projectDir));

  // Lint composition for timing conflicts, and deck cues that fire too close together to be seen
  const warnings = [...scriptWarnings, ...lintComposition(composition, timeline.actions, faceSamplesMap)];
  if (decks.length)
    warnings.push(
      ...collapsedDeckCues(
        timeline.actions,
        deckNames,
        (name) => {
          const vd = decks.find((v) => (v.name ?? "default") === name);
          return vd ? deckIndex(path.resolve(projectDir, vd.src)) : undefined;
        },
        { tokens: timeline.tokens },
      ),
    );
  if (warnings.length > 0) {
    console.warn(`\n⚠ ${warnings.length} composition warning(s):`);
    for (const w of warnings) {
      console.warn(`  [${w.rule}] ${w.message}`);
    }
  }

  return {
    timeline,
    composition,
    durationMs: compilerTimeline.durationMs,
    warnings,
  };
}

/** Measure each face-variable deck's boxes (faceBoxes), keep them, and capture again where they moved. */
function measureDeckFaces(
  composition: Composition,
  jobs: { opts: Omit<MaterializeOptions, "clicks">; clicks: DeckClick[]; wants: (slide: number) => boolean }[],
  faceSamplesMap: Record<string, FaceBoundsSample[]>,
  videos: Record<string, string>,
  projectDir: string,
): void {
  // the face samples by the path the pictures play (composition time)
  const bySrc: Record<string, FaceBoundsSample[]> = {};
  for (const [name, samples] of Object.entries(faceSamplesMap)) if (videos[name]) bySrc[videos[name]] = samples;
  let ctx: EvalContext;
  try {
    ctx = { sources: probeSources(sourcesIn(composition).video, projectDir), fps: FPS };
  } catch (err) {
    console.warn(`⚠ deck face boxes not measured: ${(err as Error).message.split("\n")[0]}`);
    return;
  }
  for (const job of jobs) {
    const video = deckVideoPath(job.opts);
    const boxes = faceBoxes(
      composition,
      ctx,
      bySrc,
      job.clicks,
      job.wants,
      toPublicPath(projectDir, path.resolve(projectDir, video)),
    );
    saveFaces(video, job.clicks, boxes);
    const next = withFaces(job.clicks, boxes);
    const moved = next.filter((c, i) => JSON.stringify(c.face) !== JSON.stringify(job.clicks[i].face)).length;
    if (!moved) continue;
    console.log(`→ deck ${job.opts.name}: the face box moved on ${moved} click(s); capturing them again`);
    materializeDeck({ ...job.opts, clicks: next });
  }
}

/**
 * Each sound's channel count (`channels`), so the renderer can play a mono file at the level it always had.
 * Remotion's newer <Audio> puts a mono file in both stereo channels at full level, where ffmpeg (which mixed the
 * older audio tag's sound) puts it 3 dB down in each. One ffprobe per file; a file it cannot read gets nothing.
 */
function stampAudioChannels(composition: Composition, projectDir: string): void {
  const channels = new Map<string, number | undefined>();
  for (const layer of composition.layers)
    for (const entry of layer.entries) {
      if (entry.component !== "audio") continue;
      const props = entry.props as AudioProps;
      if (!props.src) continue;
      if (!channels.has(props.src)) channels.set(props.src, audioChannels(path.resolve(projectDir, props.src)));
      const n = channels.get(props.src);
      if (n !== undefined) props.channels = n;
    }
}

/**
 * A recording wider than the frame (a 16:9 camera in a `FRAME 9:16`) fills it and loses its sides. `coverFrac` on
 * its full-frame entries is the part of its width the frame shows, so the renderer can put that part around the
 * face instead of the recording's middle. One ffprobe per file; nothing is stamped when the shapes match.
 */
function stampCoverFrac(composition: Composition, projectDir: string): void {
  const frame = composition.width / composition.height;
  const aspects = new Map<string, number | undefined>();
  for (const layer of composition.layers)
    for (const entry of layer.entries) {
      if (entry.component !== "video") continue;
      const props = entry.props as VideoProps;
      if (props.layout !== "full" || !props.faceBounds || !props.src) continue;
      if (!aspects.has(props.src)) aspects.set(props.src, videoAspect(path.resolve(projectDir, props.src)));
      const aspect = aspects.get(props.src);
      if (aspect !== undefined && frame / aspect < 0.98) props.coverFrac = Math.round((frame / aspect) * 1e4) / 1e4;
    }
}

function videoAspect(file: string): number | undefined {
  try {
    const out = ffprobe(
      ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0"],
      file,
      {
        quiet: true,
      },
    );
    const [w, h] = out.trim().split(",").map(Number);
    return w > 0 && h > 0 ? w / h : undefined;
  } catch {
    return undefined;
  }
}

function audioChannels(file: string): number | undefined {
  try {
    const out = ffprobe(
      ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=channels", "-of", "csv=p=0"],
      file,
      {
        quiet: true,
      },
    );
    const n = parseInt(out, 10);
    return n > 0 ? n : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
/**
 * The PiP around a deck. Under a `shot <deck>` it goes away, as it does under the engine's section cards: it
 * scales out before the shot and back in after. And a PiP that fills a deck region is part of the slide's layout,
 * so it doesn't scale out when the picture changes: the slide has already moved it where it should be.
 */
export function pipUnderDeck(composition: Composition, shots: { startMs: number; endMs: number }[]): void {
  const pip = composition.layers.find((l) => l.name === "pip");
  if (!pip) return;
  const out: OverlayEntry[] = [];
  for (const e of pip.entries as OverlayEntry[]) {
    if ((typeof e.props.pos === "string" ? e.props.pos : "").startsWith("region:")) {
      const { exit: _exit, ...props } = e.props;
      out.push({ ...e, props });
      continue;
    }
    // the parts of this entry no shot covers
    let parts = [{ startMs: e.startMs, endMs: e.endMs }];
    for (const s of shots)
      parts = parts.flatMap((p) =>
        s.endMs <= p.startMs || s.startMs >= p.endMs
          ? [p]
          : [
              { startMs: p.startMs, endMs: s.startMs },
              { startMs: s.endMs, endMs: p.endMs },
            ].filter((x) => x.endMs > x.startMs),
      );
    for (const p of parts) {
      // props.startMs is where the part starts in its video, which a cut moves off the composition's clock
      const props: Record<string, unknown> = {
        ...e.props,
        startMs: ((e.props.startMs as number | undefined) ?? e.startMs) + (p.startMs - e.startMs),
        ...(e.props.atMs !== undefined ? { atMs: p.startMs } : {}),
      };
      if (p.startMs !== e.startMs) props.enter = { type: "scale", durationMs: 300 };
      if (p.endMs !== e.endMs) props.exit = { type: "scale", durationMs: 250 };
      out.push({ ...e, startMs: p.startMs, endMs: p.endMs, props });
    }
  }
  pip.entries = out;
}

/**
 * A slide with `captions: off` in its frontmatter (a slide that is itself text: a list panel, a card) turns
 * captions off while the deck is the picture and that slide is up, the way the engine's own text overlays do.
 * Adds `captions` actions to the timeline; a stretch where the script already has captions off is left alone.
 */
function captionsOffSlides(
  timeline: Timeline,
  deck: string,
  clicks: { atMs: number; slide: number }[],
  slides: { frontmatter: Record<string, unknown> }[],
): void {
  const quiet = (n: number) => {
    const c = slides[n - 1]?.frontmatter.captions;
    return c === false || c === "off";
  };
  if (!slides.some((_, i) => quiet(i + 1))) return;
  const at = (a: FlatAction) => a.startMs + (typeof a.padStart === "number" ? a.padStart : 0);
  // stretches where the deck is the base picture
  const actives = timeline.actions.filter((a) => a.verb === "active").sort((x, y) => at(x) - at(y));
  const edges: FlatAction[] = [];
  actives.forEach((a, i) => {
    if (a.name !== deck) return;
    const from = at(a);
    const to = i + 1 < actives.length ? at(actives[i + 1]) : timeline.durationMs;
    // within it, the spans on a quiet slide
    const marks = [from, ...clicks.map((c) => c.atMs).filter((t) => t > from && t < to), to];
    for (let k = 0; k + 1 < marks.length; k++) {
      const on = [...clicks].reverse().find((c) => c.atMs <= marks[k]);
      if (!on || !quiet(on.slide)) continue;
      const before = timeline.actions.filter((c) => c.verb === "captions" && c.startMs <= marks[k]).pop();
      if (before?.state === "off") continue;
      edges.push(
        { verb: "captions", startMs: marks[k], state: "off" },
        { verb: "captions", startMs: marks[k + 1], state: "on" },
      );
    }
  });
  if (!edges.length) return;
  timeline.actions.push(...edges);
  timeline.actions.sort((x, y) => x.startMs - y.startMs); // stable: same-time actions keep their order
}

// Post-process: split entries at edit boundaries, stamp sourceStartMs
// ---------------------------------------------------------------------------

export function postProcessEdits(
  composition: Composition,
  editMaps: Record<string, EditMap>,
  videoNameToPath: Record<string, string>,
  opts: {
    /** video name → its generated mask (.webm), which is cut as its video is */
    maskSrcs?: Record<string, string>;
  } = {},
): Composition {
  // Build path→EditMap lookup
  const editMapsByPath: Record<string, EditMap> = {};
  for (const [name, editMap] of Object.entries(editMaps)) {
    const src = videoNameToPath[name];
    if (src) editMapsByPath[src] = editMap;
    const mask = opts.maskSrcs?.[name];
    if (mask) editMapsByPath[mask] = editMap;
  }

  const layers = composition.layers.map((layer) => {
    const newEntries: typeof layer.entries = [];

    for (const entry of layer.entries) {
      const typedEntry = entry as EntryTiming & { component: string; props: Record<string, unknown> };

      // Which EditMap applies to this entry. The sound is never split: cutAudioEntries plays it pre-cut.
      let editMap: EditMap | undefined;
      if (typedEntry.component === "video") {
        editMap = editMapsByPath[(typedEntry.props as unknown as VideoProps).src];
      } else if (typedEntry.component === "pip") {
        editMap = editMapsByPath[typedEntry.props.src as string];
      } else if (typedEntry.component === "mask") {
        editMap = editMapsByPath[typedEntry.props.src as string];
      }

      if (!editMap) {
        newEntries.push(entry);
        continue;
      }

      // Find all keep ranges that overlap this entry
      const overlapping = editMap.keeps.filter(
        (k) => k.compositionStartMs < typedEntry.endMs && k.compositionEndMs > typedEntry.startMs,
      );

      if (overlapping.length <= 1) {
        // No split needed — just stamp sourceStartMs
        newEntries.push(withSourceTime(typedEntry, editMap) as typeof entry);
      } else {
        // Split at keep-range boundaries
        for (const keep of overlapping) {
          const splitStart = Math.max(typedEntry.startMs, keep.compositionStartMs);
          const splitEnd = Math.min(typedEntry.endMs, keep.compositionEndMs);
          if (splitEnd <= splitStart) continue;

          // the switch transition (enter), and a PiP's entrance and corner move, belong to the piece that starts
          // where the entry did, and a PiP's exit to the one that ends where it did: a keep boundary inside the
          // entry is a plain cut in the same shot
          const { enter, exit, moveFrom, ...restProps } = typedEntry.props;
          const first = splitStart === typedEntry.startMs;
          const last = splitEnd === typedEntry.endMs;
          const clone = {
            ...typedEntry,
            startMs: splitStart,
            endMs: splitEnd,
            props: {
              ...restProps,
              ...(first && enter !== undefined ? { enter } : {}),
              ...(first && moveFrom !== undefined ? { moveFrom } : {}),
              ...(last && exit !== undefined ? { exit } : {}),
            },
          };
          newEntries.push(withSourceTime(clone, editMap) as typeof entry);
        }
      }
    }

    return { ...layer, entries: newEntries };
  });

  return { ...composition, layers };
}

/**
 * Stamp each switch transition (a video entry's `enter`) with its handle: how much of the video
 * runs before the entry's start inside the keep it starts in. With cuts=/edits= the frames before
 * a keep were cut, so the renderer shortens the
 * incoming half of the transition to the handle rather than showing them.
 */
export function stampSwitchHandles(
  composition: Composition,
  editMaps: Record<string, EditMap>,
  videoNameToPath: Record<string, string>,
): Composition {
  const editMapsByPath: Record<string, EditMap> = {};
  for (const [name, editMap] of Object.entries(editMaps)) {
    const src = videoNameToPath[name];
    if (src) editMapsByPath[src] = editMap;
  }
  const layers = composition.layers.map((layer) => ({
    ...layer,
    entries: layer.entries.map((entry) => {
      if (entry.component !== "video") return entry;
      const props = entry.props as VideoProps;
      const editMap = editMapsByPath[props.src];
      if (!props.enter || !editMap) return entry;
      const keep = editMap.keeps.find(
        (k) => k.compositionStartMs <= entry.startMs && entry.startMs < k.compositionEndMs,
      );
      if (!keep) return entry;
      const handleMs = entry.startMs - keep.compositionStartMs;
      return { ...entry, props: { ...props, enter: { ...props.enter, handleMs } } } as typeof entry;
    }),
  }));
  return { ...composition, layers };
}

/**
 * Stamp where an entry starts in its recording. A PiP or mask names it `startMs` and also gets `atMs`, where it
 * starts in the composition: it times the seam punch and zoom by the composition's clock, and the renderer starts
 * the picture at the part of a frame that clock puts it on.
 */
function withSourceTime(
  entry: EntryTiming & { component: string; props: Record<string, unknown> },
  editMap: TimeMap,
): EntryTiming & { component: string; props: Record<string, unknown> } {
  const sourceStart = editMap.compositionToSource(entry.startMs);

  if (entry.component === "video") {
    return { ...entry, props: { ...entry.props, sourceStartMs: sourceStart } };
  } else if (entry.component === "pip" || entry.component === "mask") {
    return { ...entry, props: { ...entry.props, startMs: sourceStart, atMs: entry.startMs } };
  }
  return entry;
}

/**
 * A cut recording's sound: each audio entry that plays it becomes one entry playing its pre-cut audio file (`build`,
 * ensureCutAudio) from where the entry sits in the cut. The entry keeps its times, volume and the rest. Any other
 * sound (an `sfx`, a deck's `sfx:`, music) plays exactly as the planner placed it.
 */
export function cutAudioEntries(
  composition: Composition,
  editMaps: Record<string, EditMap>,
  videoNameToPath: Record<string, string>,
  build: (src: string, editMap: EditMap) => string | null,
): Composition {
  const editMapsByPath: Record<string, EditMap> = {};
  for (const [name, editMap] of Object.entries(editMaps)) {
    const src = videoNameToPath[name];
    if (src) editMapsByPath[src] = editMap;
  }
  const built: Record<string, string | null> = {};
  const layers = composition.layers.map((layer) => ({
    ...layer,
    entries: layer.entries.flatMap((entry) => {
      if (entry.component !== "audio") return [entry];
      const props = entry.props as AudioProps;
      // only a cut recording's own sound: a sound effect or music beside it is not in the recording's time, and
      // cut with its keeps it came out empty
      const editMap = editMapsByPath[props.src];
      if (!editMap) return [entry];
      if (!(props.src in built)) built[props.src] = build(props.src, editMap);
      const cutSrc = built[props.src];
      // a recording with no sound: the entry would play nothing, in the wrong time, so it goes
      if (cutSrc === null) return [];
      const { sourceStartMs: _, ...rest } = props;
      const at = entry.startMs > 0 ? { sourceStartMs: entry.startMs } : {};
      return [{ ...entry, props: { ...rest, src: cutSrc, ...at } } as typeof entry];
    }),
  }));
  return { ...composition, layers };
}

/**
 * Lip sync at render: a recording's picture plays `ms` later in the recording than its sound (earlier when
 * negative), so every piece of its picture starts that much later in it; never before its first frame. Keyed by
 * the path the composition names. Video, PiP and mask entries, and a live shot (one sync point at its start: the
 * recording on the composition's clock). The sound is never moved.
 */
export function applyPictureShifts(composition: Composition, shiftsByPath: Record<string, number>): Composition {
  if (Object.keys(shiftsByPath).length === 0) return composition;
  const layers = composition.layers.map((layer) => ({
    ...layer,
    entries: layer.entries.map((entry) => {
      const props = entry.props as Record<string, unknown>;
      const ms = typeof props.src === "string" ? shiftsByPath[props.src] : undefined;
      if (!ms) return entry;
      if (entry.component === "video") {
        const from = (props.sourceStartMs as number | undefined) ?? entry.startMs;
        return { ...entry, props: { ...props, sourceStartMs: Math.max(0, from + ms) } } as typeof entry;
      }
      if (entry.component === "pip" || entry.component === "mask") {
        const from = (props.startMs as number | undefined) ?? entry.startMs;
        const atMs = (props.atMs as number | undefined) ?? entry.startMs;
        return { ...entry, props: { ...props, startMs: Math.max(0, from + ms), atMs } } as typeof entry;
      }
      const sync = props.sync as { atMs: number; srcMs: number }[] | undefined;
      if (entry.component === "shot" && sync?.length === 1 && sync[0].atMs <= 0) {
        const srcMs = Math.max(0, sync[0].srcMs + ms);
        return {
          ...entry,
          props: { ...props, sync: [{ ...sync[0], srcMs }], pictureShiftMs: srcMs - sync[0].srcMs },
        } as typeof entry;
      }
      return entry;
    }),
  }));
  return { ...composition, layers };
}

/** Stamp each entry that shows a graded file (props.src) with its grade, which the renderer applies (SrcVideo). */
export function applyGrades(composition: Composition, gradesByPath: Record<string, Grade>): Composition {
  if (Object.keys(gradesByPath).length === 0) return composition;
  const layers = composition.layers.map((layer) => ({
    ...layer,
    entries: layer.entries.map((entry) => {
      const props = entry.props as Record<string, unknown>;
      // the sound of a recording plays from it too; only a picture takes a grade
      const grade = typeof props.src === "string" && entry.component !== "audio" ? gradesByPath[props.src] : undefined;
      return grade ? ({ ...entry, props: { ...props, grade } } as typeof entry) : entry;
    }),
  }));
  return { ...composition, layers };
}

// ---------------------------------------------------------------------------
// I/O wrapper — loads files, calls pipeline, writes outputs
// ---------------------------------------------------------------------------

/** What compile reads before it runs the pipeline: the script parsed, its transcript, face bounds and frame size. */
function compileInputs(scriptPath: string, scriptContent: string) {
  const projectDir = projectDirOf(scriptPath);
  const outDir = getOutDir(projectDir);
  const sourceTranscriptPath = path.join(outDir, "source-transcript.json");
  const transcriptPath = path.join(outDir, "transcript.json");

  // Load transcript: source-transcript.json + edits/cuts → composition time, then align to the
  // script's words (same LCS as `sync`) so corrected, inserted and deleted words carry through.
  // Falls back to transcript.json (legacy) when there is no source transcript.
  let transcript: TranscriptCaption[];
  let transcriptAlreadyEdited = false;
  if (existsSync(sourceTranscriptPath)) {
    const composition = loadCompositionTranscript(projectDir) as TranscriptCaption[];
    const scriptWords = extractSpokenWords(scriptContent);
    const { ops, badWindow } = syncResult(scriptWords, composition);
    transcript = badWindow ? composition : (applyAlignment(ops, scriptWords, composition) as TranscriptCaption[]);
    transcriptAlreadyEdited = true;
  } else {
    // Legacy path: no source-transcript.json, use transcript.json directly
    transcript = JSON.parse(readFileSync(transcriptPath, "utf-8")) as TranscriptCaption[];
  }

  // Parse just enough to know which face-bounds files to load
  let ast;
  try {
    ast = resolveScriptPaths(parse(scriptContent), projectDir);
  } catch (err) {
    if (err instanceof ParseError) {
      console.error(`Parse error at line ${err.line}, column ${err.column}:`);
      console.error(`  ${err.message}`);
      process.exit(1);
    }
    throw err;
  }

  // Load per-video face bounds (keyed by video name)
  const faceSamplesMap: Record<string, FaceBoundsSample[]> = {};
  for (const vd of ast.videos) {
    const name = vd.name ?? "default";
    const fbName = faceBoundsFilename(name);
    const fbPath = path.join(outDir, fbName);
    if (existsSync(fbPath)) {
      const fbData = JSON.parse(readFileSync(fbPath, "utf-8")) as FaceBoundsFile;
      faceSamplesMap[name] = fbData.samples;
      console.log(`Loaded face bounds for ${name}: ${fbData.samples.length} samples`);
    }
  }

  // Probe video dimensions (from first/default video)
  const videoAbsPath = path.resolve(projectDir, ast.videos[0].src);
  let videoWidth = 1080;
  let videoHeight = 1920;
  let videoDurationMs: number | undefined;
  try {
    const probe = ffprobe(
      ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height:format=duration", "-of", "json"],
      videoAbsPath,
    );
    const { streams, format } = JSON.parse(probe) as {
      streams?: { width: number; height: number }[];
      format?: { duration?: string };
    };
    if (streams?.[0]) {
      videoWidth = streams[0].width;
      videoHeight = streams[0].height;
    }
    const dur = Number(format?.duration);
    if (dur > 0) videoDurationMs = Math.floor(dur * 1000);
  } catch {
    console.warn("Warning: ffprobe failed, defaulting to 1080x1920");
  }

  // Cap output to 1920 on the long edge (preserves aspect ratio)
  const MAX_EDGE = 1920;
  const longEdge = Math.max(videoWidth, videoHeight);
  if (longEdge > MAX_EDGE) {
    const scale = MAX_EDGE / longEdge;
    videoWidth = Math.round(videoWidth * scale);
    videoHeight = Math.round(videoHeight * scale);
    // Remotion needs even dimensions
    videoWidth = videoWidth % 2 === 0 ? videoWidth : videoWidth + 1;
    videoHeight = videoHeight % 2 === 0 ? videoHeight : videoHeight + 1;
  }
  const sourceLongEdge = longEdge; // before the cap
  // FRAME 9:16: the frame takes that shape and keeps the long edge; the recordings cover-crop into it
  if (ast.frame) ({ width: videoWidth, height: videoHeight } = frameSize(ast.frame, Math.max(videoWidth, videoHeight)));
  // STUDIO_OUTPUT (e.g. 4k) overrides the script's OUTPUT for one run: a remote 4k render without
  // editing the script
  const output = process.env.STUDIO_OUTPUT ?? ast.output;
  const renderScale = outputScale(output, Math.max(videoWidth, videoHeight));
  if (renderScale !== 1 && sourceLongEdge < Math.max(videoWidth, videoHeight) * renderScale) {
    console.warn(
      `Warning: OUTPUT ${output} is larger than the source (${sourceLongEdge}px long edge): the video will be upscaled`,
    );
  }
  console.log(
    `Output dimensions: ${videoWidth}x${videoHeight}` +
      (renderScale !== 1 ? ` laid out, rendered at ${videoWidth * renderScale}x${videoHeight * renderScale}` : ""),
  );

  return {
    projectDir,
    outDir,
    ast,
    transcript,
    transcriptAlreadyEdited,
    faceSamplesMap,
    dimensions: { width: videoWidth, height: videoHeight },
    videoDurationMs,
    renderScale,
  };
}

export function compile(scriptPath: string, opts: { proxies?: boolean; analysis?: AnalysisMode } = {}): void {
  const scriptContent = readFileSync(path.resolve(scriptPath), "utf-8");
  const {
    projectDir,
    outDir,
    ast,
    transcript,
    transcriptAlreadyEdited,
    faceSamplesMap,
    dimensions,
    videoDurationMs,
    renderScale,
  } = compileInputs(scriptPath, scriptContent);

  // Run pipeline
  let result: CompilePipelineResult;
  try {
    result = compilePipeline(ast, transcript, faceSamplesMap, dimensions, {
      projectDir,
      outDir,
      transcriptAlreadyEdited,
      videoDurationMs,
      buildProxies: opts.proxies,
      deckScale: renderScale,
      script: path.basename(scriptPath, ".md"),
      analysis: opts.analysis,
    });
  } catch (err) {
    if (err instanceof MissingAssetsError) {
      console.error(`\n✗ ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
  const { timeline, composition, durationMs } = result;

  // Tag composition with project name for identification in preview
  composition.name = path.basename(projectDir);
  if (renderScale !== 1) composition.renderScale = renderScale;

  // Write output
  mkdirSync(outDir, { recursive: true });

  const timelinePath = path.join(outDir, "timeline.json");
  writeFileSync(timelinePath, JSON.stringify(timeline, null, 2));

  const compositionOutPath = path.join(outDir, "composition.json");
  writeFileSync(compositionOutPath, JSON.stringify(composition, null, 2));
  writeCompositionLock(projectDir, composition);

  console.log(`\nWrote timeline to: ${timelinePath}`);
  console.log(`Wrote composition to: ${compositionOutPath}`);
  console.log(`Duration: ${(durationMs / 1000).toFixed(1)}s`);
}

/**
 * Compile a script's text (in place of the file at scriptPath) only as far as each deck's clicks
 * (`motion migrate-clicks`): no deck is captured, nothing is planned and nothing is written.
 */
export function compileDeckClicks(
  scriptPath: string,
  scriptContent: string,
  rule: NonNullable<CompilePipelineOptions["deckClicksOnly"]>,
): DeckClicksResult {
  const inputs = compileInputs(scriptPath, scriptContent);
  return compilePipeline(inputs.ast, inputs.transcript, inputs.faceSamplesMap, inputs.dimensions, {
    projectDir: inputs.projectDir,
    outDir: inputs.outDir,
    transcriptAlreadyEdited: inputs.transcriptAlreadyEdited,
    videoDurationMs: inputs.videoDurationMs,
    deckScale: inputs.renderScale,
    deckClicksOnly: rule,
  });
}

/** `FRAME W:H` → the frame at that shape with `longEdge` as its longer side; both sides even (Remotion needs that). */
export function frameSize(frame: string, longEdge: number): { width: number; height: number } {
  const [w, h] = frame.split(":").map(Number);
  if (!(w > 0 && h > 0)) throw new Error(`FRAME ${frame}: expected W:H, like 9:16`);
  const even = (n: number): number => Math.round(n / 2) * 2;
  return w >= h
    ? { width: longEdge, height: even((longEdge * h) / w) }
    : { width: even((longEdge * w) / h), height: longEdge };
}

/**
 * `OUTPUT` → the multiple Remotion renders the layout at. `4k` = 3840 long edge, `1080p` = 1920,
 * `720p` = 1280, `WxH` = max(W, H); absent = 1. The layout's long edge is 1920 (or the source's, if smaller).
 */
export function outputScale(output: string | undefined, layoutLongEdge: number): number {
  if (!output) return 1;
  const named: Record<string, number> = { "4k": 3840, "2160p": 3840, "1440p": 2560, "1080p": 1920, "720p": 1280 };
  const wxh = /^(\d+)x(\d+)$/.exec(output);
  const target = named[output.toLowerCase()] ?? (wxh ? Math.max(Number(wxh[1]), Number(wxh[2])) : undefined);
  if (!target) throw new Error(`OUTPUT ${output}: expected 4k, 1440p, 1080p, 720p or WxH`);
  return target / layoutLongEdge;
}

// --- Resolve stack folders to image lists ---

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);

export function resolveStackFolders(timeline: Timeline, projectDir: string): void {
  for (const action of timeline.actions) {
    if (action.verb !== "stack") continue;
    if (!action.src) continue;
    const src = action.src;

    const absPath = path.join(projectDir, src);
    if (!existsSync(absPath) || !statSync(absPath).isDirectory()) continue;

    const files = readdirSync(absPath)
      .filter((f) => IMAGE_EXTS.has(path.extname(f).toLowerCase()))
      .sort();

    action.images = files.map((f) => path.join(src, f));
  }
}

// --- Asset validation ---

export class MissingAssetsError extends Error {
  constructor(public readonly missing: string[]) {
    super(`Missing ${missing.length} asset(s):\n${missing.map((m) => `  ${m}`).join("\n")}`);
    this.name = "MissingAssetsError";
  }
}

/** When a cue fires: its anchor's time with its pad applied, as the planner reads it (resolveActionEndTimes). */
const firesAt = (a: FlatAction) => a.startMs + (typeof a.padStart === "number" ? a.padStart : 0);

/**
 * The script's `sfx <name>` cues whose name is no file of the project's but a sound in the built-in library: taken
 * out of the timeline (the planner would give each an audio entry of its own) and returned for the sfx bus.
 */
export function takeLibrarySfx(
  timeline: Timeline,
  projectDir: string,
): { startMs: number; sound: string; vol?: number }[] {
  const taken: { startMs: number; sound: string; vol?: number }[] = [];
  timeline.actions = timeline.actions.filter((a) => {
    if (a.verb !== "sfx" || typeof a.src !== "string") return true;
    if (existsSync(path.resolve(projectDir, a.src)) || !isLibrarySound(a.src)) return true;
    taken.push({ startMs: firesAt(a), sound: a.src, ...(typeof a.vol === "number" ? { vol: a.vol } : {}) });
    return false;
  });
  return taken;
}

export function validateAssets(timeline: Timeline, projectDir: string): void {
  const paths = new Set<string>();

  for (const src of Object.values(timeline.videos)) paths.add(src);
  if (timeline.mask) paths.add(timeline.mask);

  for (const action of timeline.actions) {
    // a freeze card's frame comes from the camera at compile (src/photo-cards.ts)
    if ("src" in action && typeof action.src === "string" && action.src !== FREEZE_SRC) {
      paths.add(action.src);
    }
    if (action.verb === "collage") for (const img of action.images ?? []) paths.add(img);
  }

  const missing = [...paths].filter((p) => !existsSync(path.resolve(projectDir, p)));

  if (missing.length > 0) {
    throw new MissingAssetsError(missing);
  }
}
