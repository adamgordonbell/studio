// Composition lint: detect timing conflicts between actions and directives.
// Runs after planComposition on the finished composition + timeline actions.

import type { Composition, Layer, OverlayEntry } from "../types/composition";
import type { FlatAction, FaceBoundsSample } from "../types/timeline";
import { nextPictureChange } from "./next-change";
import { msToFrame } from "../compositor/frames";
import type { CoverSample } from "../compositor/face-cover";

export interface LintWarning {
  rule: string;
  message: string;
  startMs: number;
  endMs?: number;
}

// Layers that are structural (not visual overlays)
const STRUCTURAL_LAYERS = new Set(["video", "audio", "captions", "mask"]);

/** Run all lint checks and return warnings. */
export function lintComposition(
  composition: Composition,
  actions: FlatAction[],
  faceSamplesMap?: Record<string, FaceBoundsSample[]>,
  /** graphics over a face, frame by frame (src/compositor/face-cover.ts): the face-covered rule */
  cover?: { samples: CoverSample[]; cueLine?: (entry: OverlayEntry) => string | undefined },
): LintWarning[] {
  const warnings: LintWarning[] = [];
  const overlayLayers = composition.layers.filter((l) => !STRUCTURAL_LAYERS.has(l.name));

  warnings.push(...checkOverlaySpansDirective(overlayLayers, actions));
  warnings.push(...checkSameLayerOverlap(overlayLayers));
  warnings.push(...checkUncoordinatedSourceSwitch(composition));
  warnings.push(...checkHostFlash(composition));
  warnings.push(...checkNextRunsToEnd(actions));
  if (faceSamplesMap) {
    warnings.push(...checkFaceJumps(faceSamplesMap, composition));
  }
  if (cover) warnings.push(...checkFaceCovered(cover.samples, composition, cover.cueLine));

  return warnings;
}

// --- Rule 1: Overlay/directive sync — overlay started too early ---
// An overlay entry that straddles a `camera` or `active` verb action
// will be visible during the wrong layout/camera state.
// (See also rule 3: the inverse case where the overlay starts too late.)

const LAYOUT_VERBS = new Set(["active", "camera"]);

// Layers that are part of the frame rather than something laid over it: the camera's own picture-in-picture
// (a camera or active change inside it is the PiP doing its job) and the deck's over pass, which runs the
// whole video. And the sound-effect bus (src/sfx/), one audio entry the length of the video.
const FRAME_LAYERS = new Set(["pip", "pip-region", "deck-over", "deck-behind", "sfx"]);

/** A shot or image in a slide's hole (`pos=region:…`): a camera preset change on the host does not touch it. */
const inSlideHole = (entry: OverlayEntry): boolean => {
  const pos = (entry.props as { pos?: unknown } | undefined)?.pos;
  return typeof pos === "string" && pos.startsWith("region:");
};

function checkOverlaySpansDirective(layers: Layer[], actions: FlatAction[]): LintWarning[] {
  const warnings: LintWarning[] = [];

  // Collect layout-affecting verb actions (apply padStart to get effective fire time)
  const layoutChanges = actions
    .filter((a) => LAYOUT_VERBS.has(a.verb))
    .map((a) => ({ ...a, startMs: a.startMs + (typeof a.padStart === "number" ? a.padStart : 0) }));

  for (const layer of layers) {
    if (FRAME_LAYERS.has(layer.name)) continue;
    for (const entry of layer.entries) {
      const overlay = entry as OverlayEntry;
      for (const lc of layoutChanges) {
        if (lc.verb === "camera" && inSlideHole(overlay)) continue;
        // in output frames: a change on the overlay's first frame (a label snapped to a seam, the restated switch a
        // few ms after it) is at its start, not inside it
        if (msToFrame(lc.startMs, FPS) > msToFrame(overlay.startMs, FPS) && lc.startMs < overlay.endMs) {
          warnings.push({
            rule: "transition-sync-early",
            message:
              `${layer.name} entry (${fmtMs(overlay.startMs)}–${fmtMs(overlay.endMs)}) ` +
              `started before ${lc.verb} change at ${fmtMs(lc.startMs)} — overlay spans the switch`,
            startMs: overlay.startMs,
            endMs: overlay.endMs,
          });
        }
      }
    }
  }

  return warnings;
}

