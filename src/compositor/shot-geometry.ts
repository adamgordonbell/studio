// A shot's numbers at a frame: its clip's clock, the part of the clip it keeps, its push-in, crossfade and slide.
// Lifted out of the `shot` component (src/renderer/ComponentRegistry.tsx), which lays them out as CSS and video
// tags; the draw-list evaluator turns them into a rect and a source time.

import { syncedSourceMs, type SyncPoint } from "../renderer/shot-time";
import { exactSrcFrame } from "./frames";

type Props = Record<string, unknown>;

/** The ease the shot's moves share: cubic in-out. */
export const ease3 = (x: number): number => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);

/** A "x% y%" point as numbers. */
function point(p: string): [number, number] {
  const [x, y] = p.replace(/%/g, "").trim().split(/\s+/).map(Number);
  return [x, y];
}

/** How long a `focus` cue takes to slide to its point. */
const FOCUS_MS = 700;
/** How long a push-in (`zoom=`) takes. */
const ZOOM_MS = 900;

/**
 * The part of its clip a shot keeps at msIn, as an object-position: `focus=` on the shot, then each `focus` cue
 * from its word on, sliding there over FOCUS_MS. Undefined when the shot has neither (the clip's middle).
 */
export function shotFocus(props: Props, msIn: number): string | undefined {
  const keys = props.focusKeys as { atMs: number; focus: string }[] | undefined;
  const first = props.focus as string | undefined;
  if (!keys?.length) return first;
  let [x, y] = point(first ?? "50% 50%");
  for (const k of keys) {
    if (msIn <= k.atMs) break;
    const e = ease3(Math.min(1, (msIn - k.atMs) / FOCUS_MS));
    const [tx, ty] = point(k.focus);
    x += (tx - x) * e;
    y += (ty - y) * e;
  }
  return `${x.toFixed(2)}% ${y.toFixed(2)}%`;
}

export interface ShotClock {
  /** ms into the shot */
  msIn: number;
  /** where in the clip that is: on its `sync` points' clock, looped or held on the last whole frame past its end */
  srcMs: number;
  /**
   * How the clip is played to show it:
   *  - "trim": from `trimBefore` (frames, fractional) at 1x. A shot on one sync point at its start (clock=live,
   *    `shot <deck>`) is the clip from srcMs on, moved on by its recording's lip-sync shift as a part of a frame.
   *  - "freeze": held on the clip's frame `freezeFrame` (the clock runs off 1x: a held or sped-up stretch)
   *  - "play": from its start at 1x
   */
  mode: "trim" | "freeze" | "play";
  trimBefore?: number;
  freezeFrame?: number;
}

/** The shot's clock at `frame` of its entry. */
export function shotClock(props: Props, frame: number, fps: number): ShotClock {
  const sync = props.sync as SyncPoint[] | undefined;
  const lenMs = props.srcDurationMs as number | undefined;
  const msIn = (frame / fps) * 1000;
  let srcMs = sync && sync.length > 0 ? syncedSourceMs(sync, msIn) : msIn;
  // loop: start over at the clip's end (a slide's <Clip loop>); otherwise hold the last whole frame of the clip,
  // when its length is known and passed
  const lastMs = lenMs !== undefined ? Math.max(0, lenMs - 1000 / fps) : undefined;
  if (lastMs !== undefined) srcMs = props.loop && lastMs > 0 ? srcMs % lastMs : Math.min(srcMs, lastMs);
  // <Freeze> past the composition's last frame is clamped to it, so a live shot that starts in the second half of
  // the video held on one wrong frame: it is trimmed instead
  const offsetOnly = !!sync && sync.length === 1 && sync[0].atMs <= 0 && lenMs === undefined;
  if (offsetOnly) {
    const shift = (props.pictureShiftMs as number | undefined) ?? 0;
    return { msIn, srcMs, mode: "trim", trimBefore: exactSrcFrame(sync[0].srcMs, sync[0].srcMs - shift, fps) };
  }
  if (Math.abs(srcMs - msIn) > 0.5)
    return { msIn, srcMs, mode: "freeze", freezeFrame: Math.round((srcMs / 1000) * fps) };
  return { msIn, srcMs, mode: "play" };
}

/** The push-in (`zoom=`) on the clip's clock (so a sync'd click still lands zoomed), eased over ZOOM_MS: a scale
 *  about the shot's `origin`. Undefined without one. */
export function shotZoomScale(props: Props, srcMs: number): number | undefined {
  const zoom = props.zoom as number | undefined;
  if (!zoom || zoom === 1) return undefined;
  const x = Math.min(1, Math.max(0, (srcMs - ((props.zoomAtMs as number) ?? 0)) / ZOOM_MS));
  return 1 + (zoom - 1) * ease3(x);
}

/** A shot that follows another crossfades in over it with a slight settle: its opacity, and the scale that goes
 *  with it (undefined without a fade). */
export function shotFade(props: Props, msIn: number): { opacity: number; settle: number | undefined } {
  const fadeMs = props.fadeInMs as number | undefined;
  const f = fadeMs ? Math.min(1, msIn / fadeMs) : 1;
  const fe = 1 - Math.pow(1 - f, 3);
  return { opacity: fe, settle: fadeMs ? 1.03 - 0.03 * fe : undefined };
}

/** in=slide: this shot pushes in from the right; the one before it is pushed off to the left. Percent of the
 *  shot's own width. */
export function shotSlideX(props: Props, msIn: number): number {
  const slideIn = props.slideInMs as number | undefined;
  const outAt = props.slideOutAtMs as number | undefined;
  const outMs = props.slideOutMs as number | undefined;
  let slideX = 0;
  if (slideIn) slideX = 100 * (1 - ease3(Math.min(1, msIn / slideIn)));
  if (outAt !== undefined && outMs) slideX = -100 * ease3(Math.min(1, Math.max(0, (msIn - outAt) / outMs)));
  return slideX;
}
