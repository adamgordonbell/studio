/**
 * planComposition: Timeline + metadata → Composition
 *
 * Orchestrator that threads state through the planning pipeline.
 * Individual steps are implemented in sibling modules.
 *
 * Processing order:
 * 1. Resolve action end times        (local)
 * 2. Emit overlay layers             (local)
 * 3. Group list segments             (groups.ts)
 * 4. Group verb runs (definition, gauge)  (groups.ts)
 * 4b. Layout handoff                 (local)
 * 5. Group sequences                 (groups.ts)
 * 6. Paginate captions               (local, uses captions.ts)
 * 7. Compute video state track       (video.ts)
 * 8. Compute zoom                    (zoom.ts)
 * 9. Resolve theme                   (local)
 * 10. Emit audio                     (local)
 * 11. Emit mask                      (local)
 */

import { regionId } from "../regions/regions";
import type { Timeline, FlatAction, FaceBoundsSample, Token, Theme } from "../types/timeline";
import type {
  Composition,
  Layer,
  VideoProps,
  CaptionProps,
  AudioProps,
  MaskProps,
  OverlayEntry,
  EntryTiming,
  SourceTimeLookup,
  PipTransition,
} from "../types/composition";
import { VERB_REGISTRY, COMPONENT_TO_VERB, PIP_ENTER_MS, PIP_EXIT_MS } from "../verb-registry";
import { LAYOUT_HANDOFF } from "./policy";
import { planCaptionPages } from "./captions";
import { timeTypeWords, typeFaces } from "./type-block";
import { TITLE_FAMILY, titleFamilyProps } from "./titles-block";
import { timeCollage } from "./collage-block";
import { chartProps } from "./chart-block";
import { DEFAULT_THEME, THEME_PRESETS } from "../themes";

// --- Sibling modules ---
import type { ResolvedAction, DirectiveIndex, LayoutWindow } from "./directives";
import { buildDirectiveIndex, layoutEndAt, lookupDirective, windowEndAt } from "./directives";
import { nextPictureChange } from "./next-change";
import {
  groupListSegments,
  groupListSectionIntros,
  groupVerbRuns,
  groupSequences,
  mergeIntervals,
  collectChannelIntervals,
} from "./groups";
import { EXIT, planZoomTrack, stampRegionZoom, stampZoom, type CameraCuts } from "./zoom";
import { planVideoIntervals, toVideoEntries, type VideoInterval } from "./video";

// --- Re-exports (public API consumed by tests and other modules) ---
export { buildDirectiveIndex, lookupDirective, windowEndAt } from "./directives";
export { planZoomTrack } from "./zoom";

// --- Input ---

interface PlanInput {
  timeline: Timeline;
  /** Face bounds per video name (name → samples). */
  faceSamplesMap?: Record<string, FaceBoundsSample[]>;
  /** Opaque composition→source time lookup (handles cuts, offsets, etc.). */
  sourceTimeAt?: SourceTimeLookup;
  width: number;
  height: number;
  /** The presets `> theme <name>` can name (src/theme-dirs.ts themePresets): Studio's own when not given. */
  presets?: Record<string, Theme>;
  /** studio.yaml `accent:` (src/project.ts accentOf): the project's accent, over whatever the theme says. */
  accent?: string;
}

// --- Plan context (accumulated state threaded through planning steps) ---

interface PlanContext {
  presets?: Record<string, Theme>;
  accent?: string;
  /** Seams the seam punch toggles at (stamped onto the host entries, PiP included). */
  seamsMs?: number[];
  timeline: Timeline;
  faceSamplesByPath: Record<string, FaceBoundsSample[]>;
  sourceTimeAt: SourceTimeLookup;
  resolvedActions: ResolvedAction[];
  dirIndex: DirectiveIndex;
  /** Flat list of all overlay entries — consumers filter by component/verb as needed. */
  allEntries: OverlayEntry[];
  videoEntries: (EntryTiming & { component: "video"; props: VideoProps })[];
}

// --- Step 1: Resolve action end times ---

/**
 * `overlay` cues whose length the script gave (`dur=N`): an image laid over the whole frame, placed without the
 * camera, so it lasts its length across a camera switch (emitOverlayEntries). Other graphics are placed for the
 * layout they start in, and a switch still ends them.
 */
const givenDur = new WeakSet<ResolvedAction>();

