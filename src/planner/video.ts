/**
 * Video state track computation: layout splits, source switching, face bounds, PIP.
 *
 * Step 7 of the planning pipeline.
 */

import {
  cameraEqual,
  type CameraDirective,
  type FaceBounds,
  type FaceBoundsSample,
  type PipAnimation,
  type SwitchDir,
  type SwitchType,
} from "../types/timeline";
import type {
  EntryTiming,
  OverlayEntry,
  SwitchEnter,
  VideoProps,
  VideoSplitLayout,
  SourceTimeLookup,
} from "../types/composition";
import type { DirectiveIndex } from "./directives";
import { lookupDirective, toCameraDirective } from "./directives";
import { parseSwitchAnim, SWITCH_DEFAULT_MS, switchDefaultMs } from "../verb-registry";

// --- Types ---

interface VideoEntriesInput {
  durationMs: number;
  videos: Record<string, string>;
  listEntries: OverlayEntry[];
  gaugeEntries: OverlayEntry[];
  /** other overlays that claim part of the frame for the video (kit graphics with a host area) */
  claimEntries?: OverlayEntry[];
  /** where shots start: a split that hands straight to one keeps its claim to the end */
  shotStartsMs?: number[];
  pipSuppressEntries: OverlayEntry[];
  dirIndex: DirectiveIndex;
  faceSamplesByPath: Record<string, FaceBoundsSample[]>;
  sourceTimeAt: SourceTimeLookup;
}

interface SplitOverlay {
  startMs: number;
  endMs: number;
  layout: VideoSplitLayout;
}

/**
 * A stretch of the video layer with one source, layout, camera and PiP. The composition's video
 * entries are these minus the PiP transition fields, which are the script's business only: the
 * planner reads them when it emits the pip layer (`emitPipEntries`) and the renderer never sees them.
 */
export interface VideoInterval {
  startMs: number;
  endMs: number;
  layout: "full" | VideoSplitLayout;
  faceBounds?: FaceBounds;
  camera?: CameraDirective;
  src: string;
  pipSrc?: string;
  pipFaceBounds?: FaceBounds;
  pipPos?: string;
  /** How the PiP enters and leaves, when it really appears or disappears (default scale). */
  pipAnim?: PipAnimation;
  /** false: the PiP's entrance/exit is not motion-blurred (`> switch … blur=off`) */
  pipBlur?: boolean;
  /** `> switch … pip-ms=` / `pip-gap=` standing here */
  pipMs?: number;
  pipGap?: number;
  enter?: SwitchEnter;
}

// --- Helpers ---

function layoutEqual(a: "full" | VideoSplitLayout, b: "full" | VideoSplitLayout): boolean {
  if (a === "full" && b === "full") return true;
  if (a === "full" || b === "full") return false;
  if (a.side !== b.side) return false;
  if ("widthFrac" in a && "widthFrac" in b) return a.widthFrac === b.widthFrac;
  if ("heightFrac" in a && "heightFrac" in b) return a.heightFrac === b.heightFrac;
  return false;
}

/**
 * Get face bounds at a given time from samples (uses first face). Samples mapped through a cut carry the stretch
 * their take plays in (keepMs): the closest sample is taken from the take on screen at `timeMs`, not from across a
 * seam, and from anywhere only when that take has none.
 */
export function getFaceBoundsAtTime(samples: FaceBoundsSample[], timeMs: number): FaceBounds | undefined {
  const inTake = samples.filter((s) => !s.keepMs || (timeMs >= s.keepMs[0] && timeMs < s.keepMs[1]));
  return nearestFace(inTake.length > 0 ? inTake : samples, timeMs);
}

function nearestFace(samples: FaceBoundsSample[], timeMs: number): FaceBounds | undefined {
  if (samples.length === 0) return undefined;

  // Find the closest sample
  let closest = samples[0];
  let minDist = Math.abs(samples[0].timeMs - timeMs);

  for (const sample of samples) {
    const dist = Math.abs(sample.timeMs - timeMs);
    if (dist < minDist) {
      closest = sample;
      minDist = dist;
    }
  }

  if (!closest.faces || closest.faces.length === 0) return undefined;
  const face = closest.faces[0];
  return {
    x: face.x,
    y: face.y,
    width: face.width,
    height: face.height,
  };
}

