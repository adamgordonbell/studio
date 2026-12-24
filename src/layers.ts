// Layers behind the person, at compile (docs/layers.md). When some entry is marked `behind: [person]` (`behind=person`
// on its cue), every recording on screen under it is drawn through its person matte, named on each of the
// recording's picture entries as `props.mattes.person`, the index's public path in the recording's analysis store
// (src/store.ts). A camera's matte is made for every kept stretch of its cut by the background worker
// (src/tools/analysis-worker.ts); a command that writes frames makes what it draws first. evaluate() then puts an occluder over the entries marked behind
// (src/compositor/occlude.ts). Nothing happens for a composition that marks nothing behind.
import { existsSync } from "node:fs";
import path from "node:path";
import { isDeckSrc, isDeckVideo } from "./deck/materialize";
import { depthWindows } from "./parallax";
import { sharedOutDir, toPublicPath } from "./paths";
import { pictureHash } from "./lib/cache";
import { mergeRanges } from "./lib/ranges";
import { openStore, videoDurationMs, withRanges } from "./store";
import { startWorker, withAnalysisLock } from "./tools/analysis-worker";
import { ensureMatte, matteIndexFor, matteQualityFor, MatteUnavailableError } from "./tools/matte";
import type { Composition } from "./types/composition";

type Props = Record<string, unknown>;
/** The components that draw a recording's picture, which a matte can be stamped on. */
const PICTURES = new Set(["video", "pip"]);

/**
 * The old cutout's trigger, mapped: an entry with `bg: "blur"` (`stack … bg=blur`) put the person over itself through
 * a VP9-alpha foreground (src/tools/helpers/generate-mask.py, MaskLayer at z 10). For the native engine it is behind the person
 * instead, through the soft matte; the `mask` entries stay in the composition for Remotion, which draws them as before.
 */
export function blurBackdropsBehind(composition: Composition): Composition {
  const has = composition.layers.some((l) => l.entries.some((e) => (e.props as Props).bg === "blur"));
  if (!has) return composition;
  return {
    ...composition,
    layers: composition.layers.map((layer) => ({
      ...layer,
      entries: layer.entries.map((e) => {
        const p = e.props as Props;
        return p.bg === "blur" && p.behind === undefined
          ? ({ ...e, props: { ...p, behind: ["person"] } } as typeof e)
          : e;
      }),
    })),
  };
}

/** Composition-time windows where something is drawn behind a matte, by matte name. */
export function behindWindows(composition: Composition): Record<string, [number, number][]> {
  const out: Record<string, [number, number][]> = {};
  for (const layer of composition.layers)
    for (const e of layer.entries) {
      const behind = (e.props as Props).behind as string[] | undefined;
      for (const name of behind ?? []) (out[name] ??= []).push([e.startMs, e.endMs]);
    }
  return out;
}

/**
 * The stretches of each recording (ms of the file) its picture entries show during `windows`: where a matte is
 * needed. A picture entry plays from props.startMs (a PiP) or props.sourceStartMs (the camera) at its start.
 */
export function sourceRangesUnder(
  composition: Composition,
  windows: [number, number][],
): Record<string, [number, number][]> {
  const out: Record<string, [number, number][]> = {};
  for (const layer of composition.layers)
    for (const e of layer.entries) {
      if (!PICTURES.has(e.component)) continue;
      const p = e.props as Props;
      const src = p.src as string | undefined;
      const from = (p.startMs ?? p.sourceStartMs) as number | undefined;
      if (!src || isDeckSrc(src) || isDeckVideo(src) || typeof from !== "number") continue;
      const at = (p.atMs as number | undefined) ?? e.startMs;
      for (const [a, b] of windows) {
        const lo = Math.max(a, e.startMs);
        const hi = Math.min(b, e.endMs);
        if (hi > lo) (out[src] ??= []).push([from + (lo - at), from + (hi - at)]);
      }
    }
  return out;
}

/** Stamp `props.mattes` on the picture entries of the recordings that have one. */
export function stampMattes(composition: Composition, bySrc: Record<string, Record<string, string>>): Composition {
  if (!Object.keys(bySrc).length) return composition;
  return {
    ...composition,
    layers: composition.layers.map((layer) => ({
      ...layer,
      entries: layer.entries.map((e) => {
        const p = e.props as Props;
        const m = PICTURES.has(e.component) && typeof p.src === "string" ? bySrc[p.src] : undefined;
        return m ? ({ ...e, props: { ...p, mattes: { ...(p.mattes as object), ...m } } } as typeof e) : e;
      }),
    })),
  };
}

/** How compile treats the person matte: "background" never waits (compile, preview: the worker makes it), "needed"
 *  makes what this composition draws through it first (a command that writes frames). */
export type AnalysisMode = "background" | "needed";