function resolveActionEndTimes(actions: FlatAction[], totalMs = Number.MAX_SAFE_INTEGER): ResolvedAction[] {
  const resolved: ResolvedAction[] = [];

  // Sort actions by startMs for next-anchor computation
  const sorted = [...actions].sort((a, b) => a.startMs - b.startMs);

  for (let i = 0; i < sorted.length; i++) {
    const action = sorted[i];
    const reg = VERB_REGISTRY[action.verb];
    if (!reg) continue;

    // Apply padStart
    const padStartMs = typeof action.padStart === "number" ? action.padStart : 0;
    const startMs = action.startMs + padStartMs;

    let endMs: number;

    if (reg.planning === "start-only") {
      // Start-only verbs get their range anchor endMs if available, otherwise startMs
      // They are handled specially (lists, sfx, definition, gauge)
      const padEndMs = typeof action.padEnd === "number" ? action.padEnd : 0;
      endMs = action.endMs != null ? action.endMs + padEndMs : startMs;
    } else {
      // Duration verbs: resolve endMs
      const padEndMs = typeof action.padEnd === "number" ? action.padEnd : 0;
      const maxMs = reg.maxDurationMs ?? 2000;

      if ((action as { untilNext?: boolean }).untilNext) {
        // dur=next: until the next shot or camera switch (or the end); the shot holds its last frame
        const next = nextPictureChange(sorted, i, startMs);
        endMs = next ? next.startMs + (typeof next.padStart === "number" ? next.padStart : 0) : totalMs;
      } else if (action.dur != null) {
        endMs = startMs + action.dur;
      } else if ((action as { live?: boolean }).live) {
        // clock=live with no dur=: a second camera of the conversation, on to the end
        endMs = totalMs;
      } else if (action.endMs != null) {
        // Range anchor: endMs already set by compiler
        endMs = action.endMs + padEndMs;
      } else if (reg.defaultDurationMs != null) {
        // Fixed default: a card holds for its own time, not until the next cue
        endMs = startMs + reg.defaultDurationMs;
      } else {
        // Smart duration: use next action's startMs as boundary, clamped by maxMs
        const nextAction = sorted.find((a, j) => j > i && a.startMs > action.startMs);
        if (nextAction) {
          endMs = startMs + Math.min(nextAction.startMs - startMs, maxMs);
        } else {
          endMs = startMs + maxMs;
        }
      }
    }

    // Build resolved action, stripping timing-input fields
    const { startMs: _s, endMs: _e, dur: _d, padStart: _ps, padEnd: _pe, ...rest } = action;

    const r = { ...rest, startMs, endMs } as ResolvedAction;
    if (action.verb === "overlay" && action.dur != null && !(action as { untilNext?: boolean }).untilNext)
      givenDur.add(r);
    resolved.push(r);
  }

  return resolved;
}

// --- Step 2: Emit overlay layers ---

/** Verbs handled specially — not emitted as generic overlay entries. */
const SKIP_VERBS = new Set([
  "sfx",
  "jump",
  "jump-hold",
  "list",
  "LIST",
  "list-section-intro",
  "definition",
  "gauge",
  "sequence",
  "badge",
]);

function emitOverlayEntries(ctx: PlanContext): OverlayEntry[] {
  const { resolvedActions: actions, dirIndex } = ctx;
  const windows = dirIndex.windows;
  const entries: OverlayEntry[] = [];

  for (const action of actions) {
    if (SKIP_VERBS.has(action.verb)) continue;

    const reg = VERB_REGISTRY[action.verb];
    if (!reg || reg.layer < 0) continue;
    if (reg.planning === "start-only") continue;
    if (action.endMs <= action.startMs) continue;

    const inRegion = typeof action.pos === "string" && action.pos.startsWith("region:");
    // a camera switch ends what's drawn over the frame, except an `overlay` the script gave a length (dur=N): that
    // lasts through the switch (a label laid over a cut). A slide change still ends it.
    const windowEnd = layoutEndAt(windows, action.startMs, { slides: !inRegion, sources: !givenDur.has(action) });
    const endMs = Math.min(action.endMs, windowEnd);

    const { verb: _v, startMs: _s, endMs: _e, ...rest } = action;
    // editorial type: each word's spoken time, and the faces to place the lines around (./type-block.ts)
    if (action.verb === "type") {
      const lines = (rest as { lines: string[] }).lines;
      Object.assign(rest, {
        lines: timeTypeWords(lines, ctx.timeline.tokens, action.startMs, endMs),
        faces: typeFaces(ctx.faceSamplesByPath, action.startMs, endMs),
      });
    }
    // a screenshot card placed beside the face (docs/callouts.md): the faces over its window, as type has them
    if (action.verb === "screenshot")
      Object.assign(rest, { faces: typeFaces(ctx.faceSamplesByPath, action.startMs, endMs) });

    // image collage: when each image enters, and the faces to place the images around (./collage-block.ts)
    if (action.verb === "collage") {
      const c = rest as { images: string[]; at?: (string | undefined)[]; stagger?: number };
      Object.assign(rest, {
        images: timeCollage(c.images, c.at, c.stagger, ctx.timeline.tokens, action.startMs, endMs),
        faces: typeFaces(ctx.faceSamplesByPath, action.startMs, endMs),
      });
      delete (rest as { at?: unknown }).at;
    }

    // stat counters, title cards and lower thirds: the faces to stand beside, and a chip's spoken word
    if (TITLE_FAMILY.has(action.verb))
      Object.assign(
        rest,
        titleFamilyProps(action.verb, rest, ctx.timeline.tokens, ctx.faceSamplesByPath, action.startMs, endMs),
      );

    // charts: the faces to stand beside, and when the highlight lands (./chart-block.ts)
    if (action.verb === "chart")
      Object.assign(rest, chartProps(rest, ctx.timeline.tokens, ctx.faceSamplesByPath, action.startMs, endMs));

    // A kit graphic that leaves part of the frame for the host claims that part for the video.
    const host = (rest as { host?: { side: "left" | "right"; widthFrac: number } }).host;
    entries.push({
      startMs: action.startMs,
      endMs,
      component: action.verb,
      props: { ...rest, durationMs: endMs - action.startMs },
      ...(host ? { layoutClaim: { side: host.side, widthFrac: host.widthFrac } } : {}),
    });
  }

  return entries;
}