/**
 * Face bounds for a whole stretch of source time: the median face over every sample in it, so a
 * moment of turning away (or a bad detection) doesn't set the crop for the whole segment.
 * Falls back to the sample nearest the middle when the stretch holds no faces.
 */
export function getFaceBoundsOver(samples: FaceBoundsSample[], startMs: number, endMs: number): FaceBounds | undefined {
  const faces = samples
    .filter((s) => s.timeMs >= startMs && s.timeMs < endMs && s.faces?.length)
    .map((s) => s.faces[0]);
  if (faces.length === 0) return getFaceBoundsAtTime(samples, (startMs + endMs) / 2);
  const median = (xs: number[]) => {
    const a = [...xs].sort((p, q) => p - q);
    return a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2;
  };
  const width = median(faces.map((f) => f.width));
  const height = median(faces.map((f) => f.height));
  const cx = median(faces.map((f) => f.x + f.width / 2));
  const cy = median(faces.map((f) => f.y + f.height / 2));
  return { x: cx - width / 2, y: cy - height / 2, width, height };
}

/**
 * The transition into the shot that starts at `atMs`: the `anim=` of an `active` firing on this very
 * cut, else the standing `> switch`, else a cut (no transition). A bare push or slide picks its
 * direction so going away from the host and coming back mirror each other: the incoming shot moves
 * left (enters from the right) leaving the host, and moves right coming back to it.
 */
/** `dir=vary`: the direction a round trip leaves the host in, turning a quarter each trip. */
const VARY_DIRS: SwitchDir[] = ["left", "up", "right", "down"];
const OPPOSITE: Record<SwitchDir, SwitchDir> = { left: "right", right: "left", up: "down", down: "up" };

export function resolveSwitchEnter(
  dirIndex: DirectiveIndex,
  atMs: number,
  toHost: boolean,
  trip = 0,
): SwitchEnter | undefined {
  const standing = lookupDirective(dirIndex, "switch", atMs);
  let type: SwitchType = (standing?.type as SwitchType | undefined) ?? "cut";
  let durationMs = standing?.durationMs ?? SWITCH_DEFAULT_MS;
  let dir: SwitchDir | undefined;

  const active = lookupDirective(dirIndex, "active", atMs);
  if (active?.switchAnim && Math.abs(active.startMs - atMs) < 1) {
    const anim = parseSwitchAnim(active.switchAnim);
    // a whip or zoom on one cut under a standing fade takes its own length, not the fade's
    if (anim.type !== type && (anim.type === "whip" || anim.type === "zoom")) durationMs = switchDefaultMs(anim.type);
    type = anim.type;
    if (anim.durationMs != null) durationMs = anim.durationMs;
    dir = anim.dir;
  }

  if (type === "cut" || durationMs <= 0) return undefined;
  if ((type === "push" || type === "slide" || type === "whip") && !dir) {
    const out = standing?.dirs === "vary" ? VARY_DIRS[trip % VARY_DIRS.length] : "left";
    dir = toHost ? OPPOSITE[out] : out;
  }
  const standingFlash = standing?.flash as number | undefined;
  const flash = (type === "whip" || type === "zoom") && standingFlash != null ? standingFlash : undefined;
  return {
    type,
    durationMs,
    ...(dir ? { dir } : {}),
    ...(standing?.blur === false ? { blur: false } : {}),
    ...(flash != null ? { flash } : {}),
  };
}

// --- Main ---

/** The video layer's entries for a script (`planVideoIntervals` then `toVideoEntries`). */
export function emitVideoEntries(
  input: VideoEntriesInput,
): (EntryTiming & { component: "video"; props: VideoProps })[] {
  return toVideoEntries(planVideoIntervals(input));
}

/**
 * The video layer as merged intervals: one per stretch with the same source, layout, camera and PiP
 * (PiP transition fields included, so a `> switch` or `pip-anim=` change splits them like a source
 * change does), each with its median face crop and, on a non-cut source change, its switch transition.
 */
