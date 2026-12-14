// The face box per click, for the deck (docs/deck-spec.md § Where the face is: --face-x/y/w/h). The deck is
// captured blind: only Studio knows where the head is. So each click on a slide that asks for it carries the box of
// the face it will show, in canvas %, as CSS variables the slide can place things with (`top: calc(var(--face-y) -
// 24%)`): a <Behind> card above the head rather than placed by eye against a still.
//
// Sampled per click: the face at the click's start (the face positions in composition time), mapped through the
// picture that shows it once the click's layout is at rest (the camera in its hole, with the hole's crop and zoom;
// evaluate.ts, the same draw list the native render draws), and while the deck is still on screen: a switch to the
// camera itself less than the rest time after a click does not measure the full-frame camera. The box goes in the click (clicks.json) and so in its
// segment's key (hash.ts segmentKey): a re-cut that moves the face recaptures only the clicks whose box moved.
//
// The boxes come from the composition, which needs the deck's regions, which come from the capture. So compile
// captures with the boxes of the last compile (face-vars.json beside the deck video), plans, measures the boxes
// again, and captures once more only when one moved (src/pipeline.ts). The hole must not be placed with the face
// variables, or the two would chase each other.
import fs from "node:fs";
import path from "node:path";
import { evaluateFrame, FPS, type EvalContext } from "../compositor/evaluate";
import { faceAt } from "../compositor/face-cover";
import { msToFrame } from "../compositor/frames";
import type { Composition } from "../types/composition";
import type { FaceBoundsSample } from "../types/timeline";
import { deckDirFiles, deckSlides } from "./hash";
import type { DeckClick, FaceBox } from "./materialize";

export type { FaceBox };

/** A face variable in a deck's text: `--face-x`, `-y`, `-w`, `-h`. */
const FACE_VAR = /--face-[xywh]\b/;
/** The deck's files besides its slides that can style a slide. */
const SHARED_EXT = /\.(css|scss|sass|less|styl|postcss|vue|[cm]?[jt]sx?|html)$/i;

/**
 * The slides (by nav number) whose clicks get a face box: those whose own text uses a face variable. When a file
 * that isn't one slide's (style.css, a component, a layout) uses one, every slide does, so a re-cut then recaptures
 * every click that moved: write the calc() in the slide (its <style>) to keep that to the slide's own clicks.
 * Undefined when the deck uses none.
 */
export function faceVarSlides(entry: string): ((slide: number) => boolean) | undefined {
  const parsed = deckSlides(entry);
  const slides = parsed?.slides ?? [];
  const own = slides.map((s) => FACE_VAR.test(`${s.frontmatterRaw ?? ""}\n${s.content}`));
  // the slides' markdown holds every slide's text: a mention there is a slide's own, counted above. Any other file
  // of the deck (style.css, components, layouts, setup) is shared by the slides
  const shared = deckDirFiles(path.dirname(path.resolve(entry))).some(
    (f) => SHARED_EXT.test(f) && FACE_VAR.test(fs.readFileSync(f, "utf8")),
  );
  if (!shared && !own.some(Boolean)) return undefined;
  return (n) => shared || (own.at(n - 1) ?? false);
}

/** Each click's face box comes to rest this long after it, or at the next click if sooner (a hole's morph). */
const REST_MS = 1000;
/** Boxes are kept to a quarter of a percent, so a re-cut that barely moves the face keeps its capture. */
const q = (v: number) => Math.round(v * 4) / 4;

/**
 * The face box (canvas %) for each click on a slide `wants`, from the pictures of `composition` that show a
 * recording with face samples (`faces`, by the recording's path, in composition time). Undefined where there is no
 * face to measure: no camera on screen, no sample near the click.
 */
export function faceBoxes(
  composition: Composition,
  ctx: EvalContext,
  faces: Record<string, FaceBoundsSample[]>,
  clicks: DeckClick[],
  wants: (slide: number) => boolean,
  deckSrc?: string,
): (FaceBox | undefined)[] {
  const fps = ctx.fps ?? FPS;
  const W = composition.width;
  const H = composition.height;
  const frameMs = 1000 / fps;
  const shown = deckSrc ? deckShown(composition, deckSrc) : [];
  return clicks.map((c, i) => {
    if (!wants(c.slide)) return undefined;
    const next = clicks[i + 1]?.atMs ?? composition.durationMs;
    let restMs = Math.max(c.atMs, Math.min(c.atMs + REST_MS, next - frameMs));
    // the face as the slide shows it: a switch away from the deck (`active head`) before the rest time would
    // measure the camera that replaces it. The stretch the deck is on screen for the click (or the one it cuts to,
    // for a click just before the cut) bounds it.
    const on = shown.find(([a, b]) => c.atMs >= a && c.atMs < b) ?? shown.find(([a]) => a > c.atMs && a <= restMs);
    if (on) restMs = Math.max(on[0], Math.min(restMs, on[1] - frameMs));
    // at rest; failing that (the camera gone by then), as the click starts
    for (const atMs of [restMs, c.atMs]) {
      const box = faceOnFrame(composition, ctx, faces, msToFrame(atMs, fps), c.atMs, atMs);
      if (box)
        return { x: q((box.x / W) * 100), y: q((box.y / H) * 100), w: q((box.w / W) * 100), h: q((box.h / H) * 100) };
    }
    return undefined;
  });
}