// --- Step 4a: bridge picture gaps ---
// A shot or full-frame graphic that ends a few frames before the next one starts (a seam snap, a pad,
// a graphic's exit) would flash the host for those frames. Hold the first over the gap instead.

const PICTURE_GAP_MS = 300;

export function bridgePictureGaps(entries: OverlayEntry[]): void {
  const pictures = entries
    // a shot in a deck region is a box on the slide, not the frame: nothing to bridge
    .filter(
      (e) =>
        (e.component === "shot" && regionId(e.props.pos) === undefined) ||
        (e.component === "overlay" && e.props.pos === "full"),
    )
    .sort((a, b) => a.startMs - b.startMs);
  for (const e of pictures) {
    // already covered at its end by another picture: nothing to bridge
    if (pictures.some((o) => o !== e && o.startMs <= e.endMs && o.endMs > e.endMs)) continue;
    const next = pictures.find((o) => o.startMs > e.endMs && o.startMs - e.endMs < PICTURE_GAP_MS);
    if (!next) continue;
    const grow = next.startMs - e.endMs;
    e.endMs = next.startMs;
    if (typeof e.props.durationMs === "number") e.props.durationMs += grow;
  }
}

// --- Step 4b: Layout handoff — tile consecutive layout-affecting overlays ---

export function applyLayoutHandoff(
  listEntries: OverlayEntry[],
  gaugeEntries: OverlayEntry[],
  windows: LayoutWindow[],
): { listEntries: OverlayEntry[]; gaugeEntries: OverlayEntry[] } {
  const all: OverlayEntry[] = [...listEntries, ...gaugeEntries];
  if (all.length < 2) return { listEntries, gaugeEntries };

  all.sort((a, b) => a.startMs - b.startMs);

  // Track which original entries need updated endMs
  const updates = new Map<OverlayEntry, { endMs: number; durationMs?: number }>();

  for (let i = 0; i < all.length - 1; i++) {
    const a = all[i];
    const b = all[i + 1];
    const gap = b.startMs - a.endMs;

    if (gap > 0 && gap <= LAYOUT_HANDOFF.marginMs) {
      // Only extend within A's layout window — don't cross camera/active boundaries
      const windowEnd = windowEndAt(windows, a.startMs);
      const extendTo = Math.min(b.startMs, windowEnd);
      if (extendTo <= a.endMs) continue; // window boundary prevents extension
      const newDurationMs = typeof a.props.durationMs === "number" ? extendTo - a.startMs : undefined;
      updates.set(a, { endMs: extendTo, durationMs: newDurationMs });
    }
  }

  if (updates.size === 0) return { listEntries, gaugeEntries };

  const applyUpdate = (entry: OverlayEntry): OverlayEntry => {
    const update = updates.get(entry);
    if (!update) return entry;
    return {
      ...entry,
      endMs: update.endMs,
      props: update.durationMs != null ? { ...entry.props, durationMs: update.durationMs } : entry.props,
    };
  };

  return {
    listEntries: listEntries.map(applyUpdate),
    gaugeEntries: gaugeEntries.map(applyUpdate),
  };
}

// --- Step 6: Paginate captions ---