// --- Rule 2: Overlapping entries on the same layer ---
// Two overlay entries on the same layer with overlapping time ranges.

function checkSameLayerOverlap(layers: Layer[]): LintWarning[] {
  const warnings: LintWarning[] = [];

  for (const layer of layers) {
    const entries = (layer.entries as OverlayEntry[]).slice().sort((a, b) => a.startMs - b.startMs);

    for (let i = 0; i < entries.length - 1; i++) {
      const curr = entries[i];
      const next = entries[i + 1];
      if (curr.endMs > next.startMs) {
        warnings.push({
          rule: "same-layer-overlap",
          message:
            `${layer.name}: entries overlap ` +
            `(${fmtMs(curr.startMs)}–${fmtMs(curr.endMs)}) and ` +
            `(${fmtMs(next.startMs)}–${fmtMs(next.endMs)})`,
          startMs: next.startMs,
          endMs: curr.endMs,
        });
      }
    }
  }

  return warnings;
}

// --- Rule 3: Overlay/directive sync — overlay started too late ---
// A video source change that has a masking overlay starting shortly AFTER it
// (within a few seconds), suggesting they should fire simultaneously. The gap
// creates a jarring sequence: old source → bare new source → overlay entrance.
// (See also rule 1: the inverse case where the overlay starts too early.)

const COORDINATION_WINDOW_MS = 3000;

function checkUncoordinatedSourceSwitch(composition: Composition): LintWarning[] {
  const warnings: LintWarning[] = [];
  const videoLayer = composition.layers.find((l) => l.name === "video");
  if (!videoLayer) return warnings;

  // Collect masking overlay start times with their component names
  const maskingStarts: { component: string; startMs: number }[] = [];
  for (const layer of composition.layers) {
    if (STRUCTURAL_LAYERS.has(layer.name)) continue;
    for (const entry of layer.entries) {
      const oe = entry as OverlayEntry;
      if (MASKING_COMPONENTS.has(oe.component)) {
        maskingStarts.push({ component: oe.component, startMs: oe.startMs });
      }
    }
  }

  const entries = videoLayer.entries as OverlayEntry[];
  for (let i = 1; i < entries.length; i++) {
    const prev = entries[i - 1];
    const curr = entries[i];
    const prevSrc = prev.props?.src;
    const currSrc = curr.props?.src;
    if (!prevSrc || !currSrc || prevSrc === currSrc) continue;

    const switchMs = curr.startMs;

    // Find the nearest masking overlay that starts AFTER the switch (within window)
    let nearest: { component: string; startMs: number; gap: number } | null = null;
    for (const m of maskingStarts) {
      const gap = m.startMs - switchMs;
      if (gap > 0 && gap <= COORDINATION_WINDOW_MS) {
        if (!nearest || gap < nearest.gap) {
          nearest = { ...m, gap };
        }
      }
    }

    if (nearest) {
      const gapSec = (nearest.gap / 1000).toFixed(1);
      warnings.push({
        rule: "transition-sync-late",
        message:
          `source switch at ${fmtMs(switchMs)} has ${nearest.component} starting ${gapSec}s later ` +
          `at ${fmtMs(nearest.startMs)} — move overlay earlier to align with switch`,
        startMs: switchMs,
      });
    }
  }

  return warnings;
}

// --- Rule 4: Face position jumps in source video ---
// Flag timestamps where the face center shifts significantly between adjacent
// samples. Uses the composition to determine:
// - Which video is fullscreen (not pip) at each moment
// - Whether an overlay (jump zoom, image, title-card, etc.) masks the cut

const FACE_JUMP_THRESHOLD = 0.08; // 8% of frame width/height

/** Components that visually mask a jump cut when active. */
const MASKING_COMPONENTS = new Set([
  "img",
  "info-card",
  "stack",
  "title-card",
  "compare",
  "list-section-intro",
  "list-panel",
  "shot",
  "transition",
]);

