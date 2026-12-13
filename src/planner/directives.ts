/**
 * Directive index and layout window utilities.
 *
 * Builds a queryable index from resolved actions: layout windows (time slices
 * with camera/active state) and per-verb sorted arrays for O(log n) lookup.
 */

import type {
  CameraDirective,
  DepthMove,
  ImgAnimation,
  ListLayout,
  ListSide,
  ListSize,
  PipAnimation,
} from "../types/timeline";
import { VERB_REGISTRY } from "../verb-registry";

// --- Resolved action (after end time resolution) ---

export interface ResolvedAction {
  verb: string;
  startMs: number;
  endMs: number;
  // Known verb-specific fields (same hybrid pattern as FlatAction)
  src?: string;
  text?: string;
  name?: string;
  title?: string;
  pos?: string;
  style?: string;
  icon?: string;
  vol?: number;
  amount?: number;
  preset?: string;
  origin?: string;
  state?: string;
  pip?: string;
  pipPos?: string;
  switchAnim?: string;
  pipAnim?: PipAnimation;
  durationMs?: number;
  zoom?: number;
  anim?: ImgAnimation;
  intensity?: number;
  left?: string;
  right?: string;
  heading?: string;
  source?: string;
  colors?: string;
  type?: string;
  bg?: string;
  active?: string;
  reveal?: boolean;
  images?: string[];
  value?: number;
  logo?: string;
  layout?: ListLayout;
  side?: ListSide;
  size?: ListSize;
  [key: string]: unknown;
}

// --- Layout window types & index ---

export interface LayoutWindow {
  startMs: number;
  endMs: number;
  camera?: CameraDirective;
  activeSource?: string;
  pipSource?: string;
  /** The slide on screen while the PiP is in one of its regions: there a slide change is the layout change */
  slide?: string;
}

export interface DirectiveIndex {
  windows: LayoutWindow[];
  /** Per-verb sorted entries for O(log n) lookup */
  byVerb: Map<string, ResolvedAction[]>;
}

/** Build a directive index from resolved actions. */
export function buildDirectiveIndex(resolvedActions: ResolvedAction[], durationMs: number): DirectiveIndex {
  // Collect persistent layout-channel verbs and sort by startMs
  const layoutActions = resolvedActions
    .filter((a) => {
      const reg = VERB_REGISTRY[a.verb];
      return reg?.persistent && reg.occupies?.includes("layout");
    })
    .sort((a, b) => a.startMs - b.startMs);

  // Build windows by walking chronologically
  // With the camera in a slide's hole (`active deck pip=head pos=region:<id>`) the slide lays the frame out, so a
  // slide change ends a graphic the way a change of `active` does
  const slideActions = resolvedActions.filter((a) => a.verb === "slide").sort((a, b) => a.startMs - b.startMs);
  const boundaries = new Set<number>();
  boundaries.add(0);
  for (const a of [...layoutActions, ...slideActions]) {
    boundaries.add(a.startMs);
  }

  const sortedBoundaries = [...boundaries].sort((a, b) => a - b);

  // Track current camera/active state
  let currentCamera: CameraDirective | undefined;
  let currentActive: string | undefined;
  let currentPip: string | undefined;
  let currentRegionPip = false;
  let currentSlide: string | undefined;

  const windows: LayoutWindow[] = [];

  for (let i = 0; i < sortedBoundaries.length; i++) {
    const startMs = sortedBoundaries[i];
    const endMs = i + 1 < sortedBoundaries.length ? sortedBoundaries[i + 1] : durationMs;

    // Apply any camera/active changes at this boundary
    for (const a of layoutActions) {
      if (a.startMs === startMs) {
        if (a.verb === "camera") currentCamera = toCameraDirective(a);
        if (a.verb === "active") {
          currentActive = a.name;
          currentPip = a.pip;
          currentRegionPip = typeof a.pipPos === "string" && a.pipPos.startsWith("region:");
        }
      }
    }
    for (const a of slideActions) if (a.startMs === startMs) currentSlide = String(a.slideName ?? a.slide);

    if (endMs <= startMs) continue; // skip zero-length

    windows.push({
      startMs,
      endMs,
      ...(currentCamera ? { camera: currentCamera } : {}),
      ...(currentActive ? { activeSource: currentActive } : {}),
      ...(currentPip ? { pipSource: currentPip } : {}),
      ...(currentRegionPip && currentSlide !== undefined ? { slide: currentSlide } : {}),
    });
  }

  // Index all persistent (directive) verbs as sorted arrays
  const DIRECTIVE_VERBS = Object.entries(VERB_REGISTRY)
    .filter(([, def]) => def.persistent)
    .map(([name]) => name);
  const byVerb = new Map<string, ResolvedAction[]>();
  for (const verb of DIRECTIVE_VERBS) {
    const entries = resolvedActions.filter((a) => a.verb === verb).sort((a, b) => a.startMs - b.startMs);
    if (entries.length > 0) byVerb.set(verb, entries);
  }

  return { windows, byVerb };
}