function emitCaptionEntries(
  ctx: PlanContext,
  textIntervals?: { startMs: number; endMs: number }[],
): (EntryTiming & { component: "caption"; props: CaptionProps })[] {
  const { timeline, dirIndex } = ctx;
  const { tokens, phraseBreakMs } = timeline;
  const entries: (EntryTiming & { component: "caption"; props: CaptionProps })[] = [];

  if (tokens.length === 0) return entries;

  // Build caption-off intervals from verb actions
  const captionActions = dirIndex.byVerb.get("captions") ?? [];

  const offIntervals: { startMs: number; endMs: number }[] = [];
  let captionsOff = false;
  let offStart = 0;

  for (const ca of captionActions) {
    if (ca.state === "off" && !captionsOff) {
      captionsOff = true;
      offStart = ca.startMs;
    } else if (ca.state === "on" && captionsOff) {
      captionsOff = false;
      offIntervals.push({ startMs: offStart, endMs: ca.startMs });
    }
  }
  // If still off at end, close interval at last token endMs
  if (captionsOff && tokens.length > 0) {
    offIntervals.push({ startMs: offStart, endMs: tokens[tokens.length - 1].endMs + 1 });
  }

  // Merge in text-channel overlay intervals (auto-suppress captions during text-heavy overlays)
  if (textIntervals) {
    for (const iv of textIntervals) {
      offIntervals.push({ startMs: iv.startMs, endMs: iv.endMs });
    }
  }
  const merged = mergeIntervals(offIntervals);

  // Split tokens into segments (separated by captions-off gaps)
  const segments: Token[][] = [];
  let currentSegment: Token[] = [];

  for (const token of tokens) {
    const isOff = merged.some((iv) => token.startMs >= iv.startMs && token.startMs < iv.endMs);
    if (isOff) {
      if (currentSegment.length > 0) {
        segments.push(currentSegment);
        currentSegment = [];
      }
    } else {
      currentSegment.push(token);
    }
  }
  if (currentSegment.length > 0) {
    segments.push(currentSegment);
  }

  // Paginate each segment
  for (const segTokens of segments) {
    if (segTokens.length === 0) continue;

    // Determine caption style at this segment's time
    const styleAction = lookupDirective(dirIndex, "captionStyle", segTokens[0].startMs);
    const resolvedStyle: "tiktok" | "clean" | "subtitle" =
      styleAction?.style === "clean" || styleAction?.style === "subtitle" ? styleAction.style : "tiktok";

    const pages = planCaptionPages(segTokens, phraseBreakMs, numberOf(styleAction?.combine));
    if (pages.length === 0) continue;

    // a caption-style in the middle of a segment moves or resizes the captions from its page on: one entry per run
    // of pages under the same directive
    let run: typeof pages = [];
    let runAction = styleAction;
    const flush = () => {
      if (run.length === 0) return;
      const a = runAction;
      const style: "tiktok" | "clean" | "subtitle" =
        a?.style === "clean" || a?.style === "subtitle" ? a.style : "tiktok";
      entries.push({
        startMs: run[0].startMs,
        endMs: run[run.length - 1].endMs,
        component: "caption",
        props: {
          pages: run,
          style: a ? style : resolvedStyle,
          ...(numberOf(a?.y) !== undefined ? { y: numberOf(a?.y) } : {}),
          ...(numberOf(a?.font) !== undefined ? { size: numberOf(a?.font) } : {}),
          ...(numberOf(a?.width) !== undefined ? { width: numberOf(a?.width) } : {}),
          ...(typeof a?.pos === "string" ? { pos: a.pos } : {}),
          ...(a?.plate === "dark" || a?.plate === "light" ? { plate: a.plate } : {}),
          ...(Array.isArray(a?.keywords) && a.keywords.length
            ? { keywords: a.keywords as ("bold" | "numbers")[] }
            : {}),
          ...(a?.pop === false ? { pop: false } : {}),
        },
      });
      run = [];
    };
    for (const page of pages) {
      const a = lookupDirective(dirIndex, "captionStyle", page.startMs) ?? styleAction;
      if (a !== runAction) {
        flush();
        runAction = a;
      }
      run.push(page);
    }
    flush();
  }

  return entries;
}

/** A directive action's field as a number, or nothing. */
function numberOf(v: unknown): number | undefined {
  return typeof v === "number" ? v : undefined;
}

// --- Step 8: the camera's cuts, for the named moves' way out (docs/parallax.md § Exits) ---

/** Components that cover the whole frame while they show: the camera behind them can change unseen. */
const COVERING = new Set(["title-card", "list-section-intro"]);

function cameraCuts(ctx: PlanContext): CameraCuts {
  const cutsMs = [...(ctx.timeline.seamsMs ?? [])];
  // a change of camera: the recording or the layout differs from the entry before
  let prev: { src?: string; layout?: unknown } | undefined;
  for (const e of ctx.videoEntries) {
    const p = e.props as { src?: string; layout?: unknown };
    if (prev && (p.src !== prev.src || JSON.stringify(p.layout) !== JSON.stringify(prev.layout)))
      cutsMs.push(e.startMs);
    prev = p;
  }
  const coveredMs: [number, number][] = ctx.allEntries
    .filter((e) => {
      const pos = (e.props as { pos?: unknown }).pos;
      return (e.component === "shot" && (pos === undefined || pos === "full")) || COVERING.has(e.component);
    })
    .map((e) => [e.startMs, e.endMs]);
  const t = ctx.timeline.tokens;
  const pausesMs: [number, number][] = [];
  for (let i = 0; i + 1 < t.length; i++)
    if (t[i + 1].startMs - t[i].endMs >= EXIT.minPauseMs) pausesMs.push([t[i].endMs, t[i + 1].startMs]);
  return { cutsMs: cutsMs.sort((a, b) => a - b), coveredMs, pausesMs };
}