/**
 * Median face-centre movement per sample above which footage counts as handheld. On a walking
 * selfie camera the face drifts every sample (one walk-and-talk recording: median 0.049, p90 0.092 per
 * 166 ms), so a position step cannot be told from a cut — the 36 real cuts in that footage moved the
 * face by a median 0.082, inside the drift. Tripod talking heads sit far below this line. Handheld
 * videos get one face-jump-skipped note instead of a warning per stride.
 */
const HANDHELD_MEDIAN_DELTA = 0.025;

export interface FaceJump {
  videoName: string;
  timeMs: number;
  delta: number;
  prevTimeMs: number;
}

/** How far the face centre moved between two samples, as a fraction of the frame (max of x, y). */
function faceDelta(prev: FaceBoundsSample, curr: FaceBoundsSample): number {
  const p = prev.faces[0];
  const c = curr.faces[0];
  const dx = Math.abs(c.x + c.width / 2 - (p.x + p.width / 2));
  const dy = Math.abs(c.y + c.height / 2 - (p.y + p.height / 2));
  return Math.max(dx, dy);
}

/** Two samples either side of a cut's seam: different takes, so the face moving between them is the cut. */
function acrossSeam(prev: FaceBoundsSample, curr: FaceBoundsSample): boolean {
  return prev.keepMs?.[0] !== curr.keepMs?.[0];
}

/** Median face-centre movement between consecutive samples of one take that both have a face; 0 when there are none. */
export function faceMotionMedian(samples: FaceBoundsSample[]): number {
  const deltas: number[] = [];
  for (let i = 1; i < samples.length; i++) {
    if (samples[i - 1].faces.length === 0 || samples[i].faces.length === 0) continue;
    if (acrossSeam(samples[i - 1], samples[i])) continue;
    deltas.push(faceDelta(samples[i - 1], samples[i]));
  }
  if (deltas.length === 0) return 0;
  deltas.sort((a, b) => a - b);
  return deltas[Math.floor(deltas.length / 2)];
}

/** Does a face show in at least half the samples? Screen recordings and decks don't. */
function hasTalkingHead(samples: FaceBoundsSample[]): boolean {
  if (samples.length === 0) return false;
  const faceCount = samples.filter((s) => s.faces.length > 0).length;
  return faceCount / samples.length >= 0.5;
}

/** Videos whose face drifts too much per sample for the face-jump rule, with their median motion. */
export function handheldVideos(
  faceSamplesMap: Record<string, FaceBoundsSample[]>,
): { videoName: string; median: number }[] {
  const out: { videoName: string; median: number }[] = [];
  for (const [videoName, samples] of Object.entries(faceSamplesMap)) {
    if (!hasTalkingHead(samples)) continue;
    const median = faceMotionMedian(samples);
    if (median >= HANDHELD_MEDIAN_DELTA) out.push({ videoName, median });
  }
  return out;
}

/**
 * Detect face position jumps using composition as the source of truth.
 * Filters to fullscreen-only, excludes active switches and masked moments.
 */