/**
 * Record each recording in its analysis store (src/store.ts): what this script's cut keeps of it, and what its layout
 * draws through the person matte now; stamp the matte's index on the pictures that need it; and either make the
 * needed stretches now ("needed") or leave them, with every kept stretch of a camera, to the background worker
 * ("background"). The stamped path is the same either way, so the composition (and its lock) does not depend on
 * how far the analysis has got.
 */
export function applyMattes(
  composition: Composition,
  o: {
    projectDir: string;
    outDir: string;
    /** the script compiled: its keeps and needs are its own in each store */
    script?: string;
    analysis?: AnalysisMode;
    /** each recording's keep ranges (ms of the recording) by its path as the composition names it; a recording not
     *  here is uncut (all of it kept) */
    keeps?: Record<string, [number, number][]>;
    /** the recordings a person matte is made of for every kept range (cameras, studio.yaml `recordings:`) */
    eager?: Set<string>;
    /** the public path of the file to measure a recording on (its proxy: the same timestamps, a quarter of the
     *  pixels to decode), when there is one */
    readFrom?: (src: string) => string | undefined;
    log?: (s: string) => void;
    /** more composition-time windows that need the person matte of whatever recording is on screen (a deck hole
     *  drawn as a cut-out, src/compositor/cutout.ts) */
    extraPerson?: [number, number][];
  },
): Composition {
  composition = blurBackdropsBehind(composition);
  const windows = behindWindows(composition);
  if (o.extraPerson?.length) windows.person = [...(windows.person ?? []), ...o.extraPerson];
  // a camera move with depth needs the person matte too (src/parallax.ts)
  const depth = depthWindows(composition);
  if (depth.length) windows.person = [...(windows.person ?? []), ...depth];
  if (Object.values(windows).flat().length > depth.length)
    o.log?.(
      "Behind: layers behind the person are drawn by the native engine (--engine=native); Remotion draws them in front",
    );
  const script = o.script ?? "default";
  const mode = o.analysis ?? "needed";
  const analysisDir = sharedOutDir(o.projectDir, o.outDir, "analysis");
  const needs = windows.person ? sourceRangesUnder(composition, windows.person) : {};
  const quality = matteQualityFor(false);
  const bySrc: Record<string, Record<string, string>> = {};
  let background = false;
  for (const src of recordingsIn(composition)) {
    const abs = path.resolve(o.projectDir, src);
    if (!existsSync(abs)) continue;
    const eager = !!o.eager?.has(src);
    const need = mergeRanges(needs[src] ?? []);
    const cut = o.keeps?.[src];
    if (!eager && !need.length) {
      // no matte wanted, but its store keeps what the cut plays, for analysis asked for by hand (the depth video)
      if (cut) {
        const from = o.readFrom?.(src);
        openStore(analysisDir, abs, pictureHash(abs), (m) => {
          m.keeps = withRanges(m.keeps, script, mergeRanges(cut));
          if (from) m.readFrom = path.resolve(o.projectDir, from);
        });
      }
      continue;
    }
    const hash = pictureHash(abs);
    const readFrom = o.readFrom?.(src);
    const readAbs = readFrom && path.resolve(o.projectDir, readFrom);
    const keep = cut ?? (eager ? [[0, videoDurationMs(abs)] as [number, number]] : []);
    const store = openStore(analysisDir, abs, hash, (m) => {
      m.eager = eager || undefined;
      m.keeps = withRanges(m.keeps, script, mergeRanges(keep));
      m.needs = withRanges(m.needs, script, need);
      if (readAbs) m.readFrom = readAbs;
    });
    if (!need.length) {
      background = true;
      continue;
    }
    const indexFile = () => matteIndexFor(abs, { store, hash, quality, publicSrc: src, publicReadFrom: readFrom });
    let file: string;
    if (mode === "needed")
      file = withAnalysisLock(() => {
        try {
          ensureMatte(abs, {
            store,
            hash,
            rangesMs: need,
            quality,
            readFrom: readAbs,
            publicSrc: src,
            publicReadFrom: readFrom,
            log: o.log,
          });
        } catch (err) {
          if (!(err instanceof MatteUnavailableError)) throw err;
          o.log?.(
            `Behind: ${path.basename(src)} has no person matte, so what is behind it is drawn in front: ${err.message}`,
          );
        }
        return indexFile();
      }, o.log);
    else {
      background = true;
      file = indexFile();
    }
    (bySrc[src] ??= {}).person = toPublicPath(o.projectDir, file);
  }
  if (background) startWorker(analysisDir, o.log);
  return stampMattes(composition, bySrc);
}

/** The recordings the composition's pictures show (not a deck's video). */
function recordingsIn(composition: Composition): string[] {
  const out = new Set<string>();
  for (const layer of composition.layers)
    for (const e of layer.entries) {
      if (!PICTURES.has(e.component)) continue;
      const src = (e.props as Props).src;
      if (typeof src === "string" && !isDeckSrc(src) && !isDeckVideo(src)) out.add(src);
    }
  return [...out];
}