/** The stretches [start, end) ms the deck video `src` is on screen, back-to-back entries joined. */
function deckShown(composition: Composition, src: string): [number, number][] {
  const spans = composition.layers
    .flatMap((l) => l.entries)
    .filter((e) => (e.props as { src?: unknown }).src === src && e.component === "video")
    .map((e): [number, number] => [e.startMs, e.endMs])
    .sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const s of spans) {
    const last = out.at(-1);
    if (last && s[0] <= last[1] + 1) last[1] = Math.max(last[1], s[1]);
    else out.push([...s]);
  }
  return out;
}

/** The face (frame px) on the biggest picture of frame `n` that shows one: sampled at `faceMs`, else at `atMs`. */
function faceOnFrame(
  composition: Composition,
  ctx: EvalContext,
  faces: Record<string, FaceBoundsSample[]>,
  n: number,
  faceMs: number,
  atMs: number,
): FaceBox | undefined {
  let best: { area: number; box: FaceBox } | undefined;
  for (const o of evaluateFrame(composition, n, ctx).ops) {
    if (o.kind !== undefined && o.kind !== "picture" && o.kind !== "occluder") continue;
    if (o.still || o.opacity < 0.5 || !faces[o.src]) continue;
    const info = ctx.sources[o.src];
    // the face as the click starts; the take on screen when the click starts before the camera is on (a slide
    // change that fires before the cut to the deck)
    const f = faceAt(faces[o.src], faceMs) ?? faceAt(faces[o.src], atMs);
    if (!info || !f) continue;
    const kx = o.dst.w / o.crop.w;
    const ky = o.dst.h / o.crop.h;
    const x = o.dst.x + (f.x * info.width - o.crop.x) * kx;
    const y = o.dst.y + (f.y * info.height - o.crop.y) * ky;
    const w = f.width * info.width * kx;
    const h = f.height * info.height * ky;
    // a face whose centre this picture crops away is not the one it shows
    const cx = x + w / 2;
    const cy = y + h / 2;
    if (cx < o.dst.x || cx > o.dst.x + o.dst.w || cy < o.dst.y || cy > o.dst.y + o.dst.h) continue;
    const area = o.dst.w * o.dst.h;
    if (!best || area > best.area) best = { area, box: { x, y, w, h } };
  }
  return best?.box;
}

/** The face boxes a compile measured, beside the deck video: what the next compile captures with. */
export const faceVarsFileFor = (video: string) => path.join(path.dirname(video), "face-vars.json");

/** A click's place among the clicks that reach its state: the n-th time the deck goes to slide:click. */
function stateKeys(clicks: DeckClick[]): string[] {
  const seen = new Map<string, number>();
  return clicks.map((c) => {
    const k = `${c.slide}:${c.click}`;
    const n = seen.get(k) ?? 0;
    seen.set(k, n + 1);
    return `${k}#${n}`;
  });
}

/** The clicks with `boxes` (by click) on them; a click without one carries none. */
export function withFaces(clicks: DeckClick[], boxes: (FaceBox | undefined)[]): DeckClick[] {
  return clicks.map(({ face: _f, ...c }, i) => (boxes[i] ? { ...c, face: boxes[i] } : c));
}

/** Read the last compile's boxes onto these clicks, matched by state and its occurrence (a retimed click keeps its box). */
export function lastFaces(video: string, clicks: DeckClick[]): (FaceBox | undefined)[] {
  let saved: Record<string, FaceBox> = {};
  try {
    saved = JSON.parse(fs.readFileSync(faceVarsFileFor(video), "utf8")) as Record<string, FaceBox>;
  } catch {
    return clicks.map(() => undefined);
  }
  return stateKeys(clicks).map((k) => saved[k]);
}

/** Keep the boxes for the next compile. */
export function saveFaces(video: string, clicks: DeckClick[], boxes: (FaceBox | undefined)[]): void {
  const keys = stateKeys(clicks);
  const out: Record<string, FaceBox> = {};
  boxes.forEach((b, i) => {
    if (b) out[keys[i]] = b;
  });
  fs.writeFileSync(faceVarsFileFor(video), JSON.stringify(out, null, 1));
}