/** Binary search: find latest entry with startMs <= timeMs. */
export function lookupDirective(index: DirectiveIndex, verb: string, timeMs: number): ResolvedAction | undefined {
  const entries = index.byVerb.get(verb);
  if (!entries || entries.length === 0) return undefined;

  let lo = 0;
  let hi = entries.length - 1;
  let result: ResolvedAction | undefined;

  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (entries[mid].startMs <= timeMs) {
      result = entries[mid];
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  return result;
}

/** Binary search: find the endMs of the window containing startMs. */
/**
 * Like windowEndAt, but carried across boundaries that change nothing a window holds (an `active`
 * that only moves the PiP's corner): an overlay or shot running across one isn't cut there.
 */
export function layoutEndAt(windows: LayoutWindow[], startMs: number, opts: { slides?: boolean } = {}): number {
  let end = windowEndAt(windows, startMs);
  // the camera (a push-in, a breathe) moves the host, not the layout: it does not end a graphic. A slide change
  // does, with the camera in a slide's hole, for what's drawn over the frame (`slides`); a shot placed in one of
  // the slide's regions is the slide's own and plays through its transition.
  const key = (w: LayoutWindow) =>
    JSON.stringify([w.activeSource ?? null, w.pipSource ?? null, opts.slides === false ? null : (w.slide ?? null)]);
  let cur = windows.find((w) => w.startMs <= startMs && startMs < w.endMs);
  while (cur) {
    const next = windows.find((w) => w.startMs === cur!.endMs);
    if (!next || key(next) !== key(cur)) break;
    end = next.endMs;
    cur = next;
  }
  return end;
}

export function windowEndAt(windows: LayoutWindow[], startMs: number): number {
  if (windows.length === 0) return Infinity;

  let lo = 0;
  let hi = windows.length - 1;

  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const w = windows[mid];
    if (startMs < w.startMs) {
      hi = mid - 1;
    } else if (startMs >= w.endMs) {
      lo = mid + 1;
    } else {
      return w.endMs;
    }
  }

  // startMs is at or past the last window — unreachable in normal operation since
  // overlays always start within a layout window; kept as a safe fallback.
  return windows[windows.length - 1].endMs;
}

/** Extract CameraDirective from a resolved "camera" verb action. */
export function toCameraDirective(action: ResolvedAction): CameraDirective {
  const { preset, zoom, amount, breathe, period, depth } = action;
  // `origin="59% 53%"` on a cue; commas stand for spaces, as `> camera origin=` allows
  const origin = typeof action.origin === "string" ? action.origin.replace(/,/g, " ") : action.origin;
  // `sfx=` on the cue: the sound on this camera change (src/sfx/cues.ts, docs/sfx.md)
  const sfx = typeof action.sfx === "string" ? { sfx: action.sfx } : {};
  if (preset === "slowZoom") {
    return {
      preset: "slowZoom",
      ...(amount != null ? { amount } : {}),
      ...(breathe != null ? { breathe: breathe as boolean } : {}),
      ...(period != null ? { period: period as number } : {}),
      ...(depth != null ? { depth: depth as DepthMove } : {}),
      ...(zoom != null ? { zoom } : {}),
      ...(origin != null ? { origin } : {}),
      ...sfx,
    };
  }
  return {
    preset: "static" as const,
    ...(zoom != null ? { zoom } : {}),
    ...(origin != null ? { origin } : {}),
    ...sfx,
  };
}
