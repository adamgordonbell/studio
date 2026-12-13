// The `screenshot` and `mark` cues' arguments (docs/callouts.md), parsed into their actions. Kept out of
// src/verb-registry.ts, which only registers the two verbs, so the callouts are one folder to read. No node imports:
// the registry is in the Remotion bundle too.
import type { AnchorRef, CardMotion, CardPlace, MarkAction, MarkKind, ScreenshotAction } from "../types/timeline";

type Args = Partial<Record<string, string>>;

const CARD_KEYS = new Set([
  "_target",
  "pad",
  "dur",
  "id",
  "place",
  "in",
  "out",
  "size",
  "push",
  "crop",
  "focus",
  "tilt",
  "dim",
  "radius",
  "shadow",
  "zoom",
]);
const MARK_KEYS = new Set([
  "_target",
  "pad",
  "dur",
  "on",
  "rect",
  "text",
  "nth",
  "to",
  "from",
  "at",
  "color",
  "width",
  "draw",
]);
export const MARK_KINDS: readonly MarkKind[] = ["arrow", "circle", "underline", "box", "highlight"];
const PLACES: readonly CardPlace[] = ["auto", "left", "right", "center"];
const MOTIONS: readonly CardMotion[] = ["pop", "slide", "cut", "fade"];

function oneOf<T extends string>(args: Args, key: string, allowed: readonly T[], verb: string): T | undefined {
  const v = args[key];
  if (v === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(v))
    throw new Error(`${verb} ${key}= takes ${allowed.join(" | ")}, got "${v}"`);
  return v as T;
}

function number(args: Args, key: string, verb: string, lo = -Infinity, hi = Infinity): number | undefined {
  const raw = args[key];
  if (raw === undefined) return undefined;
  const n = raw.trim() === "" ? NaN : Number(raw);
  if (!Number.isFinite(n)) throw new Error(`${verb} ${key}= needs a number, got "${raw}"`);
  if (n < lo || n > hi) throw new Error(`${verb} ${key}= takes ${lo}..${hi}, got ${n}`);
  return n;
}

/** `x,y` or `x,y,w,h` as fractions (0..1, a little outside allowed for an arrow's tail). */
function fractions(args: Args, key: string, n: 2 | 4, verb: string): number[] | undefined {
  const raw = args[key];
  if (raw === undefined) return undefined;
  const xs = raw.split(",").map((s) => Number(s.trim()));
  if (xs.length !== n || xs.some((x) => !Number.isFinite(x) || x < -0.5 || x > 1.5))
    throw new Error(`${verb} ${key}= takes ${n === 2 ? "x,y" : "x,y,w,h"} as fractions (0..1), got "${raw}"`);
  if (n === 4 && (xs[2] <= 0 || xs[3] <= 0)) throw new Error(`${verb} ${key}= needs a width and height above 0`);
  return xs;
}

function unknownKeys(args: Args, keys: Set<string>, verb: string): void {
  for (const k of Object.keys(args))
    if (!keys.has(k))
      throw new Error(`${verb} has no ${k}= (it takes ${[...keys].filter((x) => x !== "_target").join(", ")})`);
}

/**
 * `screenshot shots/pr.png id=pr place=auto in=pop out=pop size=0.45 push=1.05 crop=0,0,1,0.4 focus=0.5,0.3
 * tilt=-2 dim=0.4`: an image card over the frame.
 */
