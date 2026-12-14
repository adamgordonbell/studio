/**
 * Zoom track computation: breathing (slow zoom) and punch zoom.
 *
 * Step 8 of the planning pipeline.
 */

import type { ZoomSegment, BreatheSegment, CameraEase, CameraMoveName, DepthMove } from "../types/timeline";
import type { EntryTiming, VideoProps } from "../types/composition";
import { CAMERA } from "./policy";
import { isDeckVideo } from "../deck/materialize";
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
  /** the named move (`camera push|punch|…`), or `out`: a way out the planner added (docs/parallax.md § Exits) */
  move?: CameraMoveName | "out";
  ease?: CameraEase;
  /** `over=`: the push takes this long from the extent's start, then holds */
  overMs?: number;
  /** where the push's progress ends, when a move is held past its window to a cut */
  pushEndMs?: number;
  /** the scale the push starts from, when not 1 */
  from?: number;
  /** it carries on from the move before it (a pullout, a way out), so it starts where that one ended */
  continues?: boolean;
  /** `hold=`: how long it waits past its window for a cut, in place of EXIT.lookMs */
  lookMs?: number;
  /** a named move's framing, which it keeps while held past its window */
  origin?: string;
  aim?: true;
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
    const next: Omit<RawZoomExtent, "startMs" | "endMs"> = {
      baseAmount: slow ? (slow.amount ?? CAMERA.breathAmount) : 0,
      ...(slow?.breathe === false ? { push: true } : {}),
      ...(slow?.period != null ? { periodMs: slow.period * 1000 } : {}),
      ...(slow?.depth ? { depth: slow.depth } : {}),
      ...(slow?.move ? { move: slow.move } : {}),
      ...(slow?.ease ? { ease: slow.ease } : {}),
      ...(slow?.over != null ? { overMs: slow.over * 1000 } : {}),
      ...(slow?.hold != null ? { lookMs: slow.hold * 1000 } : {}),
      ...(slow?.move && slow.origin ? { origin: slow.origin } : {}),
      ...(slow?.move && slow.aim ? { aim: slow.aim } : {}),
    };
    const changed = JSON.stringify(next) !== JSON.stringify(cur);
    if (segStart !== null && changed) {
      extents.push(extent(segStart, w.startMs, cur));
      segStart = null;
    }
    if (segStart === null) {
      segStart = w.startMs;
      cur = next;
    }
  }

  if (segStart !== null) {
    extents.push(extent(segStart, durationMs, cur));
  }

  return extents;
}

function extent(startMs: number, endMs: number, cur: Omit<RawZoomExtent, "startMs" | "endMs">): RawZoomExtent {
  const e: RawZoomExtent = { startMs, endMs, ...cur };
  // a pullout's amount is how far in it starts: it runs from there to rest
  if (e.move === "pullout") {
    e.from = 1 - e.baseAmount;
    e.baseAmount = 0;
  }
  return e;
}

/** Where the push's progress ends: held to a cut, else `over=` after its start, else the extent's end. */
const pushEnd = (e: RawZoomExtent): number =>
  e.pushEndMs ?? (e.overMs != null ? Math.min(e.endMs, e.startMs + e.overMs) : e.endMs);

// --- Exits (docs/parallax.md § Exits) ---

/** Where the picture already changes, so a camera can change with it unseen. */
export interface CameraCuts {
  /** seams in the edit and changes of camera (a switch, a layout change) */
  cutsMs: number[];
  /** stretches the camera is covered by a cutaway or a full-frame card */
  coveredMs: [number, number][];
  /** pauses between words, [start, end] */
  pausesMs: [number, number][];
}

export const EXIT = {
  /** a cut this close to a boundary is on it */
  tolMs: 120,
  /** a cut this far before a boundary, in the pause before the next paragraph's first word, takes the boundary */
  backMs: 1000,
  /** how far past a move's end a cut may be and the move still be held to it */
  lookMs: 15_000,
  /** the way out, when there is no cut to reset on */
  outMs: 1500,
  /** a gap between words this long is a pause */
  minPauseMs: 250,
};

const hiddenAt = (t: number, c: CameraCuts): boolean =>
  t <= EXIT.tolMs ||
  c.cutsMs.some((x) => Math.abs(x - t) <= EXIT.tolMs) ||
  c.coveredMs.some(([a, b]) => t >= a - EXIT.tolMs && t <= b);