export function detectFaceJumps(
  faceSamplesMap: Record<string, FaceBoundsSample[]>,
  composition: Composition,
): FaceJump[] {
  const jumps: FaceJump[] = [];

  // Build fullscreen intervals per video name from the video layer.
  // Each video entry has props.src (the video file path) and optionally props.pipSrc.
  // We need to map src paths back to video names — use the faceSamplesMap keys
  // to identify which face-bounds file a src belongs to.
  const videoLayer = composition.layers.find((l) => l.name === "video");
  const fullscreenIntervals: { startMs: number; endMs: number }[] = [];
  const switchTimesMs = new Set<number>();

  if (videoLayer) {
    for (const entry of videoLayer.entries) {
      const oe = entry as OverlayEntry;
      const props = oe.props as Record<string, unknown> | undefined;
      const pipSrc = props?.pipSrc as string | undefined;
      const hasFace = props?.faceBounds != null;
      // Fullscreen with a face = talking head, no pip overlay
      if (hasFace && !pipSrc) {
        fullscreenIntervals.push({ startMs: oe.startMs, endMs: oe.endMs });
      }
      switchTimesMs.add(oe.startMs);
    }
  }

  // Build masking intervals from overlay layers (visual overlays that hide cuts)
  const maskingIntervals: { startMs: number; endMs: number }[] = [];
  for (const layer of composition.layers) {
    if (STRUCTURAL_LAYERS.has(layer.name)) continue;
    for (const entry of layer.entries) {
      const oe = entry as OverlayEntry;
      if (MASKING_COMPONENTS.has(oe.component)) {
        maskingIntervals.push({ startMs: oe.startMs, endMs: oe.endMs });
      }
    }
  }

  // Also treat jump zoom segments as masking (zoom punch-ins hide cuts)
  if (videoLayer) {
    for (const entry of videoLayer.entries) {
      const props = (entry as OverlayEntry).props as Record<string, unknown> | undefined;
      const zoomSegs = (props?.zoomSegments ?? []) as { type: string; startMs: number; endMs: number }[];
      for (const zs of zoomSegs) {
        if (zs.type === "jump") {
          maskingIntervals.push({ startMs: zs.startMs, endMs: zs.endMs });
        }
      }
    }
  }

  /** Is timeMs within a fullscreen talking-head interval? */
  function isFullscreenAt(timeMs: number): boolean {
    return fullscreenIntervals.some((iv) => timeMs >= iv.startMs && timeMs < iv.endMs);
  }

  /** Is timeMs near a video segment switch? (±1s tolerance) */
  function isNearSwitch(timeMs: number): boolean {
    for (const t of switchTimesMs) {
      if (Math.abs(timeMs - t) <= 1000) return true;
    }
    return false;
  }

  /** Is timeMs covered by a masking overlay? (±1s tolerance) */
  function isMasked(timeMs: number): boolean {
    return maskingIntervals.some((iv) => timeMs >= iv.startMs - 1000 && timeMs < iv.endMs + 1000);
  }

  for (const [videoName, samples] of Object.entries(faceSamplesMap)) {
    // Skip videos where a face is rarely detected (e.g. screen recordings)
    if (samples.length > 0 && !hasTalkingHead(samples)) continue;
    // Skip handheld footage: every stride moves the face as much as a cut does
    if (faceMotionMedian(samples) >= HANDHELD_MEDIAN_DELTA) continue;

    for (let i = 1; i < samples.length; i++) {
      const prev = samples[i - 1];
      const curr = samples[i];

      if (prev.faces.length === 0 || curr.faces.length === 0) continue;
      if (acrossSeam(prev, curr)) continue;

      const delta = faceDelta(prev, curr);

      if (delta < FACE_JUMP_THRESHOLD) continue;
      if (!isFullscreenAt(curr.timeMs)) continue;
      if (isNearSwitch(curr.timeMs)) continue;
      if (isMasked(curr.timeMs)) continue;

      jumps.push({ videoName, timeMs: curr.timeMs, delta, prevTimeMs: prev.timeMs });
    }
  }

  return jumps.sort((a, b) => b.delta - a.delta);
}

/** A jump cut the face-bounds check can't see: the head stays put, the expression changes in one frame. */
export interface Snap {
  frame: number;
  timeMs: number;
  ratio: number;
}

export type SnapCover =
  | { kind: "on-cut"; changeMs: number } // a camera or layout change lands on the cut frame
  | { kind: "near"; changeMs: number; offsetFrames: number } // a change within 1 s, but off the frame
  | { kind: "masked" } // an overlay or a non-head shot is on screen
  | { kind: "none" };

/**
 * Is each snap hidden? A change hides a cut only when it lands on the cut frame itself: after the frame
 * before it, at or before the cut frame. One that is a few frames off still shows the snap, so it is
 * reported as `near` with the offset to fix with `pad=`.
 */