export function screenshotFromArgs(anchor: AnchorRef, args: Args): ScreenshotAction {
  unknownKeys(args, CARD_KEYS, "screenshot");
  const src = args._target ?? "";
  if (!src) throw new Error(`screenshot needs an image: screenshot shots/pr.png`);
  if (!/\.(png|jpe?g|webp)$/i.test(src)) throw new Error(`screenshot takes an image (png, jpg, webp), got "${src}"`);
  const id =
    args.id ??
    src
      .replace(/^.*[\\/]/, "")
      .replace(/\.[^.]+$/, "")
      .replace(/[^\w-]/g, "-");
  if (!/^[\w-]+$/.test(id)) throw new Error(`screenshot id= takes letters, digits, - and _, got "${id}"`);
  const dim = args.dim === "on" ? 0.45 : args.dim === "off" ? undefined : number(args, "dim", "screenshot", 0, 1);
  const action: ScreenshotAction = { anchor, verb: "screenshot", src, id };
  const place = oneOf(args, "place", PLACES, "screenshot");
  const into = oneOf(args, "in", MOTIONS, "screenshot");
  const out = oneOf(args, "out", MOTIONS, "screenshot");
  const size = args.size === "auto" ? "auto" : number(args, "size", "screenshot", 0.1, 1);
  const push = number(args, "push", "screenshot", 0.8, 1.5);
  const crop = fractions(args, "crop", 4, "screenshot") as ScreenshotAction["crop"];
  const focus = fractions(args, "focus", 2, "screenshot") as ScreenshotAction["focus"];
  const tilt = number(args, "tilt", "screenshot", -20, 20);
  const radius = number(args, "radius", "screenshot", 0, 200);
  if (place) action.place = place;
  if (into) action.in = into;
  if (out) action.out = out;
  if (size !== undefined) action.cardWidth = size;
  if (push !== undefined) action.push = push;
  if (crop) action.crop = crop;
  if (focus) action.focus = focus;
  if (tilt !== undefined) action.tilt = tilt;
  if (dim !== undefined) action.dim = dim;
  if (radius !== undefined) action.radius = radius;
  if (args.zoom !== undefined) {
    if (args.zoom !== "auto" && args.zoom !== "off") throw new Error(`screenshot zoom= takes auto | off`);
    if (args.zoom === "off") action.markZoom = false;
  }
  if (args.shadow !== undefined) {
    if (args.shadow !== "on" && args.shadow !== "off") throw new Error(`screenshot shadow= takes on | off`);
    action.shadow = args.shadow === "on";
  }
  return action;
}

/**
 * `mark circle on=pr text="kubectl apply"`, `mark underline on=err rect=0.1,0.6,0.5,0.05`, `mark arrow on=pr
 * to=0.4,0.3 from=0.1,0.8`, `mark box rect=…` (the frame): a hand-drawn stroke drawn on at its word.
 */
export function markFromArgs(anchor: AnchorRef, args: Args): MarkAction {
  unknownKeys(args, MARK_KEYS, "mark");
  const kind = (args._target ?? "").trim();
  if (!(MARK_KINDS as readonly string[]).includes(kind))
    throw new Error(`mark needs what to draw: ${MARK_KINDS.join(" | ")}, got "${kind}"`);
  // at= is rect='s other name, for a frame mark (`mark box at=0.1,0.2,0.3,0.1`)
  if (args.at !== undefined && args.rect !== undefined) throw new Error(`mark takes rect= or at=, not both`);
  const rect = fractions(args.at !== undefined ? { rect: args.at } : args, "rect", 4, "mark");
  const to = fractions(args, "to", 2, "mark");
  const from = fractions(args, "from", 2, "mark");
  if (!rect && args.text === undefined && !to)
    throw new Error(
      `mark ${kind} needs a target: text="…" (found by OCR), rect=x,y,w,h${kind === "arrow" ? " or to=x,y" : ""}`,
    );
  if (kind !== "arrow" && (to || from)) throw new Error(`mark ${kind} takes no to= or from= (an arrow's)`);
  const on = args.on ?? "frame";
  if (!/^[\w-]+$/.test(on)) throw new Error(`mark on= takes a screenshot's id or frame, got "${on}"`);
  const action: MarkAction = { anchor, verb: "mark", kind: kind as MarkKind, on };
  if (rect) action.rect = rect as MarkAction["rect"];
  if (args.text !== undefined) {
    if (!args.text.trim()) throw new Error(`mark text= is empty`);
    action.text = args.text;
  }
  const nth = number(args, "nth", "mark", 1, 50);
  if (nth !== undefined) action.nth = Math.round(nth);
  if (to) action.to = to as MarkAction["to"];
  if (from) action.from = from as MarkAction["from"];
  if (args.color) action.color = args.color;
  const width = number(args, "width", "mark", 1, 80);
  if (width !== undefined) action.width = width;
  const draw = number(args, "draw", "mark", 0, 5);
  if (draw !== undefined) action.draw = draw;
  if (on !== "frame" && args.dur === undefined) action.untilCard = true;
  return action;
}