// --- Step 9: Resolve theme ---

function resolveTheme(ctx: PlanContext): Theme {
  const theme = resolvePreset(ctx);
  return ctx.accent ? { ...theme, accent: ctx.accent } : theme;
}

function resolvePreset(ctx: PlanContext): Theme {
  const { dirIndex, timeline } = ctx;
  // Find the theme name — use latest theme directive
  const themeAction = lookupDirective(dirIndex, "theme", timeline.durationMs);
  const themeName = themeAction?.name;
  if (!themeName) return DEFAULT_THEME;
  const preset = (ctx.presets ?? THEME_PRESETS)[themeName];
  if (!preset)
    console.warn(
      `⚠ theme "${themeName}" is not a preset (the brand theme's presets.json, <project>/presets.json, or Studio's own): using the base preset`,
    );
  return preset ?? DEFAULT_THEME;
}

// --- Step 10: Audio layer ---

function emitAudioEntries(ctx: PlanContext): (EntryTiming & { component: "audio"; props: AudioProps })[] {
  const { timeline, resolvedActions } = ctx;
  const defaultVideo = Object.values(timeline.videos)[0];
  const entries: (EntryTiming & { component: "audio"; props: AudioProps })[] = [];

  // Single main audio entry — post-processing splits at cut boundaries and stamps sourceStartMs
  entries.push({
    startMs: 0,
    endMs: timeline.durationMs,
    component: "audio",
    props: { src: defaultVideo },
  });

  // SFX entries
  for (const action of resolvedActions) {
    if (action.verb === "sfx") {
      entries.push({
        startMs: action.startMs,
        endMs: action.startMs + 1000,
        component: "audio",
        props: {
          src: action.src ?? "",
          volume: action.vol,
        },
      });
    }
  }

  return entries;
}

// --- Step 11: Mask layer ---

function emitMaskEntries(ctx: PlanContext): (EntryTiming & { component: "mask"; props: MaskProps })[] {
  const { timeline, dirIndex, allEntries, videoEntries } = ctx;
  const { mask: legacyMask, masks, videos } = timeline;
  if (!legacyMask && !masks) return [];

  // Build reverse lookup: video src → video name
  const srcToName = new Map<string, string>();
  for (const [name, src] of Object.entries(videos)) {
    srcToName.set(src, name);
  }

  // Collect intervals where any overlay uses bg=blur
  const blurIntervals: { startMs: number; endMs: number }[] = [];
  for (const entry of allEntries) {
    if (entry.props.bg === "blur") {
      blurIntervals.push({ startMs: entry.startMs, endMs: entry.endMs });
    }
  }

  if (blurIntervals.length === 0) return [];

  const merged = mergeIntervals(blurIntervals);

  const logoAction = lookupDirective(dirIndex, "logo", timeline.durationMs);
  const logo = logoAction?.src;

  return merged.map((iv) => {
    // Find the active video at the midpoint of this blur interval
    const mid = (iv.startMs + iv.endMs) / 2;
    const activeVideo = videoEntries.find((v) => v.startMs <= mid && v.endMs > mid);
    const activeSrc = activeVideo?.props.src ?? "";
    const activeVideoName = srcToName.get(activeSrc);

    // Look up the mask for this video: per-video masks first, then legacy fallback
    const videoMask = activeVideoName ? masks?.[activeVideoName] : undefined;

    if (videoMask?.type === "clip") {
      // Static clip rect — re-render the video clipped to the PIP bounds
      return {
        startMs: iv.startMs,
        endMs: iv.endMs,
        component: "mask" as const,
        props: {
          src: activeSrc,
          startMs: iv.startMs,
          ...(logo ? { logo } : {}),
          clipRect: videoMask.bounds,
        },
      };
    }

    // Video mask (.webm VP9+alpha) or legacy single mask
    const src = videoMask?.type === "video" ? videoMask.src : (legacyMask ?? activeSrc);
    return {
      startMs: iv.startMs,
      endMs: iv.endMs,
      component: "mask" as const,
      props: {
        src,
        startMs: iv.startMs,
        ...(logo ? { logo } : {}),
      },
    };
  });
}

// --- Helpers ---

function layerName(zIndex: number): string {
  const verbs = Object.entries(VERB_REGISTRY)
    .filter(([, def]) => def.layer === zIndex)
    .map(([name]) => name);
  if (verbs.length === 1) return verbs[0];
  if (verbs.length > 1) return verbs.join("+");
  return `layer-${zIndex}`;
}

/** Known layer assignments for grouped overlay components. */
const COMPONENT_LAYER: Record<string, { name: string; zIndex: number }> = {
  "list-panel": { name: "list-panel", zIndex: 5 },
  "gauge-run": { name: "gauge-run", zIndex: 5 },
  "list-section-intro": { name: "list-section-intro", zIndex: 8 },
  "definition-run": { name: "definition-run", zIndex: 8 },
  sequence: { name: "sequence", zIndex: 8 },
};