export function classifySnaps(snaps: Snap[], composition: Composition, fps: number): (Snap & { cover: SnapCover })[] {
  const videoLayer = composition.layers.find((l) => l.name === "video");
  const changes: number[] = [];
  const head: { startMs: number; endMs: number }[] = [];
  for (const entry of videoLayer?.entries ?? []) {
    const oe = entry as OverlayEntry;
    const props = oe.props as Record<string, unknown> | undefined;
    if (oe.startMs > 0) changes.push(oe.startMs);
    if (props?.faceBounds != null && !props?.pipSrc) head.push({ startMs: oe.startMs, endMs: oe.endMs });
  }
  const masks: { startMs: number; endMs: number }[] = [];
  for (const layer of composition.layers) {
    if (STRUCTURAL_LAYERS.has(layer.name)) continue;
    for (const entry of layer.entries) {
      const oe = entry as OverlayEntry;
      if (MASKING_COMPONENTS.has(oe.component)) masks.push({ startMs: oe.startMs, endMs: oe.endMs });
    }
  }
  const frameMs = 1000 / fps;
  return snaps.map((snap) => {
    const cutMs = snap.frame * frameMs;
    const onCut = changes.find((c) => c > cutMs - frameMs && c <= cutMs);
    if (onCut !== undefined) return { ...snap, cover: { kind: "on-cut", changeMs: onCut } };
    const inside = (iv: { startMs: number; endMs: number }) => cutMs >= iv.startMs && cutMs < iv.endMs;
    if (masks.some(inside) || (head.length > 0 && !head.some(inside))) return { ...snap, cover: { kind: "masked" } };
    const near = changes
      .filter((c) => Math.abs(c - cutMs) <= 1000)
      .sort((a, b) => Math.abs(a - cutMs) - Math.abs(b - cutMs))[0];
    if (near !== undefined) {
      return { ...snap, cover: { kind: "near", changeMs: near, offsetFrames: Math.round((near - cutMs) / frameMs) } };
    }
    return { ...snap, cover: { kind: "none" } };
  });
}

function checkFaceJumps(faceSamplesMap: Record<string, FaceBoundsSample[]>, composition: Composition): LintWarning[] {
  const skipped: LintWarning[] = handheldVideos(faceSamplesMap).map(({ videoName, median }) => ({
    rule: "face-jump-skipped",
    message: `${videoName}: handheld footage (face moves ${(median * 100).toFixed(1)}% per sample) — face-jump check skipped`,
    startMs: 0,
  }));
  const jumps: LintWarning[] = detectFaceJumps(faceSamplesMap, composition).map((j) => {
    const pct = (j.delta * 100).toFixed(0);
    return {
      rule: "face-jump",
      message: `${j.videoName}: face jumped ${pct}% at ${fmtMs(j.timeMs)}`,
      startMs: j.timeMs,
    };
  });
  return [...skipped, ...jumps];
}

// --- Formatting ---

const FPS = 30;

function fmtMs(ms: number): string {
  const totalSeconds = ms / 1000;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds - minutes * 60;
  const frame = Math.round((ms / 1000) * FPS);
  const sec = seconds.toFixed(1).padStart(4, "0");
  return minutes > 0 ? `${minutes}:${sec} (f${frame})` : `${sec}s (f${frame})`;
}

// --- Rule: host flash ---
// The host full frame for under HOST_FLASH_MS between two other pictures (a shot, a full-frame
// graphic): a change too short to register, it reads as a glitch. Hold the picture before over it.

const HOST_FLASH_MS = 1500;

function checkHostFlash(composition: Composition): LintWarning[] {
  const entries = composition.layers.flatMap((l) => l.entries as OverlayEntry[]);
  // the host's file: whatever a PiP shows
  const hostSrcs = new Set(entries.filter((e) => e.component === "pip").map((e) => e.props.src as string));
  if (hostSrcs.size === 0) return [];
  const covers = entries
    .filter(
      (e) => e.component === "shot" || e.component === "pip" || (e.component === "overlay" && e.props.pos === "full"),
    )
    .map((e) => [e.startMs, e.endMs] as const);
  const warnings: LintWarning[] = [];
  const total = composition.durationMs ?? Math.max(...entries.map((e) => e.endMs));
  for (const v of entries.filter((e) => e.component === "video" && hostSrcs.has(e.props.src as string))) {
    // the bits of this host interval nothing covers
    let pieces: [number, number][] = [[v.startMs, v.endMs]];
    for (const [s, e] of covers) {
      pieces = pieces.flatMap(([a, b]) =>
        e <= a || s >= b
          ? [[a, b]]
          : (
              [
                [a, Math.min(b, s)],
                [Math.max(a, e), b],
              ] as [number, number][]
            ).filter(([x, y]) => y - x > 40),
      );
    }
    for (const [a, b] of pieces) {
      if (b - a >= HOST_FLASH_MS || a <= 100 || b >= total - 100) continue;
      warnings.push({
        rule: "host-flash",
        message: `host full frame for only ${((b - a) / 1000).toFixed(1)}s at ${fmtMs(a)}–${fmtMs(b)}: hold the picture before over it`,
        startMs: a,
        endMs: b,
      });
    }
  }
  return warnings;
}

