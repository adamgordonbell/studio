// `> camera …`, as a block directive and as a cue: the one parser for both (docs/msm-spec.md § Camera), and the named
// moves (docs/parallax.md § Moves). Each move is a slow zoom push (`breathe=off`) with a depth preset; any argument
// written on the line overrides the preset's.
//
//   push      the person comes in 15%, the room holds (parallax 1): a dolly in, aimed at the eyes
//   punch     35% in 8 frames, eased out, motion blurred, the room receding (parallax 1.5): a punch on a word
//   vertigo   the person holds, the room comes from 1.6 to 1 (a dolly zoom); starts on a cut
//   arc       the person drifts 12% of the frame and comes in 10%, the room drifts the other way; starts on a cut
//   pullout   the way back: from where the move before it ended (or 20% in) to rest, eased in and out

import type { Args } from "./verb-registry";
import {
  parseDepthMove,
  type CameraDirective,
  type CameraEase,
  type CameraMoveName,
  type DepthMove,
} from "./types/timeline";

interface MovePreset {
  /** the person's push; a pullout's is how far in it starts (negative) */
  amount: number;
  ease: CameraEase;
  over?: number;
  depth: DepthMove;
}

export const CAMERA_MOVES: Record<CameraMoveName, MovePreset> = {
  push: { amount: 0.15, ease: "in", depth: { parallax: 1 } },
  punch: { amount: 0.35, ease: "out", over: 0.27, depth: { parallax: 1.5, mblur: 1 } },
  vertigo: { amount: 0, ease: "inout", depth: { parallax: 1, room: [1.6, 1] } },
  arc: {
    amount: 0.1,
    ease: "inout",
    depth: { parallax: 1, room: [1.15, 1.15], drift: [0.12, 0], roomDrift: [-0.06, 0], free: true },
  },
  pullout: { amount: -0.2, ease: "inout", depth: { parallax: 1 } },
};

/** How much further than the person a near layer may travel before it reads as flying past (docs/parallax.md
 *  § Near): past this, a move with no `near=` leaves the mic arm in the room. */
const NEAR_MAX_LEAD = 0.08;

const EASES: readonly CameraEase[] = ["in", "out", "inout", "linear"];

/**
 * `origin=` as written (`55% 30%`, `55%,30%`, `55 30`, `center 40%`, `center`) → the form the camera draws from
 * (`55% 30%`). Throws on anything else: a value that parsed to NaN used to reach the renderer and crash it.
 */
export function parseOrigin(raw: string): string {
  const parts = raw
    .trim()
    .split(/[\s,]+/)
    .filter(Boolean);
  if (parts.length < 1 || parts.length > 2) throw new Error(`camera origin= wants "x% y%", got "${raw}"`);
  const axis = (p: string): string => {
    if (p === "center") return "center";
    const m = /^(-?\d*\.?\d+)%?$/.exec(p);
    const n = m ? Number(m[1]) : NaN;
    if (!(n >= 0 && n <= 100)) throw new Error(`camera origin= wants percentages 0–100 or center, got "${raw}"`);
    return `${n}%`;
  };
  return parts.map(axis).join(" ");
}

/** The near layer's default for a move with no `near=`: off where it would fly past the person, or the room is
 *  set by hand. */
function nearDefault(amount: number, d: DepthMove, args: Args): DepthMove {
  if (args.near !== undefined) return d;
  const flies = Math.abs(amount) * d.parallax > NEAR_MAX_LEAD || d.parallax > 1 || !!d.room;
  return flies ? { ...d, near: false } : d;
}