/** Group flat overlay entries into renderer layers. */
function groupIntoLayers(allEntries: OverlayEntry[]): Layer[] {
  const layerMap = new Map<string, Layer>();

  for (const entry of allEntries) {
    const known = COMPONENT_LAYER[entry.component];
    const zIndex = known?.zIndex ?? VERB_REGISTRY[entry.component]?.layer ?? 0;
    const name = known?.name ?? layerName(zIndex);
    const key = `${name}:${zIndex}`;

    let layer = layerMap.get(key);
    if (!layer) {
      layer = { name, zIndex, entries: [] };
      layerMap.set(key, layer);
    }
    layer.entries.push(entry);
  }

  return [...layerMap.values()];
}

// --- Main entry point ---

/**
 * One pip entry per video interval that carries a PiP (its crop follows that interval's face), with
 * the entrance stamped only where a run of continuous PiP starts and the exit only where one ends. An
 * interval boundary the PiP carries across (a layout or camera change under it) gets neither, so the
 * PiP doesn't re-pop there; a gap (no PiP, or a list or panel suppressing it) ends one run and starts
 * the next.
 *
 * Where a run starts or ends at a non-cut camera switch, the PiP stays out of the switch: it
 * leaves before the switch starts and arrives after it ends (plus `pip-gap=`), so the person is
 * never on screen twice, and a Descript seam on the cut never shows in the PiP.
 */
export function emitPipEntries(intervals: VideoInterval[]): OverlayEntry[] {
  const withPip = intervals.filter((e) => e.pipSrc);
  const pipEntries: OverlayEntry[] = withPip.map((e) => ({
    startMs: e.startMs,
    endMs: e.endMs,
    component: "pip",
    props: { src: e.pipSrc!, faceBounds: e.pipFaceBounds, startMs: e.startMs, pos: e.pipPos },
  }));
  // Extend first PIP entry to time 0 if it starts within the first 500ms
  // (directive fires at first phrase boundary, but PIP should cover from the start)
  // (and from the source's start too: its picture stays on the audio's clock, not ahead of it)
  if (pipEntries.length > 0 && pipEntries[0].startMs > 0 && pipEntries[0].startMs <= 500) {
    pipEntries[0].props.startMs = (pipEntries[0].props.startMs as number) - pipEntries[0].startMs;
    pipEntries[0].startMs = 0;
  }
  // Decide runs on the entries as the video layer has them, before any is moved off a switch
  const continues = pipEntries.map((e, i) => {
    const prev = pipEntries[i - 1];
    const next = pipEntries[i + 1];
    return {
      prev: prev?.endMs === e.startMs && prev.props.src === e.props.src,
      next: e.endMs === next?.startMs && next.props.src === e.props.src,
    };
  });
  const switchAt = (ms: number) => intervals.find((v) => v.startMs === ms && v.enter)?.enter;
  for (let i = 0; i < pipEntries.length; i++) {
    const e = pipEntries[i];
    const props = withPip[i];
    const gap = props.pipGap ?? 0;
    if (!continues[i].prev) {
      const sw = switchAt(withPip[i].startMs);
      const shift = sw ? Math.max(0, sw.durationMs / 2 + gap) : 0;
      if (shift > 0 && e.endMs - e.startMs > shift) {
        e.startMs += shift;
        e.props.startMs = (e.props.startMs as number) + shift;
      }
    }
    if (!continues[i].next) {
      const sw = switchAt(withPip[i].endMs);
      const shift = sw ? Math.max(0, sw.durationMs / 2 + gap) : 0;
      if (shift > 0 && e.endMs - e.startMs > shift) e.endMs -= shift;
    }
    // the same PiP carried into a new corner glides there instead of jumping
    const prevPos = pipEntries[i - 1]?.props.pos;
    if (continues[i].prev && prevPos !== e.props.pos) e.props.moveFrom = prevPos ?? "tr";
    const anim = props.pipAnim ?? "scale";
    if (anim === "none") continue;
    const blur = props.pipBlur === false ? { blur: false } : {};
    const enterMs = props.pipMs ?? PIP_ENTER_MS;
    const exitMs = props.pipMs ?? PIP_EXIT_MS;
    if (!continues[i].prev) e.props.enter = { type: anim, durationMs: enterMs, ...blur } satisfies PipTransition;
    if (!continues[i].next) e.props.exit = { type: anim, durationMs: exitMs, ...blur } satisfies PipTransition;
  }
  return pipEntries;
}

