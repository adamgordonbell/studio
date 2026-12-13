/**
 * Zoom track computation: breathing (slow zoom) and punch zoom.
 *
 * Step 8 of the planning pipeline.
 */

import type { ZoomSegment, BreatheSegment, DepthMove } from "../types/timeline";
import type { EntryTiming, VideoProps } from "../types/composition";
import { CAMERA } from "./policy";
import type { ResolvedAction, LayoutWindow } from "./directives";

// --- Types ---

interface RawZoomExtent {
  startMs: number;
  endMs: number;
  baseAmount: number;
  /** `breathe=off`: push in across the extent instead of cycling. */
  push?: boolean;
  /** `period=`, in ms: a fixed breathing cycle instead of the adaptive one. */
  periodMs?: number;
  /** `parallax=` / `dof=`: the move with depth (docs/parallax.md) */
  depth?: DepthMove;
}

interface JumpEvent {
  startMs: number;
  endMs: number;
  amount: number;
  hold?: boolean;
}

// --- Internals ---

function collectBreathingExtents(durationMs: number, windows: LayoutWindow[]): RawZoomExtent[] {
  const extents: RawZoomExtent[] = [];
  let segStart: number | null = null;
  let cur: Omit<RawZoomExtent, "startMs" | "endMs"> = { baseAmount: CAMERA.breathAmount };

  // Every window gets an extent: slowZoom breathes at its amount, anything else (static) at 0.
  // A zero-amplitude extent is inert on its own, but it is what lets jump / jump-hold punch-ins
  // land under `camera static` — they used to be dropped there, so a cut could not be disguised
  // with a punch-in unless the camera was also breathing.
  for (const w of windows) {
    const slow = w.camera?.preset === "slowZoom" ? w.camera : undefined;
    const next = {
      baseAmount: slow ? (slow.amount ?? CAMERA.breathAmount) : 0,
      ...(slow?.breathe === false ? { push: true } : {}),
      ...(slow?.period != null ? { periodMs: slow.period * 1000 } : {}),
      ...(slow?.depth ? { depth: slow.depth } : {}),
    };
    const changed =
      next.baseAmount !== cur.baseAmount ||
      next.push !== cur.push ||
      next.periodMs !== cur.periodMs ||
      JSON.stringify(next.depth) !== JSON.stringify(cur.depth);
    if (segStart !== null && changed) {
      extents.push({ startMs: segStart, endMs: w.startMs, ...cur });
      segStart = null;
    }
    if (segStart === null) {
      segStart = w.startMs;
      cur = next;
    }
  }

  if (segStart !== null) {
    extents.push({ startMs: segStart, endMs: durationMs, ...cur });
  }

  return extents;
}

function collectJumpEvents(actions: ResolvedAction[]): JumpEvent[] {
  const jumps: JumpEvent[] = [];
  for (const action of actions) {
    if (action.verb === "jump" && action.endMs > action.startMs) {
      jumps.push({
        startMs: action.startMs,
        endMs: action.endMs,
        amount: action.amount ?? CAMERA.defaultJumpAmount,
      });
    } else if (action.verb === "jump-hold" && action.endMs > action.startMs) {
      jumps.push({
        startMs: action.startMs,
        endMs: action.endMs,
        amount: action.amount ?? CAMERA.defaultJumpAmount,
        hold: true,
      });
    }
  }
  return jumps;
}

function adaptiveBreathParams(durationMs: number, baseAmount: number): { periodMs: number; amount: number } {
  // static camera: never drift toward breathMinAmount on long segments
  if (baseAmount === 0) return { periodMs: CAMERA.breathPeriodMs, amount: 0 };
  if (durationMs < CAMERA.breathCompressMs) {
    const t = Math.max(1 - durationMs / CAMERA.breathCompressMs, 0);
    const periodMs = CAMERA.breathPeriodMs + t * (CAMERA.breathMinPeriodMs - CAMERA.breathPeriodMs);
    return { periodMs, amount: baseAmount };
  }
  if (durationMs <= CAMERA.breathStretchMs) {
    return { periodMs: CAMERA.breathPeriodMs, amount: baseAmount };
  }
  const t = Math.min((durationMs - CAMERA.breathStretchMs) / (60000 - CAMERA.breathStretchMs), 1);
  const periodMs = CAMERA.breathPeriodMs + t * (CAMERA.breathMaxPeriodMs - CAMERA.breathPeriodMs);
  const amount = baseAmount + t * (CAMERA.breathMinAmount - baseAmount);
  return { periodMs, amount };
}