export function planVideoIntervals(input: VideoEntriesInput): VideoInterval[] {
  const { durationMs, videos, listEntries, gaugeEntries, dirIndex, faceSamplesByPath } = input;
  const defaultSource = Object.values(videos)[0];
  // Collect split-affecting overlays from pre-computed layoutClaims.
  // Release the layout claim 500ms early so the video expands to full while the
  // overlay's exit animation (slide-off) is still covering the transition area.
  const LAYOUT_RELEASE_MS = 500;
  const splits: SplitOverlay[] = [];

  const claimants = [...listEntries, ...gaugeEntries, ...(input.claimEntries ?? [])];
  for (const entry of claimants) {
    if (entry.layoutClaim) {
      // ...unless a shot or another split takes the frame the moment the overlay ends: then an early
      // release only flashes the full-frame host for half a second in between
      const handsToShot =
        (input.shotStartsMs ?? []).some((s) => Math.abs(s - entry.endMs) <= 100) ||
        claimants.some((o) => o !== entry && o.layoutClaim && Math.abs(o.startMs - entry.endMs) <= 100);
      const claimEnd = handsToShot ? entry.endMs : Math.max(entry.startMs, entry.endMs - LAYOUT_RELEASE_MS);
      splits.push({ startMs: entry.startMs, endMs: claimEnd, layout: entry.layoutClaim });
    }
  }

  splits.sort((a, b) => a.startMs - b.startMs);

  // Build time breakpoints from window boundaries
  const breakpoints = new Set<number>();
  breakpoints.add(0);
  breakpoints.add(durationMs);

  for (const w of dirIndex.windows) {
    breakpoints.add(w.startMs);
  }

  for (const s of splits) {
    breakpoints.add(s.startMs);
    breakpoints.add(s.endMs);
  }

  for (const e of input.pipSuppressEntries) {
    breakpoints.add(e.startMs);
    breakpoints.add(e.endMs);
  }

  const sorted = [...breakpoints].sort((a, b) => a - b);
  const intervals: VideoInterval[] = [];

  for (let i = 0; i < sorted.length - 1; i++) {
    const startMs = sorted[i];
    const endMs = sorted[i + 1];
    if (endMs <= startMs) continue;

    const mid = (startMs + endMs) / 2;

    // A PiP in a slide's region (`active deck pip=head pos=region:<id>`): the slide lays the frame out, so a
    // graphic's claim on part of the frame doesn't split the deck, and nothing hides the PiP (it sits under
    // Studio's graphics, deck/over.ts layRegionPips)
    const regionPip = (lookupDirective(dirIndex, "active", mid)?.pipPos ?? "").startsWith("region:");
    // Check if any split overlay is active at this interval
    const activeSplit = regionPip ? undefined : splits.find((s) => s.startMs <= mid && s.endMs > mid);
    const layout: "full" | VideoSplitLayout = activeSplit ? activeSplit.layout : "full";

    // Get camera state at this time
    const cameraAction = lookupDirective(dirIndex, "camera", mid);
    const camera = cameraAction ? toCameraDirective(cameraAction) : undefined;

    // Resolve active video source at this time
    // List panels with active= override the directive-based source for their duration
    const listOverride = listEntries.find((e) => e.props.active && e.startMs <= mid && e.endMs > mid);
    const activeAction = lookupDirective(dirIndex, "active", mid);
    const activeName = (listOverride?.props.active as string) ?? activeAction?.name;
    const src = (activeName ? videos[activeName] : undefined) ?? defaultSource;

    // Convert composition time to source time for face-bounds lookup (face-bounds are in source time)
    const sourceMid = input.sourceTimeAt(src, mid);

    // Get face bounds at midpoint from per-source map (using source time)
    const srcFaceSamples = faceSamplesByPath?.[src];
    const faceBounds = srcFaceSamples ? getFaceBoundsAtTime(srcFaceSamples, sourceMid) : undefined;

    // Resolve PIP overlay source — suppress during layout-affecting or fullscreen overlays
    const pipName = activeAction?.pip;
    const pipRawSrc = pipName ? videos[pipName] : undefined;
    const hasLayoutOverlay = activeSplit != null;
    const hasPipSuppress = !regionPip && input.pipSuppressEntries.some((e) => e.startMs <= mid && e.endMs > mid);
    const pipSrc = pipRawSrc && !hasLayoutOverlay && !hasPipSuppress ? pipRawSrc : undefined;
    const pipFaceSamples = pipSrc ? faceSamplesByPath?.[pipSrc] : undefined;
    const pipSourceMid = pipSrc ? input.sourceTimeAt(pipSrc, mid) : mid;
    const pipFaceBounds = pipFaceSamples ? getFaceBoundsAtTime(pipFaceSamples, pipSourceMid) : undefined;

    const pipPos = pipSrc ? activeAction?.pipPos : undefined;
    // The PiP's entrance/exit: this active's pip-anim=, else the standing `> switch pip=`, else scale.
    // Stamped on every entry; plan-composition applies it only where the PiP really appears or leaves.
    const standingSwitch = lookupDirective(dirIndex, "switch", mid);
    const pipAnim = pipSrc
      ? (activeAction?.pipAnim ?? (standingSwitch?.pip as PipAnimation | undefined) ?? "scale")
      : undefined;
    const pipBlur = pipSrc && standingSwitch?.blur === false ? false : undefined;
    const pipMs = pipSrc ? (standingSwitch?.pipMs as number | undefined) : undefined;
    const pipGap = pipSrc ? (standingSwitch?.pipGap as number | undefined) : undefined;
    intervals.push({
      startMs,
      endMs,
      layout,
      faceBounds,
      camera,
      src,
      pipSrc,
      pipFaceBounds,
      pipPos,
      pipAnim,
      pipBlur,
      pipMs,
      pipGap,
    });
  }

  // Merge adjacent intervals with same layout and camera
  const merged: VideoInterval[] = [];
  for (const interval of intervals) {
    const last = merged[merged.length - 1];
    if (
      last?.endMs === interval.startMs &&
      last.src === interval.src &&
      last.pipSrc === interval.pipSrc &&
      last.pipPos === interval.pipPos &&
      last.pipAnim === interval.pipAnim &&
      last.pipBlur === interval.pipBlur &&
      last.pipMs === interval.pipMs &&
      last.pipGap === interval.pipGap &&
      layoutEqual(last.layout, interval.layout) &&
      cameraEqual(last.camera, interval.camera)
    ) {
      last.endMs = interval.endMs;
    } else {
      merged.push({ ...interval });
    }
  }

  // Each merged segment's crop follows its median face, not the one sample at its first piece's middle
  for (const seg of merged) {
    const samples = faceSamplesByPath?.[seg.src];
    if (samples)
      seg.faceBounds = getFaceBoundsOver(
        samples,
        input.sourceTimeAt(seg.src, seg.startMs),
        input.sourceTimeAt(seg.src, seg.endMs),
      );
    const pipSamples = seg.pipSrc ? faceSamplesByPath?.[seg.pipSrc] : undefined;
    if (pipSamples)
      seg.pipFaceBounds = getFaceBoundsOver(
        pipSamples,
        input.sourceTimeAt(seg.pipSrc!, seg.startMs),
        input.sourceTimeAt(seg.pipSrc!, seg.endMs),
      );
  }

  // A source change is a camera switch: stamp its transition (none for a cut, so plain scripts are unchanged)
  // trip: which round trip away from the host this switch belongs to (the way back shares its number)
  let trip = -1;
  for (let i = 1; i < merged.length; i++) {
    const seg = merged[i];
    if (seg.src === merged[i - 1].src) continue;
    const toHost = seg.src === defaultSource;
    if (merged[i - 1].src === defaultSource) trip++;
    const enter = resolveSwitchEnter(dirIndex, seg.startMs, toHost, Math.max(0, trip));
    if (enter) seg.enter = enter;
  }

  return merged;
}

/** Composition video entries from the intervals: what the renderer draws, without the PiP transition fields. */
export function toVideoEntries(
  intervals: VideoInterval[],
): (EntryTiming & { component: "video"; props: VideoProps })[] {
  return intervals.map((seg) => ({
    startMs: seg.startMs,
    endMs: seg.endMs,
    component: "video" as const,
    props: {
      src: seg.src,
      layout: seg.layout,
      faceBounds: seg.faceBounds,
      sourceStartMs: seg.startMs,
      ...(seg.camera ? { camera: seg.camera } : {}),
      ...(seg.pipSrc ? { pipSrc: seg.pipSrc } : {}),
      ...(seg.pipFaceBounds ? { pipFaceBounds: seg.pipFaceBounds } : {}),
      ...(seg.pipPos ? { pipPos: seg.pipPos } : {}),
      ...(seg.enter ? { enter: seg.enter } : {}),
    },
  }));
}