export function planComposition(input: PlanInput): Composition {
  const { timeline, width, height } = input;
  // Build per-source-path face samples map from video name → samples
  const faceSamplesByPath: Record<string, FaceBoundsSample[]> = {};
  if (input.faceSamplesMap) {
    for (const [name, samples] of Object.entries(input.faceSamplesMap)) {
      const src = timeline.videos[name];
      if (src) faceSamplesByPath[src] = samples;
    }
  }
  const sourceTimeAt: SourceTimeLookup = input.sourceTimeAt ?? ((_src, ms) => ms);

  // Step 1: Resolve action end times
  const resolvedActions = resolveActionEndTimes(timeline.actions, timeline.durationMs);

  // Build directive index — provides layout windows and per-verb sorted lookups
  const dirIndex = buildDirectiveIndex(resolvedActions, timeline.durationMs);

  // Build planning context — accumulated state threaded through steps
  const ctx: PlanContext = {
    timeline,
    faceSamplesByPath,
    sourceTimeAt,
    resolvedActions,
    dirIndex,
    presets: input.presets,
    accent: input.accent,
    allEntries: [],
    videoEntries: [],
  };

  // Step 2: Emit generic overlay entries
  ctx.allEntries = emitOverlayEntries(ctx);
  bridgePictureGaps(ctx.allEntries);
  crossfadeShots(ctx.allEntries);
  buttOverlays(ctx.allEntries);

  // Step 3: Group list segments
  const listEntries = groupListSegments(resolvedActions, dirIndex, timeline.tokens);

  // Step 3b: Group list-section-intro segments
  const sectionIntroEntries = groupListSectionIntros(resolvedActions, dirIndex);

  // Step 4: Group verb runs (definition, gauge)
  const { definition: defEntries, gauge: gaugeEntries } = groupVerbRuns(resolvedActions, dirIndex, timeline.tokens);

  // Step 4b: Layout handoff — tile consecutive layout-affecting overlays
  const handoff = applyLayoutHandoff(listEntries, gaugeEntries, dirIndex.windows);

  // Collect all overlay entries into the flat list for cross-entry queries
  ctx.allEntries.push(
    ...handoff.listEntries,
    ...handoff.gaugeEntries,
    ...sectionIntroEntries,
    ...defEntries,
    ...groupSequences(resolvedActions, dirIndex),
  );

  // Step 6: Paginate captions
  const textIntervals = collectChannelIntervals("text", ctx.allEntries);
  const captionEntries = emitCaptionEntries(ctx, textIntervals);

  // Derive PIP suppression from allEntries
  const pipSuppressEntries = ctx.allEntries.filter((entry) => {
    const verb = COMPONENT_TO_VERB[entry.component] ?? entry.component;
    return VERB_REGISTRY[verb]?.suppressesPip === true;
  });

  // Step 7: Compute video state track. The intervals keep the PiP transition fields the pip layer
  // needs (Step 8b); the video entries the renderer gets carry none of them.
  const videoIntervals = planVideoIntervals({
    durationMs: timeline.durationMs,
    videos: timeline.videos,
    listEntries: handoff.listEntries,
    gaugeEntries: handoff.gaugeEntries,
    claimEntries: ctx.allEntries.filter((e) => e.component === "overlay" && e.layoutClaim),
    shotStartsMs: ctx.allEntries.filter((e) => e.component === "shot").map((e) => e.startMs),
    pipSuppressEntries,
    dirIndex,
    faceSamplesByPath,
    sourceTimeAt,
  });
  ctx.videoEntries = toVideoEntries(videoIntervals);

  // Step 8: Compute zoom
  const warnCamera = (msg: string): void => {
    console.warn(`⚠ ${msg}`);
  };
  const zoomTrack = planZoomTrack(resolvedActions, timeline.durationMs, dirIndex.windows, cameraCuts(ctx), warnCamera);
  stampZoom(ctx.videoEntries, zoomTrack);
  // the seam punch (theme.seamPunch) needs the seams on the host's entries, full frame and PiP
  // A seam a switch already lands on (within 120 ms) is covered: no punch there, so the framing
  // changes no more often than it has to.
  if (timeline.seamsMs?.length) {
    const switches = ctx.videoEntries.map((e) => e.startMs).filter((s) => s > 0);
    const seams = timeline.seamsMs.filter((s) => !switches.some((w) => Math.abs(w - s) <= 120));
    // A deck track isn't cut footage: a seam in the host's edit is no jump in the slides, and the
    // punch-in would crop the slide's edges. (materialize writes decks to .studio/deck-<name>/<name>.mp4.)
    for (const e of ctx.videoEntries) if (!/(^|\/)deck-[^/]+\/[^/]+\.mp4$/.test(e.props.src)) e.props.seamsMs = seams;
    ctx.seamsMs = seams;
  }

  endTypeOnCuts(ctx.allEntries, ctx.videoEntries);

  // --- Assemble output layers ---
  const layers: Layer[] = groupIntoLayers(ctx.allEntries);

  if (captionEntries.length > 0) {
    layers.push({ name: "captions", zIndex: 7, entries: captionEntries });
  }

  if (ctx.videoEntries.length > 0) {
    layers.push({ name: "video", zIndex: 0, entries: ctx.videoEntries, continuous: true });
  }

  // PIP layer (above overlays, below mask)
  const pipEntries = emitPipEntries(videoIntervals);
  stampRegionZoom(pipEntries, zoomTrack);
  if (ctx.seamsMs) for (const e of pipEntries) e.props.seamsMs = ctx.seamsMs;
  if (pipEntries.length > 0) {
    layers.push({ name: "pip", zIndex: 9, entries: pipEntries });
  }

  // Step 9: Resolve theme
  const theme = resolveTheme(ctx);

  // Step 10: Emit audio
  const audioEntries = emitAudioEntries(ctx);
  if (audioEntries.length > 0) {
    layers.push({ name: "audio", zIndex: -1, entries: audioEntries });
  }

  // Step 11: Emit mask (scoped to bg=blur intervals)
  const maskEntries = emitMaskEntries(ctx);
  if (maskEntries.length > 0) {
    layers.push({ name: "mask", zIndex: 10, entries: maskEntries });
  }

  // Sort layers by zIndex
  layers.sort((a, b) => a.zIndex - b.zIndex);

  return {
    durationMs: timeline.durationMs,
    width,
    height,
    theme,
    layers,
  };
}