/** The first time after `t` the camera can change unseen: a cut, or the start of a cover. */
function nextHidden(t: number, c: CameraCuts): number | undefined {
  const after = [...c.cutsMs, ...c.coveredMs.map(([a]) => a)].filter((x) => x > t + EXIT.tolMs);
  return after.length ? Math.min(...after) : undefined;
}

/** Where a move ends: the person's scale, the room's when set by hand, and both drifts. */
function endState(e: RawZoomExtent) {
  const d = e.depth;
  const drift: [number, number] = d?.drift ?? [0, 0];
  const k = 1 - (d?.parallax ?? 0);
  const roomDrift: [number, number] = d?.roomDrift ?? [drift[0] * k, drift[1] * k];
  return { breath: 1 + e.baseAmount, room: d?.room?.[1], drift, roomDrift };
}

const near1 = (n: number | undefined) => n === undefined || Math.abs(n - 1) < 0.001;
const endsAtRest = (e: RawZoomExtent): boolean => {
  const s = endState(e);
  return near1(s.breath) && near1(s.room) && !s.drift[0] && !s.drift[1] && !s.roomDrift[0] && !s.roomDrift[1];
};
const startsMagnified = (e: RawZoomExtent): boolean => !near1(e.from) || !near1(e.depth?.room?.[0]) || !!e.depth?.from;

/** The depth of a move that takes the framing `a` ended on back to rest: `a`'s planes, from where they were. */
function wayOutDepth(a: RawZoomExtent): DepthMove | undefined {
  if (!a.depth) return undefined;
  const s = endState(a);
  const { rackS: _r, mblur: _m, drift: _d, roomDrift: _rd, room, from: _f, ...planes } = a.depth;
  const moved = s.drift.some(Boolean) || s.roomDrift.some(Boolean);
  return {
    ...planes,
    ...(room ? { room: [room[1], 1] as [number, number] } : {}),
    ...(moved ? { from: { drift: s.drift, roomDrift: s.roomDrift } } : {}),
  };
}

/** The framing a move's way out keeps: the move's own, so the point it scales about does not jump. */
const framing = (a: RawZoomExtent) => ({
  ...(a.origin ? { origin: a.origin } : {}),
  ...(a.aim ? { aim: a.aim } : {}),
});

/**
 * The named moves' way back out (docs/parallax.md § Exits). A move holds its framing past its window until the
 * picture changes anyway (a seam, a camera change, a cutaway or a full-frame card) and the next camera starts there.
 * With no such change within `EXIT.lookMs`, it eases back to rest over `EXIT.outMs` from the next pause. A pullout
 * after a move starts from where that move ended. A move that starts magnified off a cut gets a warning.
 */