/** A parallax past 1 shrinks the room as the person comes in: start it big enough that it ends covering the frame. */
function roomCovering(amount: number, d: DepthMove): DepthMove {
  if (d.room || d.parallax <= 1 || amount <= 0) return d;
  const end = 1 + amount * (1 - d.parallax);
  return end >= 1 ? d : { ...d, room: [round3(1 / end), 1] };
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/** The camera a `> camera …` line asks for, from its parsed arguments (`parseCueArgs`). Throws on a bad value. */
export function cameraFromArgs(args: Args): CameraDirective {
  const target = args._target ?? "static";
  const number = (key: string, lo: number, hi: number): number | undefined => {
    const raw = args[key];
    if (raw === undefined) return undefined;
    const n = raw.trim() === "" ? NaN : Number(raw);
    if (!(n >= lo && n <= hi)) throw new Error(`camera ${key}= wants a number ${lo}–${hi}, got "${raw}"`);
    return n;
  };
  const zoom = number("zoom", 0.1, 10);
  const origin = args.origin !== undefined ? parseOrigin(args.origin) : undefined;
  const shared = { ...(zoom !== undefined ? { zoom } : {}), ...(origin !== undefined ? { origin } : {}) };

  const move = (Object.keys(CAMERA_MOVES) as CameraMoveName[]).find((m) => m === target);
  if (target !== "slowZoom" && !move) {
    if (target !== "static")
      throw new Error(`camera ${target}? (static, slowZoom, ${Object.keys(CAMERA_MOVES).join(", ")})`);
    return { preset: "static", ...shared };
  }

  // negative: a pull back out (a pullout's own amount is how far out it starts, either sign)
  let amount = number("amount", -0.5, 1);
  if (move === "pullout" && amount !== undefined) amount = -Math.abs(amount);
  const period = number("period", 0.5, 600);
  const breathe = args.breathe;
  if (breathe !== undefined && breathe !== "on" && breathe !== "off")
    throw new Error(`camera breathe= needs on or off, got "${breathe}"`);
  const ease = args.ease;
  if (ease !== undefined && !(EASES as readonly string[]).includes(ease))
    throw new Error(`camera ease= wants ${EASES.join(" | ")}, got "${ease}"`);
  const over = number("over", 0.05, 600);
  const hold = number("hold", 0, 120);
  const written = parseDepthMove((k) => args[k]);

  if (!move) {
    // `camera slowZoom …`: breathing, or with breathe=off a push across the window (no amount= is the planner's)
    const amt = amount;
    const depth = written && amt !== undefined ? nearDefault(amt, roomCovering(amt, written), args) : written;
    return {
      preset: "slowZoom",
      ...(amt !== undefined ? { amount: amt } : {}),
      ...(breathe !== undefined ? { breathe: breathe === "on" } : {}),
      ...(period !== undefined ? { period } : {}),
      ...(depth ? { depth } : {}),
      ...(ease ? { ease: ease as CameraEase } : {}),
      ...(over !== undefined ? { over } : {}),
      ...shared,
    };
  }

  const preset = CAMERA_MOVES[move];
  const amt = amount ?? preset.amount;
  // the line's own depth arguments over the preset's; parallax=0 is a flat move
  const merged: DepthMove = { ...preset.depth, ...(written ? stripDefaultParallax(written, args) : {}) };
  // a drift written on the line takes the room the other way by half as far, as the arc's own does
  if (written?.drift && !written.roomDrift && preset.depth.roomDrift)
    merged.roomDrift = [round3(-written.drift[0] / 2), round3(-written.drift[1] / 2)];
  const flat = merged.parallax === 0 && !merged.room && !merged.dof && !merged.drift;
  const depth = flat ? undefined : nearDefault(amt, roomCovering(amt, merged), args);
  return {
    preset: "slowZoom",
    amount: amt,
    breathe: false,
    ...(depth ? { depth } : {}),
    move,
    ease: (ease as CameraEase | undefined) ?? preset.ease,
    ...((over ?? preset.over) !== undefined ? { over: over ?? preset.over } : {}),
    ...(hold !== undefined ? { hold } : {}),
    aim: true,
    ...shared,
  };
}

/** parseDepthMove gives parallax 0 when the line has none: keep the preset's then. */
function stripDefaultParallax(d: DepthMove, args: Args): Partial<DepthMove> {
  if (args.parallax !== undefined) return d;
  const { parallax: _p, ...rest } = d;
  return rest;
}