// --- A dur=next shot that nothing ends ---
// `dur=next` holds a shot until the next shot or camera switch. With neither after it, the shot runs to the end of
// the video, over whatever comes after (an end card, the camera full frame). That may be meant; say so either way.
function checkNextRunsToEnd(actions: FlatAction[]): LintWarning[] {
  const sorted = [...actions].sort((a, b) => a.startMs - b.startMs);
  const out: LintWarning[] = [];
  sorted.forEach((a, i) => {
    if (a.verb !== "shot" || !(a as { untilNext?: boolean }).untilNext) return;
    const startMs = a.startMs + (typeof a.padStart === "number" ? a.padStart : 0);
    if (nextPictureChange(sorted, i, startMs)) return;
    const src = (a as { src?: unknown }).src;
    out.push({
      rule: "next-runs-to-end",
      message: `shot${typeof src === "string" ? ` ${src}` : ""} dur=next at ${(startMs / 1000).toFixed(1)}s: no later shot or camera switch ends it, so it runs to the end of the video. Give it dur=<s> or a cue that ends it if it should stop`,
      startMs,
    });
  });
  return out;
}

// --- A graphic over the face ---
// A screenshot card, image, chart, title or type block painted over the face for longer than a glance. The face box is
// the detector's (brow to chin); its core is the band from the eyes to the mouth. Covered: FACE_COVER.face of the box,
// or FACE_COVER.core of the core, for FACE_COVER.minMs or more. Not covered: what is drawn behind the person (masked
// type, a layer behind the matte) or under the face's picture, a cutaway that fills the frame (src/compositor/
// face-cover.ts pairs none of these with the face); a card that dims the frame behind it; a card under the chin on a
// 9:16 frame (it touches the chin, below the core, short of FACE_COVER.face).

export const FACE_COVER = {
  /** share of the face box. The detector's box is square and generous: it runs from the hairline to the neck, so
   *  type set on the chest just under the chin reaches 10–20 % of it without touching the face */
  face: 0.3,
  /** share of the eyes-to-mouth band: x 20–80 %, y 20–72 % of the face box (measured on the showcase and KubeCon
   *  takes: the eyes at 0.22–0.25 of the box's height, the mouth at 0.64–0.66, the chin at 0.75). Under 10 %, it is
   *  a word or a lower third resting on the chin (seen in the demo projects at 8–9 %), not one over the face */
  core: 0.1,
  coreBox: { x0: 0.2, x1: 0.8, y0: 0.2, y1: 0.72 },
  /** held this long (ms): a card sliding past is not a cover */
  minMs: 300,
  /** samples further apart than this split a run */
  gapMs: 250,
};

const area = (r: { w: number; h: number }) => Math.max(0, r.w) * Math.max(0, r.h);
interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
function overlapArea(a: Box, b: Box): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

/** How much of the face box, and of its eyes-to-mouth core, a graphic's box covers (0..1 each). */
export function faceCoverShare(face: Box, box: Box): { face: number; core: number } {
  const c = FACE_COVER.coreBox;
  const core = {
    x: face.x + c.x0 * face.w,
    y: face.y + c.y0 * face.h,
    w: (c.x1 - c.x0) * face.w,
    h: (c.y1 - c.y0) * face.h,
  };
  return {
    face: area(face) ? overlapArea(face, box) / area(face) : 0,
    core: area(core) ? overlapArea(core, box) / area(core) : 0,
  };
}

