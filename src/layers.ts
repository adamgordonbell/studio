// Layers behind the person, at compile (docs/layers.md). When some entry is marked `behind: [person]` (`behind=person`
// on its cue), every recording on screen under it gets a person matte: analysed for the stretches it is on screen
// under such an entry (src/tools/matte.ts), and named on each of the recording's picture entries as
// `props.mattes.person`, the index's public path. evaluate() then puts an occluder over the entries marked behind
// (src/compositor/occlude.ts). Nothing happens for a composition that marks nothing behind.
import { existsSync } from "node:fs";
import path from "node:path";
import { isDeckSrc, isDeckVideo } from "./deck/materialize";
import { depthWindows } from "./parallax";
import { sharedOutDir, toPublicPath } from "./paths";
import { ensureMatte, matteQualityFor, MatteUnavailableError } from "./tools/matte";
import type { Composition } from "./types/composition";

type Props = Record<string, unknown>;
/** The components that draw a recording's picture, which a matte can be stamped on. */
const PICTURES = new Set(["video", "pip"]);

/**
 * The old cutout's trigger, mapped: an entry with `bg: "blur"` (`stack … bg=blur`) put the person over itself through
 * a VP9-alpha foreground (scripts/generate-mask.py, MaskLayer at z 10). For the native engine it is behind the person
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

/** Make the mattes the composition's `behind` entries need (Apple Vision, cached by picture hash) and stamp them. */
export function applyMattes(
  composition: Composition,
  o: {
    projectDir: string;
    outDir: string;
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
  if (!Object.keys(windows).length) return composition;
  if (Object.values(windows).flat().length > depth.length)
    o.log?.(
      "Behind: layers behind the person are drawn by the native engine (--engine=native); Remotion draws them in front",
    );
  const bySrc: Record<string, Record<string, string>> = {};
  for (const [name, w] of Object.entries(windows)) {
    if (name !== "person") continue; // the only matte made so far (src/compositor/matte.ts MATTE_NAMES)
    for (const [src, ranges] of Object.entries(sourceRangesUnder(composition, w))) {
      const abs = path.resolve(o.projectDir, src);
      if (!existsSync(abs)) continue;
      const readFrom = o.readFrom?.(src);
      try {
        const file = ensureMatte(abs, {
          analysisDir: sharedOutDir(o.projectDir, o.outDir, "analysis"),
          rangesMs: ranges,
          quality: matteQualityFor(false),
          readFrom: readFrom && path.resolve(o.projectDir, readFrom),
          publicSrc: src,
          publicReadFrom: readFrom,
          log: o.log,
        });
        if (file) (bySrc[src] ??= {})[name] = toPublicPath(o.projectDir, file);
      } catch (err) {
        if (!(err instanceof MatteUnavailableError)) throw err;
        o.log?.(
          `Behind: ${path.basename(src)} has no ${name} matte, so what is behind it is drawn in front: ${err.message}`,
        );
      }
    }
  }
  return stampMattes(composition, bySrc);
}