/** A video entry starting this close to a type block's end ends it (a frame at 30 fps). */
const CUT_END_MS = 34;

/**
 * Type that ends where the picture cuts (a video entry starts there with no transition) ends on the cut: stamped
 * `endCut`, it skips its 0.15 s fade out (compositor/type.ts typeExit), which left it ghosted over the first frame
 * of the next shot. Mutates.
 */
export function endTypeOnCuts(entries: OverlayEntry[], videoEntries: { startMs: number; props: VideoProps }[]): void {
  for (const e of entries) {
    if (e.component !== "type") continue;
    const cut = videoEntries.some(
      (v) => v.startMs > e.startMs && Math.abs(v.startMs - e.endMs) <= CUT_END_MS && !v.props.enter,
    );
    if (cut) e.props.endCut = true;
  }
}

/** Overlays this close are back to back: a `dur=` rounded to a tenth, or a start snapped onto a seam. */
const BUTT_MS = 50;

/**
 * Back-to-back overlays (labels laid end to end) that overlap by a frame or so are made to touch: the earlier one
 * ends where the next starts. The overlap was a `dur=` that runs a frame past a start snapped onto a seam (4.2 s from
 * 26.0 s, the next label at the seam at 30.163 s): it drew both labels for a frame and warned of an overlap and a
 * label spanning the switch. Mutates.
 */
export function buttOverlays(entries: OverlayEntry[]): void {
  const overlays = entries.filter((e) => e.component === "overlay").sort((a, b) => a.startMs - b.startMs);
  for (let i = 1; i < overlays.length; i++) {
    const prev = overlays[i - 1];
    const next = overlays[i];
    const over = prev.endMs - next.startMs;
    if (over <= 0 || over > BUTT_MS || next.startMs <= prev.startMs) continue;
    prev.endMs = next.startMs;
    if (typeof prev.props.durationMs === "number") prev.props.durationMs = prev.endMs - prev.startMs;
  }
}

/** How long a shot that follows another directly crossfades in over it. */
export const SHOT_XFADE_MS = 350;
/** How long an `in=slide` shot takes to push the one before it off. */
export const SHOT_SLIDE_MS = 550;

/**
 * Back-to-back shots (one starts where the last ends) crossfade instead of cutting: the earlier one
 * runs on under the first SHOT_XFADE_MS of the next, which fades in over it. Two captures of the same
 * page at different zooms then read as a move, not a jump. Mutates.
 */
export function crossfadeShots(entries: OverlayEntry[]): void {
  const shots = entries.filter((e) => e.component === "shot").sort((a, b) => a.startMs - b.startMs);
  for (let i = 1; i < shots.length; i++) {
    const prev = shots[i - 1];
    const next = shots[i];
    if (Math.abs(next.startMs - prev.endMs) > 50) continue;
    if ((prev.props.pos ?? "full") !== "full" || (next.props.pos ?? "full") !== "full") continue;
    if (next.props.enter === "slide") {
      const slide = Math.min(SHOT_SLIDE_MS, next.endMs - next.startMs);
      prev.props.slideOutAtMs = next.startMs - prev.startMs;
      prev.props.slideOutMs = slide;
      prev.endMs = next.startMs + slide;
      if (typeof prev.props.durationMs === "number") prev.props.durationMs = prev.endMs - prev.startMs;
      next.props.slideInMs = slide;
      continue;
    }
    const fade = Math.min(SHOT_XFADE_MS, next.endMs - next.startMs);
    prev.endMs = next.startMs + fade;
    if (typeof prev.props.durationMs === "number") prev.props.durationMs = prev.endMs - prev.startMs;
    next.props.fadeInMs = fade;
  }
}