export function planExits(extents: RawZoomExtent[], cuts: CameraCuts, warn: (msg: string) => void): RawZoomExtent[] {
  const ext = extents.map((e) => ({ ...e }));
  const at = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
  for (let i = 0; i < ext.length; i++) {
    const a = ext[i];
    if (a.move && a.move !== "punch" && !a.continues && startsMagnified(a) && !hiddenAt(a.startMs, cuts))
      warn(
        `camera ${a.move} at ${at(a.startMs)} starts magnified but not on a cut: the frame jumps there ` +
          `(start it at a seam, a camera change or a cutaway; docs/parallax.md § Exits)`,
      );
    const b = ext[i + 1];
    if (!b) continue;
    // a cut in the pause just before the boundary (a paragraph's camera starts on its first word, the seam is in
    // the pause before it): the boundary moves back onto the cut
    if ((a.move && !endsAtRest(a)) || (b.move && startsMagnified(b))) {
      const back = [...cuts.cutsMs, ...cuts.coveredMs.map(([s]) => s)]
        .filter((x) => x < a.endMs - EXIT.tolMs && x >= a.endMs - EXIT.backMs && x > a.startMs)
        .sort((x, y) => y - x)[0];
      if (back !== undefined) {
        a.endMs = back;
        if (a.pushEndMs !== undefined) a.pushEndMs = Math.min(a.pushEndMs, back);
        b.startMs = back;
      }
    }
    if (!a.move || endsAtRest(a)) continue;
    if (b.move === "punch") {
      // a punch is its own cover: it goes on in from the framing it finds
      ext[i + 1] = { ...b, from: endState(a).breath, continues: true };
      continue;
    }
    if (b.move === "pullout") {
      // the explicit way out: from where this move ended, in its planes
      const depth = wayOutDepth(a);
      ext[i + 1] = { ...b, ...framing(a), from: endState(a).breath, continues: true, ...(depth ? { depth } : {}) };
      if (!depth) delete ext[i + 1].depth;
      continue;
    }
    if (hiddenAt(a.endMs, cuts)) continue;
    a.pushEndMs = pushEnd(a);
    const cut = nextHidden(a.endMs, cuts);
    let resume: number;
    const look = a.lookMs ?? EXIT.lookMs;
    if (cut !== undefined && cut - a.endMs <= look) {
      a.endMs = cut;
      resume = cut;
    } else {
      // the pause the window ends in (a paragraph's camera starts on its first word, after the pause), else the next
      const pause = cuts.pausesMs.find(([p, q]) => q >= a.endMs - EXIT.tolMs && p - a.endMs <= EXIT.lookMs);
      const start = pause ? Math.max(pause[0], a.startMs + 1) : a.endMs;
      const depth = wayOutDepth(a);
      const out: RawZoomExtent = {
        startMs: start,
        endMs: start + EXIT.outMs,
        baseAmount: 0,
        push: true,
        move: "out",
        ease: "inout",
        from: endState(a).breath,
        continues: true,
        ...framing(a),
        ...(depth ? { depth } : {}),
      };
      // a pause before the window's end: the push finishes by then, so the way out starts from its end framing
      a.pushEndMs = Math.min(a.pushEndMs, start);
      a.endMs = start;
      ext.splice(i + 1, 0, out);
      i++;
      resume = out.endMs;
    }
    // the cameras after it start where it lets go; one that ends before then never shows
    while (ext[i + 1] && ext[i + 1].endMs <= resume) {
      const gone = ext.splice(i + 1, 1)[0];
      warn(
        `the camera at ${at(gone.startMs)} never shows: the ${a.move} before it holds its framing to ${at(resume)}` +
          ` (docs/parallax.md § Exits)`,
      );
    }
    if (ext[i + 1]) ext[i + 1].startMs = resume;
    else ext[i].endMs = Math.min(ext[i].endMs, resume);
  }
  return ext;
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
  const seg = { ...breatheSegment(startMs, endMs, ext, initialPhase), ...framing(ext) };
  return ext.depth ? { ...seg, depth: ext.depth, windowStartMs: ext.startMs } : seg;
}

function breatheSegment(startMs: number, endMs: number, ext: RawZoomExtent, initialPhase: number): BreatheSegment {
  // A push or a fixed period is the author's exact ask: no adaptive stretching or shrinking.
  if (ext.push) {
    const push = {
      startMs: ext.startMs,
      endMs: pushEnd(ext),
      ...(ext.ease ? { ease: ext.ease } : {}),
      ...(ext.from !== undefined && !near1(ext.from) ? { from: ext.from } : {}),
    };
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

const ignore = (_msg: string): void => undefined;

export function planZoomTrack(
  actions: ResolvedAction[],
  durationMs: number,
  windows: LayoutWindow[],
  cuts: CameraCuts = { cutsMs: [], coveredMs: [], pausesMs: [] },
  warn: (msg: string) => void = ignore,
): ZoomSegment[] {
  const extents = planExits(collectBreathingExtents(durationMs, windows), cuts, warn);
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
    const deck = isDeckVideo(entry.props.src);
    const cam = entry.props.camera;
    if (deck && cam?.preset === "slowZoom" && cam.depth) {
      const { depth: _d, ...camera } = cam;
      entry.props.camera = camera;
    }
    const overlapping = zoomTrack.filter((z) => z.startMs < entry.endMs && z.endMs > entry.startMs);
    if (overlapping.length > 0) {
      // a deck is drawn, not filmed: no room to part from a person, so a move with depth held or restated onto its
      // stretch (a punch before `active main`) is a plain zoom there. With the depth on, compile made a clean plate
      // of the slides themselves (docs/parallax.md)
      entry.props.zoomSegments = deck ? overlapping.map(flat) : overlapping;
    }
  }
}

/** A zoom segment without its depth. */
function flat(z: ZoomSegment): ZoomSegment {
  if (z.type !== "breathe" || !z.depth) return z;
  const { depth: _d, ...rest } = z;
  return rest;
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