/** A graphic entry in a few words: its kind and what it shows. */
function describeEntry(e: OverlayEntry): string {
  const p = e.props ?? {};
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  const lines = Array.isArray(p.lines)
    ? (p.lines as unknown[]).map((l) => (typeof l === "string" ? l : str((l as { text?: unknown }).text))).join(" / ")
    : undefined;
  const what = str(p.src)?.replace(/^media\//, "") ?? str(p.title) ?? str(p.text) ?? lines;
  const id = str(p.id);
  return `${e.component}${what ? ` ${what.length > 40 ? `${what.slice(0, 40)}…` : JSON.stringify(what)}` : ""}${id ? ` (id=${id})` : ""}`;
}

/** What to change, from the entry's own props. */
function coverFix(e: OverlayEntry, face: Box, W: number, H: number): string {
  const p = e.props ?? {};
  const other = face.x + face.w / 2 < W / 2 ? "right" : "left";
  if (e.component === "screenshot") {
    const fixes: string[] = [];
    if (typeof p.cardWidth === "number" && !p.autoSized)
      fixes.push(`drop size=${p.cardWidth} (the card then keeps to the room beside the face)`);
    if (p.place === "left" || p.place === "right")
      fixes.push(p.place === other ? "place=auto" : `place=auto (or place=${other})`);
    else if (p.place === "center") fixes.push(`place=auto`);
    fixes.push("crop= to a smaller part of the image");
    return fixes.join(", or ");
  }
  if (e.component === "type")
    return p.style === "front"
      ? "shorter lines, or pad= to move the cue"
      : `place=${other}, or fewer lines up by the head`;
  // a portrait frame has no room beside the face: under the chin
  return H > W ? "move it under the chin or make it smaller" : `move it to the ${other} or make it smaller`;
}

/** Runs of samples at most FACE_COVER.gapMs apart. */
function runsOf(times: number[]): [number, number][] {
  const runs: [number, number][] = [];
  for (const t of times) {
    const last = runs[runs.length - 1];
    if (last && t - last[1] <= FACE_COVER.gapMs) last[1] = t;
    else runs.push([t, t]);
  }
  return runs;
}

export function checkFaceCovered(
  samples: CoverSample[],
  composition: Composition,
  cueLine?: (entry: OverlayEntry) => string | undefined,
): LintWarning[] {
  // per graphic entry: the frames it covers the face, and the worst of them
  const byEntry = new Map<
    string,
    { layer: string; entry: number; times: Set<number>; worst: CoverSample & { share: { face: number; core: number } } }
  >();
  for (const s of samples) {
    const share = faceCoverShare(s.face, s.box);
    if (share.face < FACE_COVER.face && share.core < FACE_COVER.core) continue;
    const key = `${s.layer}#${s.entry}`;
    const at = byEntry.get(key) ?? { layer: s.layer, entry: s.entry, times: new Set<number>(), worst: { ...s, share } };
    at.times.add(s.tMs);
    if (share.face > at.worst.share.face) at.worst = { ...s, share };
    byEntry.set(key, at);
  }
  const warnings: LintWarning[] = [];
  for (const { layer, entry, times, worst } of byEntry.values()) {
    const runs = runsOf([...times].sort((a, b) => a - b)).filter(([a, b]) => b - a >= FACE_COVER.minMs);
    if (!runs.length) continue;
    const e = composition.layers.find((l) => l.name === layer)?.entries[entry] as OverlayEntry | undefined;
    if (!e) continue;
    // a card that dims the frame behind it (dim=) takes the frame over, as a cutaway does: the person is meant to step back
    if (typeof e.props?.dim === "number" && e.props.dim > 0) continue;
    const startMs = runs[0][0];
    const endMs = runs[runs.length - 1][1];
    const line = cueLine?.(e);
    const pct = (v: number) => `${Math.round(v * 100)}%`;
    warnings.push({
      rule: "face-covered",
      message:
        `${describeEntry(e)}${line ? ` [${line}]` : ""} covers the face ${fmtMs(startMs)}–${fmtMs(endMs)}: ` +
        `${pct(worst.share.face)} of the face box, ${pct(worst.share.core)} of the eyes-to-mouth band at worst. ` +
        `Fix: ${coverFix(e, worst.face, composition.width, composition.height)}`,
      startMs,
      endMs,
    });
  }
  return warnings.sort((a, b) => a.startMs - b.startMs);
}