function makeBreatheSegment(startMs: number, endMs: number, ext: RawZoomExtent, initialPhase: number): BreatheSegment {
  const seg = breatheSegment(startMs, endMs, ext, initialPhase);
  return ext.depth ? { ...seg, depth: ext.depth, windowStartMs: ext.startMs } : seg;
}

function breatheSegment(startMs: number, endMs: number, ext: RawZoomExtent, initialPhase: number): BreatheSegment {
  // A push or a fixed period is the author's exact ask: no adaptive stretching or shrinking.
  if (ext.push) {
    const push = { startMs: ext.startMs, endMs: ext.endMs };
    return {
      type: "breathe",
      startMs,
      endMs,
      amount: ext.baseAmount,
      periodMs: CAMERA.breathPeriodMs,
      initialPhase: 0,
      push,
    };
  }
  if (ext.periodMs != null) {
    return { type: "breathe", startMs, endMs, amount: ext.baseAmount, periodMs: ext.periodMs, initialPhase };
  }
  const { periodMs, amount } = adaptiveBreathParams(endMs - startMs, ext.baseAmount);
  return { type: "breathe", startMs, endMs, amount, periodMs, initialPhase };
}

function endPhase(seg: BreatheSegment): number {
  const durationMs = seg.endMs - seg.startMs;
  const totalElapsed = durationMs + seg.initialPhase * seg.periodMs;
  return (totalElapsed % seg.periodMs) / seg.periodMs;
}

// --- Public API ---

export function planZoomTrack(actions: ResolvedAction[], durationMs: number, windows: LayoutWindow[]): ZoomSegment[] {
  const extents = collectBreathingExtents(durationMs, windows);
  const jumps = collectJumpEvents(actions);
  const track: ZoomSegment[] = [];
  let carriedPhase = 0;

  for (const ext of extents) {
    const overlapping = jumps
      .filter((j) => j.startMs < ext.endMs && j.endMs > ext.startMs)
      .sort((a, b) => a.startMs - b.startMs);

    let cursor = ext.startMs;

    for (const jump of overlapping) {
      if (jump.startMs > cursor) {
        const seg = makeBreatheSegment(cursor, jump.startMs, ext, carriedPhase);
        track.push(seg);
        carriedPhase = endPhase(seg);
      }

      if (jump.hold) {
        const holdEndMs = jump.endMs;
        const decayEndMs = holdEndMs + CAMERA.jumpHoldDecayMs;
        track.push({ type: "jump", startMs: jump.startMs, endMs: decayEndMs, amount: jump.amount, holdEndMs });
      } else {
        track.push({ type: "jump", startMs: jump.startMs, endMs: jump.endMs, amount: jump.amount });
      }

      carriedPhase = 0;
      cursor = jump.endMs + CAMERA.jumpCooldownMs;
    }

    if (cursor < ext.endMs) {
      const seg = makeBreatheSegment(cursor, ext.endMs, ext, carriedPhase);
      track.push(seg);
      carriedPhase = endPhase(seg);
    }
  }

  return track;
}

export function stampZoom(
  videoEntries: (EntryTiming & { component: "video"; props: VideoProps })[],
  zoomTrack: ZoomSegment[],
): void {
  for (const entry of videoEntries) {
    const overlapping = zoomTrack.filter((z) => z.startMs < entry.endMs && z.endMs > entry.startMs);
    if (overlapping.length > 0) {
      entry.props.zoomSegments = overlapping;
    }
  }
}

const inRegion = (pos: unknown): boolean => typeof pos === "string" && pos.startsWith("region:");

/**
 * The script's zoom verbs (camera slowZoom, jump, jump-hold) act on what the viewer is looking at. With a camera
 * in a slide's region (`active deck pip=host pos=region:…`) that is the camera while the slide shows it, and the
 * slide while it doesn't: both entries carry the zoom, and the renderer gives it to one of them per frame (the
 * slide yields while the region is on screen: ContinuousVideo, props.pipRegionKeys).
 */
export function stampRegionZoom(
  pipEntries: { startMs: number; endMs: number; props: Record<string, unknown> }[],
  zoomTrack: ZoomSegment[],
): void {
  for (const entry of pipEntries) {
    if (!inRegion(entry.props.pos)) continue;
    const overlapping = zoomTrack.filter((z) => z.startMs < entry.endMs && z.endMs > entry.startMs);
    if (overlapping.length > 0) entry.props.zoomSegments = overlapping;
  }
}
