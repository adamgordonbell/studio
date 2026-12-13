/**
 * Verb Registry: single source of truth for verb metadata.
 *
 * Consumed by compiler (resolve.ts), planner, and renderer.
 * Pure data — no heavy dependencies.
 */

import { chartFromArgs } from "./verbs-chart";
import { parseDepthMove, PUSH_AMOUNT } from "./types/timeline";
import type {
  Action,
  AnchorRef,
  Position,
  ImgAnimation,
  InfoCardAction,
  InfoCardPos,
  ListStyle,
  ListSide,
  ListSize,
  ListLayout,
  PipAnimation,
  SwitchAnim,
  SwitchDir,
  SwitchDirective,
  SwitchType,
} from "./types/timeline";
import { markFromArgs, screenshotFromArgs } from "./callouts/args";
import { statFromArgs, tagFromArgs, titleStyleFromArgs } from "./verbs-titles";

/** A cue's parsed arguments, every value as written (`parseCueArgs`). `_target` is the positional part. */
export type Args = Partial<Record<string, string>>;

/**
 * Split a cue's or directive's argument string into `key=value` pairs plus the positional `_target`.
 * Values stay strings, quotes stripped (`origin="59% 53%"` → `59% 53%`); the verb's `toAction`
 * coerces the fields it knows are numbers (`num()`), so nothing is guessed before the verb is known.
 * Both `> [n]: active main pip=head` and `> active main pip=head` come through here, so the two
 * forms of a verb can't parse differently.
 */
export function parseCueArgs(rawArgs: string): Args {
  const args: Args = {};
  const parts = rawArgs.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
  const positional: string[] = [];

  for (const part of parts) {
    const kvMatch = /^([\w-]+)=(.+)$/.exec(part);
    if (kvMatch) {
      args[kvMatch[1]] = kvMatch[2].replace(/^"|"$/g, "");
    } else {
      // Asset paths are documented as "./resources/…" but Remotion's staticFile() rejects "./"
      positional.push(part.replace(/^"|"$/g, "").replace(/^\.\//, ""));
    }
  }
  if (positional.length > 0) {
    args._target = positional.join(" ");
  }

  return args;
}

/** The compiler stamps these itself (see `VerbTiming`); a verb's own parser skips them. */
const TIMING_KEYS = new Set(["_target", "pad", "dur"]);

/**
 * A numeric argument (`zoom=1.25`). Undefined when absent; throws on anything that isn't a plain number,
 * so `zoom=1.5x` and `value=50%` are compile errors rather than silent guesses.
 */
export function num(args: Args, key: string, verb: string): number | undefined {
  const raw = args[key];
  if (raw === undefined) return undefined;
  const n = raw.trim() === "" ? NaN : Number(raw);
  if (Number.isNaN(n)) throw new Error(`${verb} ${key}= needs a number, got "${raw}"`);
  return n;
}

/** An object without its undefined values, so an absent argument leaves no key on the action. */
function definedOnly<T extends Record<string, unknown>>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

// --- Camera-switch transitions ---

const SWITCH_TYPES: readonly SwitchType[] = ["cut", "fade", "push", "slide", "whip", "zoom"];
const SWITCH_DIRS: readonly SwitchDir[] = ["left", "right", "up", "down"];
const PIP_ANIMATIONS: readonly PipAnimation[] = ["scale", "fade", "slide", "none"];
/** Length of a switch transition when `> switch` names none. */
export const SWITCH_DEFAULT_MS = 300;
/** A whip's and a zoom's length when none is named: 8 frames at 30 fps, as NetworkChuck's whips measure
 *  (docs/transitions.md § Whip and zoom). */
export const WHIP_DEFAULT_MS = 270;
export const ZOOM_DEFAULT_MS = 300;
/** The default length of a switch of this type. */
export function switchDefaultMs(type: SwitchType): number {
  return type === "whip" ? WHIP_DEFAULT_MS : type === "zoom" ? ZOOM_DEFAULT_MS : SWITCH_DEFAULT_MS;
}
/** The PiP's entrance and exit lengths. */
export const PIP_ENTER_MS = 300;
export const PIP_EXIT_MS = 250;

function isSwitchType(s: string): s is SwitchType {
  return (SWITCH_TYPES as readonly string[]).includes(s);
}
export function isPipAnimation(s: string): s is PipAnimation {
  return (PIP_ANIMATIONS as readonly string[]).includes(s);
}

/**
 * A switch's or active's args back into the spec string as written (`push 400 pip=slide dir=vary`),
 * for error messages. Leaves out the timing keys the compiler handles itself.
 */
export function switchSpecFromArgs(args: Args): string {
  const kv = Object.entries(args)
    .filter(([k, v]) => !TIMING_KEYS.has(k) && v !== undefined)
    .map(([k, v]) => `${k}=${String(v)}`);
  return [args._target ?? "", ...kv].filter((x) => x !== "").join(" ");
}

/**
 * `switch <type> [ms] [pip=<anim>] [dir=mirror|vary] [blur=on|off] [pip-ms=] [pip-gap=]` → the standing
 * switch transition. The one parser for both `> switch …` and `> [n]: switch …` (flatten.ts tokenizes
 * the directive with `parseCueArgs` and comes through here). Throws on an unknown type or argument.
 */
export function switchFromArgs(args: Args): SwitchDirective {
  const spec = `> switch ${switchSpecFromArgs(args)}`;
  const positional = (args._target ?? "").split(/\s+/).filter(Boolean);
  const type = positional[0] ?? "";
  if (!isSwitchType(type)) {
    throw new Error(`Unknown switch type "${type}" in "${spec}" (cut | fade | push | slide | whip | zoom)`);
  }
  let durationMs = switchDefaultMs(type);
  for (const part of positional.slice(1)) {
    if (!/^\d+(\.\d+)?$/.test(part)) throw new Error(`Unexpected "${part}" in "${spec}"`);
    durationMs = parseFloat(part);
  }
  let pip: PipAnimation | undefined;
  let dirs: "mirror" | "vary" | undefined;
  let blur: boolean | undefined;
  for (const [key, value] of Object.entries(args)) {
    if (TIMING_KEYS.has(key) || value === undefined) continue;
    switch (key) {
      case "blur":
        if (value !== "on" && value !== "off") throw new Error(`Unknown blur "${value}" in "${spec}" (on | off)`);
        blur = value === "on";
        break;
      case "dir":
        if (value !== "mirror" && value !== "vary") {
          throw new Error(`Unknown dir "${value}" in "${spec}" (mirror | vary)`);
        }
        dirs = value;
        break;
      case "pip":
        if (!isPipAnimation(value)) {
          throw new Error(`Unknown pip animation "${value}" in "${spec}" (scale | fade | slide | none)`);
        }
        pip = value;
        break;
      case "pip-ms":
      case "pip-gap":
      case "flash":
        break; // numbers, read below
      default:
        throw new Error(`Unexpected "${key}=${value}" in "${spec}"`);
    }
  }
  const pipMs = num(args, "pip-ms", "switch");
  const pipGap = num(args, "pip-gap", "switch");
  const flash = args.flash === "off" ? 0 : num(args, "flash", "switch");
  if (flash != null && (flash < 0 || flash > 1)) throw new Error(`flash=${args.flash} in "${spec}": 0..1 or off`);
  return {
    type,
    durationMs,
    ...(pip ? { pip } : {}),
    ...(dirs ? { dirs } : {}),
    ...(blur === false ? { blur } : {}),
    ...(pipMs != null ? { pipMs } : {}),
    ...(pipGap != null ? { pipGap } : {}),
    ...(flash != null ? { flash } : {}),
  };
}

/** The `> switch …` directive string → the standing switch transition (`switchFromArgs` over its tokens). */
export function parseSwitchSpec(raw: string): SwitchDirective {
  return switchFromArgs(parseCueArgs(raw));
}

const PIP_POSITIONS = ["tl", "tr", "bl", "br"] as const;

/**
 * `active <video> [pip=<video>] [pos=tl|tr|bl|br] [anim=<switch>] [pip-anim=<anim>]` → the active
 * action's fields. The one parser for both `> active …` and `> [n]: active …`. Throws on an unknown
 * position, animation or argument.
 */
export function activeFromArgs(args: Args): {
  name: string;
  pip?: string;
  pipPos?: string;
  switchAnim?: string;
  pipAnim?: PipAnimation;
} {
  const spec = `> active ${switchSpecFromArgs(args)}`;
  for (const [key, value] of Object.entries(args)) {
    if (TIMING_KEYS.has(key) || value === undefined) continue;
    if (!["pip", "pos", "anim", "pip-anim"].includes(key)) throw new Error(`Unexpected "${key}=${value}" in "${spec}"`);
  }
  const pos = args.pos;
  // region:<id> puts the PiP in a hole the deck's slide leaves for it (src/regions/regions.ts); region:* is
  // whichever hole the slide has (else the usual corner), region:*? the same but no PiP without a hole
  if (
    pos !== undefined &&
    !(PIP_POSITIONS as readonly string[]).includes(pos) &&
    !/^region:([\w-]+|\*\??)$/.test(pos)
  ) {
    throw new Error(`Unknown pos "${pos}" in "${spec}" (tl | tr | bl | br | region:<id>)`);
  }
  return {
    name: args._target ?? "",
    ...(args.pip != null ? { pip: args.pip } : {}),
    ...(pos != null ? { pipPos: pos } : {}),
    ...(args.anim != null ? { switchAnim: validSwitchAnim(args.anim) } : {}),
    ...(args["pip-anim"] != null ? { pipAnim: parsePipAnim(args["pip-anim"]) } : {}),
  };
}

/** `anim=<type>[-<dir>][:<ms>]` on `> active` → one switch's override. Throws on an unknown type or direction. */
export function parseSwitchAnim(spec: string): SwitchAnim {
  const m = /^([a-z]+)(?:-([a-z]+))?(?::(\d+(?:\.\d+)?))?$/.exec(spec.trim());
  if (!m || !isSwitchType(m[1])) {
    throw new Error(
      `Unknown switch animation "${spec}" (cut | fade | push[-dir] | slide[-dir] | whip[-dir] | zoom, optional :ms)`,
    );
  }
  const type = m[1];
  const dir = m[2];
  if (dir !== undefined && !(SWITCH_DIRS as readonly string[]).includes(dir)) {
    throw new Error(`Unknown switch direction "${dir}" in "anim=${spec}" (left | right | up | down)`);
  }
  if (dir !== undefined && type === "zoom") {
    throw new Error(`"anim=${spec}": zoom takes no direction (it punches in on the face)`);
  }
  return {
    type,
    ...(dir ? { dir: dir as SwitchDir } : {}),
    ...(m[3] ? { durationMs: parseFloat(m[3]) } : {}),
  };
}

/** The raw `anim=` spec, kept as written once it parses (the planner resolves it against the standing `> switch`). */
export function validSwitchAnim(spec: string): string {
  parseSwitchAnim(spec);
  return spec.trim();
}

/** `pip-anim=` value → PipAnimation. Throws on an unknown one. */
export function parsePipAnim(spec: string): PipAnimation {
  if (!isPipAnimation(spec)) {
    throw new Error(`Unknown pip animation "${spec}" (scale | fade | slide | none)`);
  }
  return spec;
}

const INFO_CARD_POSITIONS: readonly InfoCardPos[] = ["left", "right", "center"];
const IMG_ANIMATIONS: readonly ImgAnimation[] = ["fade", "slide-down", "slide-up"];
const INFO_CARD_KEYS = new Set(["icon", "title", "sub", "photo", "pos", "anim", "pile"]);

/**
 * `info-card icon= title="…" sub="…" photo= pos=left|right|center anim=fade|slide-down|slide-up` → the
 * card's fields. It takes no positional target: the title is `title=`, so a bare word after the verb
 * is an error rather than a silently dropped caption. Needs a title, a photo or an icon.
 */
export function infoCardFromArgs(anchor: AnchorRef, args: Args): InfoCardAction {
  if (args._target !== undefined) {
    throw new Error(`info-card takes no positional argument, got "${args._target}" (use title="…")`);
  }
  for (const [key, value] of Object.entries(args)) {
    if (TIMING_KEYS.has(key) || value === undefined) continue;
    if (!INFO_CARD_KEYS.has(key)) throw new Error(`Unexpected "${key}=${value}" on info-card`);
  }
  const pos = args.pos;
  if (pos !== undefined && !(INFO_CARD_POSITIONS as readonly string[]).includes(pos)) {
    throw new Error(`Unknown pos "${pos}" on info-card (left | right | center)`);
  }
  const anim = args.anim;
  if (anim !== undefined && !(IMG_ANIMATIONS as readonly string[]).includes(anim)) {
    throw new Error(`Unknown anim "${anim}" on info-card (fade | slide-down | slide-up)`);
  }
  if (!args.title && !args.photo && !args.icon) {
    throw new Error(`info-card needs title=, photo= or icon=`);
  }
  return {
    anchor,
    verb: "info-card",
    ...(args.icon ? { icon: args.icon } : {}),
    ...(args.title ? { title: args.title } : {}),
    ...(args.sub ? { sub: args.sub } : {}),
    ...(args.photo ? { photo: args.photo.replace(/^\.\//, "") } : {}),
    ...(pos ? { pos: pos as InfoCardPos } : {}),
    ...(anim ? { anim: anim as ImgAnimation } : {}),
    // pile=N: the Nth card dropped onto a pile in its slot (0 at the bottom), offset and tilted
    ...(args.pile !== undefined ? { pile: num(args, "pile", "info-card") } : {}),
  };
}

/** Deck verbs fire this far ahead of their word: a slide landing exactly on the word feels late. */
export const DECK_PAD_MS = -150;

/**
 * Which of the common timing arguments a verb takes. The compiler (resolve.ts) stamps them onto the
 * action after `toAction`, so no verb handles `pad=`/`dur=` itself, and warns when a cue passes one
 * the verb doesn't take.
 *  - "none": neither (`badge` marks a word, it has no time of its own).
 *  - "pad": `pad=` shifts when it fires (start-only verbs and the persistent directives; `jump`,
 *    whose pop length is its own).
 *  - "pad+dur": `pad=` and `dur=` (the overlays the planner gives a duration).
 */
export type VerbTiming = "none" | "pad" | "pad+dur";

interface VerbAlias {
  /** Target verb to rewrite to. */
  target: string;
  /** Only apply if _target matches this pattern (e.g. video extension check). */
  matchTarget?: RegExp;
  /** Only apply if any of these args are present. */
  whenArgs?: string[];
  /** Default arg values (applied if not already set). */
  defaults?: Args;
  /** Directive side effects to apply (e.g. captions → "off"). */
  directives?: Record<string, string>;
}

export interface VerbDef {
  /** How the planner resolves timing: "duration" gets start+duration, "start-only" gets start only. */
  planning: "duration" | "start-only";
  /** Which timing arguments (`pad=`, `dur=`) the compiler stamps onto this verb's actions. */
  timing: VerbTiming;
  /** `padStart` when the cue gives no `pad=` (deck verbs fire early). Only for timing "pad"/"pad+dur". */
  defaultPadMs?: number;
  /** Z-order layer in renderer (-1 = not a visual overlay). */
  layer: number;
  /** Max duration (ms) when no explicit dur= is specified. Only used for planning: "duration" verbs. */
  maxDurationMs?: number;
  /** Fixed duration (ms) when no dur= is given: the overlay holds this long whatever the next cue's timing (cards). */
  defaultDurationMs?: number;
  /** Build a typed Action from anchor + parsed args. Timing (`pad=`, `dur=`) is the compiler's, per `timing`. */
  toAction: (anchor: AnchorRef, args: Args) => Action;
  /** Persistent verbs accumulate as state until overridden (directive behavior). Non-persistent verbs emit one-shot actions. */
  persistent?: boolean;
  /** Semantic channels this verb occupies (e.g. ["text", "layout"]). Used for conflict detection. */
  occupies?: string[];
  /** When active, suppress picture-in-picture overlay. */
  suppressesPip?: boolean;
  /** `behind=` is the verb's own argument (photo-card: line numbers), not the mattes every verb may sit behind. */
  ownBehind?: boolean;
  /** Component name used in composition entries, when it differs from the verb key. */
  component?: string;
  /**
   * How many positional (not `key=value`) arguments the verb takes; a quoted argument with spaces is one. More is a
   * compile error naming the stray text (`strayCueText`), so a note written after a cue's arguments is never read
   * as part of them.
   */
  positional: number;
}

// Matches a leading emoji (Unicode emoji sequences) at the start of text
const LEADING_EMOJI_RE = /^(\p{Emoji_Presentation}|\p{Extended_Pictographic})\s*/u;

const LIST_STYLE_ALIASES: Record<string, ListStyle> = {
  bullet: "bullet",
  blur: "blur",
  check: "check",
  "✅": "check",
  cross: "cross",
  strike: "cross",
  "❌": "cross",
};

/** Script-facing verb names that differ from their registry key. */
const VERB_NAME_ALIASES: Record<string, string> = { "caption-style": "captionStyle" };

/** The registry key for a verb as written in a script (`caption-style` → `captionStyle`). */
export function verbKey(verb: string): string {
  return VERB_NAME_ALIASES[verb] ?? verb;
}

/**
 * settle=no on a deck cue: fire it on its word even when the cut to the deck is on the same word. Without it such
 * a cue fires just before the cut, so the deck opens already on that state (src/deck/materialize.ts).
 */
const noSettle = (args: Record<string, string | undefined>) => {
  if (args.settle !== undefined && args.settle !== "no") throw new Error(`settle= takes no, got "${args.settle}"`);
  return args.settle === "no" ? { noSettle: true as const } : {};
};

/** caption-style plate=: a box behind each caption page, dark or light, so captions read over live content. */
function captionPlate(plate: string | undefined): "dark" | "light" | undefined {
  if (plate === undefined) return undefined;
  if (plate !== "dark" && plate !== "light")
    throw new Error(`caption-style plate= takes dark or light, got "${plate}"`);
  return plate;
}

/** caption-style keywords=: the automatic keyword rules, comma-separated: bold (**bold** words) and numbers (words
 *  with a digit). `*star*` words are keywords whatever this says. */
export const CAPTION_KEYWORD_RULES = ["bold", "numbers"] as const;
export type CaptionKeywordRule = (typeof CAPTION_KEYWORD_RULES)[number];
function captionKeywords(v: string | undefined): CaptionKeywordRule[] | undefined {
  if (v === undefined) return undefined;
  if (v === "off" || v === "") return [];
  const rules = v.split(",").map((r) => r.trim());
  for (const r of rules)
    if (!(CAPTION_KEYWORD_RULES as readonly string[]).includes(r))
      throw new Error(`caption-style keywords= takes bold, numbers (comma-separated) or off, got "${r}"`);
  return rules as CaptionKeywordRule[];
}

function onOff(v: string | undefined, what: string): boolean | undefined {
  if (v === undefined) return undefined;
  if (v !== "on" && v !== "off") throw new Error(`${what} takes on or off, got "${v}"`);
  return v === "on";
}

/** caption-style pos=: only region:<id> (a slide region; the captions fall back to y= where the slide has none). */
function captionPos(pos: string | undefined): string | undefined {
  if (pos === undefined) return undefined;
  if (!/^region:[A-Za-z][\w-]*$/.test(pos)) throw new Error(`caption-style pos= takes region:<id>, got "${pos}"`);
  return pos;
}

/** One of `allowed`, or undefined when absent; throws on anything else. */
function oneOf<T extends string>(args: Args, key: string, allowed: readonly T[], verb: string): T | undefined {
  const v = args[key];
  if (v === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(v))
    throw new Error(`${verb} ${key}= takes ${allowed.join(" | ")}, got "${v}"`);
  return v as T;
}

/**
 * type glow=: S3's glow, in navy (S3 as it was), auto (a dark tone picked from the footage behind the type), or a
 * #rgb / #rrggbb colour. It is S3's colour, so with contrast= anything but s3 it is a mistake.
 */
function typeGlow(args: Args): string | undefined {
  const v = args.glow?.trim().toLowerCase();
  if (v === undefined) return undefined;
  if (v !== "navy" && v !== "auto" && !/^#([0-9a-f]{3}|[0-9a-f]{6})$/.test(v))
    throw new Error(`type glow= takes navy | auto | #rrggbb, got "${args.glow}"`);
  if (args.contrast !== undefined && args.contrast !== "s3")
    throw new Error(`type glow= is the s3 glow's colour; it cannot go with contrast=${args.contrast}`);
  return v;
}

/** `nudge="0,0/0.05,-0.02"`: per line (`/` between), x,y of the frame's width and height; an empty part is none. */
function parseNudge(v: string, n: number): ([number, number] | undefined)[] {
  const parts = v.split("/").map((p) => p.trim());
  if (parts.length > n) throw new Error(`type nudge= has ${parts.length} parts for ${n} lines: "${v}"`);
  return parts.map((p) => {
    if (!p) return undefined;
    const xy = p.split(",").map(Number);
    if (xy.length !== 2 || xy.some((x) => !Number.isFinite(x)))
      throw new Error(`type nudge= takes x,y per line (fractions of the frame), got "${p}"`);
    return [xy[0], xy[1]];
  });
}

const TYPE_ENTRANCES = ["wipe", "blur", "stretch", "pop", "focus"] as const;

/** Words a key word is never: the strongest word of a long line is a content word. */
const TYPE_STOP = new Set(
  "A AN THE AND OR BUT OF TO IN ON AT FOR WITH BY FROM IS ARE WAS WERE BE IT I YOU WE THEY HE SHE MY YOUR OUR THIS THAT IF SO".split(
    " ",
  ),
);
/** The strongest word of a line: the last content word of 4+ letters (English puts the weight at the end of a
 *  phrase: AN AI RUNNING COACH → COACH), else its longest word. */
export function strongestWord(words: string[]): number {
  const clean = (w: string) => w.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  for (let i = words.length - 1; i >= 0; i--)
    if (clean(words[i]).length >= 4 && !TYPE_STOP.has(clean(words[i]))) return i;
  return words.reduce((b, w, i) => (clean(w).length > clean(words[b]).length ? i : b), 0);
}

/** `type "KID ADULTS / IS AN / EPIDEMIC" place=auto in=wipe by=line font=serif` (docs/editorial-type.md). */
function typeFromArgs(anchor: AnchorRef, args: Args): Action {
  const written = (args._target ?? "")
    .split("/")
    .map((l) => l.trim())
    .filter(Boolean);
  if (!written.length) throw new Error(`type needs its lines in quotes, "LINE / LINE" (docs/editorial-type.md)`);
  if (written.length > 5) throw new Error(`type takes at most 5 lines, got ${written.length}: "${args._target}"`);
  const style = oneOf(args, "style", ["front"] as const, "type");
  if (style === "front") return frontTypeFromArgs(anchor, args, written);
  // a *starred* line is the key line: tight framing's word look puts it behind, the rest small in front. A starred
  // line of 3+ words keeps only its strongest word starred; the words before and after it become lines of their own
  const parts = written.flatMap((l) => {
    if (!(/^\*.*\*$/.test(l) && l.length > 2)) return [{ text: l, star: false }];
    const inner = l.slice(1, -1).trim();
    const ws = inner.split(/\s+/);
    if (ws.length < 3) return [{ text: inner, star: true }];
    const k = strongestWord(ws);
    return [
      ...(k > 0 ? [{ text: ws.slice(0, k).join(" "), star: false }] : []),
      { text: ws[k], star: true },
      ...(k < ws.length - 1 ? [{ text: ws.slice(k + 1).join(" "), star: false }] : []),
    ];
  });
  const split =
    parts.length <= 5
      ? parts
      : written.map((l) => ({ text: l.replace(/^\*(.*)\*$/, "$1").trim(), star: /^\*.*\*$/.test(l) }));
  const starred = split.map((p) => p.star);
  const lines = split.map((p) => p.text);
  const place = oneOf(args, "place", ["auto", "above", "behind", "below"] as const, "type");
  return {
    anchor,
    verb: "type",
    lines,
    ...definedOnly({
      place,
      hero: starred.some(Boolean) ? starred.flatMap((s, i) => (s ? [i] : [])) : undefined,
      look: oneOf(args, "look", ["lines", "condensed"] as const, "type"),
      contrast: oneOf(args, "contrast", ["s1", "s2", "s3", "s4", "off"] as const, "type"),
      glow: typeGlow(args),
      // a line over the head goes behind the speaker (docs/layers.md); a written behind= replaces this
      behind: place === "above" || place === "below" ? undefined : ["person"],
      in: oneOf(args, "in", TYPE_ENTRANCES, "type"),
      by: oneOf(args, "by", ["line", "word"] as const, "type"),
      font: oneOf(args, "font", ["serif", "sans"] as const, "type"),
      color: args.color,
      stroke: args.stroke === "on" ? "#111111" : args.stroke === "off" ? undefined : args.stroke,
      shadow: args.shadow === "on" ? "rgba(0,0,0,0.55)" : args.shadow === "off" ? undefined : args.shadow,
      occlude: oneOf(args, "occlude", ["more", "less"] as const, "type"),
      gap: oneOf(args, "gap", ["head"] as const, "type"),
      nudge: args.nudge ? parseNudge(args.nudge, lines.length) : undefined,
    }),
  };
}

/**
 * `type "I WORKED ON THIS / *DATA MIGRATION* / SYSTEM" style=front`: foreground kinetic type, all in front, small
 * lines and a big one. A line in `*stars*` is big; with none marked, the middle line is (the second of two). Each word
 * enters on its own spoken word: the small ones rise in, the big ones pop (`in=focus`: out of a blur; `in=` sets the
 * big lines' entrance). Nothing goes behind the person, so no matte is made.
 */
function frontTypeFromArgs(anchor: AnchorRef, args: Args, written: string[]): Action {
  for (const k of ["place", "font", "occlude", "gap", "behind", "look", "glow"])
    if (args[k] !== undefined) throw new Error(`type style=front sets its own ${k}=; leave it out`);
  const starred = written.map((l) => /^\*.*\*$/.test(l) && l.length > 2);
  const lines = written.map((l, i) => (starred[i] ? l.slice(1, -1).trim() : l));
  const hero = starred.some(Boolean) ? starred.flatMap((s, i) => (s ? [i] : [])) : [Math.floor(lines.length / 2)];
  return {
    anchor,
    verb: "type",
    lines,
    style: "front",
    hero,
    color: args.color ?? "#FFFFFF",
    // a soft shadow by default: the type has to read over a bright sky as well as a dark shirt
    ...definedOnly({
      shadow: args.shadow === "off" ? undefined : args.shadow && args.shadow !== "on" ? args.shadow : "rgba(0,0,0,0.5)",
      stroke: args.stroke === "on" ? "#111111" : args.stroke === "off" ? undefined : args.stroke,
      in: oneOf(args, "in", TYPE_ENTRANCES, "type"),
      by: oneOf(args, "by", ["line", "word"] as const, "type") ?? "word",
      nudge: args.nudge ? parseNudge(args.nudge, lines.length) : undefined,
    }),
  } as Action;
}

const COLLAGE_ENTRANCES = ["cut", "pop", "scale", "slide", "flash"] as const;
const COLLAGE_EXITS = ["cut", "fade", "drop"] as const;

/**
 * `collage a.jpg b.png c.jpg in=pop stagger=0.4 at="race/kubecon/-" look=card` (docs/image-collage.md): images
 * placed round the speaker, behind them unless `behind=none`, each entering on its spoken word.
 */
function collageFromArgs(anchor: AnchorRef, args: Args): Action {
  const images = (args._target ?? "").split(/\s+/).filter(Boolean);
  if (!images.length) throw new Error(`collage needs at least one image: collage a.jpg b.png (docs/image-collage.md)`);
  if (images.length > 8) throw new Error(`collage takes at most 8 images, got ${images.length}`);
  const at = args.at?.split("/").map((w) => (w.trim() && w.trim() !== "-" ? w.trim() : undefined));
  if (at && at.length > images.length)
    throw new Error(`collage at= has ${at.length} words for ${images.length} images: "${args.at}"`);
  const stack = args.stack;
  if (stack !== undefined && stack !== "yes" && stack !== "no")
    throw new Error(`collage stack= takes yes or no, got "${stack}"`);
  const size = num(args, "size", "collage");
  if (size !== undefined && (size <= 0 || size > 3)) throw new Error(`collage size= takes 0–3, got ${size}`);
  const stagger = num(args, "stagger", "collage");
  if (stagger !== undefined && stagger < 0) throw new Error(`collage stagger= takes seconds ≥ 0, got ${stagger}`);
  return {
    anchor,
    verb: "collage",
    images,
    // behind the speaker unless told otherwise; resolve.ts replaces this with a written behind= (none: [])
    behind: ["person"],
    ...definedOnly({
      at,
      stagger,
      in: oneOf(args, "in", COLLAGE_ENTRANCES, "collage"),
      out: oneOf(args, "out", COLLAGE_EXITS, "collage"),
      look: oneOf(args, "look", ["flat", "card", "cutout"] as const, "collage"),
      grade: oneOf(args, "grade", ["match", "off"] as const, "collage"),
      place: oneOf(args, "place", ["auto", "wide"] as const, "collage"),
      scale: size,
      stack: stack === "yes" ? true : undefined,
      seed: num(args, "seed", "collage"),
    }),
  } as Action;
}

const CARD_MOVES = ["zoom", "whip", "focus", "cut"] as const;
/** photo-card's source for a frozen frame of the camera at the cue (docs/photo-cards.md § Freeze cards) */
export const FREEZE_SRC = "@freeze";
/** depth= presets (src/compositor/photo-card.ts DEPTH has their numbers); "map" adds the photo's depth map */
export const CARD_DEPTHS = ["flat", "soft", "strong", "extreme", "map"] as const;

/** 1-based line numbers (`1`, `1,2`), all or none, as indexes. */
function lineList(v: string, key: string, count: number): number[] {
  if (v === "none") return [];
  if (v === "all") return Array.from({ length: count }, (_, i) => i);
  return v.split(",").map((x) => {
    const n = Number(x);
    if (!Number.isInteger(n) || n < 1 || n > count)
      throw new Error(`photo-card ${key}= takes line numbers 1-${count}, all or none, got "${v}"`);
    return n - 1;
  });
}

/** frame=: "full", or `"x% y% w%"` of the image (left, top, width). */
function parseFrame(v: string): "full" | [number, number, number] {
  if (v === "full") return "full";
  const k = v
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((x) => (x.endsWith("%") ? Number(x.slice(0, -1)) / 100 : Number(x)));
  if (k.length !== 3 || k.some((x) => !Number.isFinite(x) || x < 0 || x > 1) || k[2] <= 0)
    throw new Error(`photo-card frame= takes full or "x% y% w%" of the image (left, top, width), got "${v}"`);
  return [k[0], k[1], k[2]];
}

/** depth=: a preset name, or four numbers (plate, behind, person, front). */
function parseDepth(v: string): string | [number, number, number, number] {
  if ((CARD_DEPTHS as readonly string[]).includes(v)) return v;
  const k = v
    .split(/[\s,]+/)
    .filter(Boolean)
    .map(Number);
  if (k.length !== 4 || k.some((x) => !Number.isFinite(x) || x < 0 || x > 3))
    throw new Error(
      `photo-card depth= takes ${CARD_DEPTHS.join(" | ")} or four numbers 0-3 (plate, behind, person, front), got "${v}"`,
    );
  return [k[0], k[1], k[2], k[3]];
}

/** `a..b` or `a` (then 1..a): two positive numbers. */
function parseRange(v: string, key: string): [number, number] {
  const parts = v.split("..").map((x) => Number(x.trim()));
  const pair: number[] = parts.length === 1 ? [1, parts[0]] : parts;
  if (pair.length !== 2 || pair.some((x) => !Number.isFinite(x) || x <= 0))
    throw new Error(`photo-card ${key}= takes a..b (or one number), got "${v}"`);
  return [pair[0], pair[1]];
}

/** `x,y` (fractions), or `"x% y%"`. */
function parsePair(v: string, key: string, percent: boolean): [number, number] {
  const xy = v
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((x) => (percent && x.endsWith("%") ? Number(x.slice(0, -1)) / 100 : Number(x)));
  if (xy.length !== 2 || xy.some((x) => !Number.isFinite(x)))
    throw new Error(`photo-card ${key}= takes two numbers, got "${v}"`);
  return [xy[0], xy[1]];
}

/**
 * `photo-card media/fury.jpg "TYSON / FURY" behind=1 zoom=1..1.15 in=zoom out=whip` (docs/photo-cards.md): a still
 * cut into layers by its person matte, the lines marked behind between the photo and the person, the rest in front,
 * under one camera move. The image is the first argument (no spaces in its path), the lines the second, quoted.
 */
function photoCardFromArgs(anchor: AnchorRef, args: Args): Action {
  const [src, ...rest] = (args._target ?? "").split(/\s+/).filter(Boolean);
  const lines = rest
    .join(" ")
    .split("/")
    .map((l) => l.trim())
    .filter(Boolean);
  // the image is a file name (media names resolve to one before this: src/project.ts resolveMedia), or @freeze:
  // the camera's own frame at the cue (docs/photo-cards.md § Freeze cards)
  const freeze = src === FREEZE_SRC;
  if (!src || (!freeze && !/\.(png|jpe?g|webp)$/i.test(src)) || !lines.length)
    throw new Error(
      `photo-card needs an image (png, jpg, webp) or @freeze, and its lines: photo-card <image> "LINE / LINE" (docs/photo-cards.md)`,
    );
  if (!freeze && args.at !== undefined) throw new Error(`photo-card at= is for @freeze (the camera's frame)`);
  const atS = args.at === undefined ? 0 : Number(args.at);
  if (!Number.isFinite(atS)) throw new Error(`photo-card at= takes seconds after the cue's start, got "${args.at}"`);
  const cardIn = oneOf(args, "in", [...CARD_MOVES, "freeze"] as const, "photo-card");
  const cardOut = oneOf(args, "out", [...CARD_MOVES, "unfreeze"] as const, "photo-card");
  if (!freeze && (cardIn === "freeze" || cardOut === "unfreeze"))
    throw new Error(`photo-card in=freeze and out=unfreeze are for @freeze (the camera's frame)`);
  if (lines.length > 4) throw new Error(`photo-card takes at most 4 lines, got ${lines.length}`);
  // behind= names lines here (1-based), not mattes: `behind=1`, `behind=1,2`, `behind=none`; the first by default
  const backLines = lineList(args.behind ?? "1", "behind", lines.length);
  if (args.grade !== undefined && args.grade !== "on" && args.grade !== "off")
    throw new Error(`photo-card grade= takes on | off, got "${args.grade}"`);
  if (args.occlude !== undefined && args.occlude !== "readable" && args.occlude !== "bold")
    throw new Error(`photo-card occlude= takes readable | bold, got "${args.occlude}"`);
  if (args.fg !== undefined && args.fg !== "auto" && args.fg !== "off")
    throw new Error(`photo-card fg= takes auto | off, got "${args.fg}"`);
  if (args.subject !== undefined && args.subject !== "person" && args.subject !== "any")
    throw new Error(`photo-card subject= takes person | any, got "${args.subject}"`);
  if (args.blur !== undefined && args.blur !== "auto" && args.blur !== "off")
    throw new Error(`photo-card blur= takes auto | off, got "${args.blur}"`);
  if (args.reveal !== undefined && args.reveal !== "off" && args.reveal !== "depth")
    throw new Error(`photo-card reveal= takes off | depth, got "${args.reveal}"`);
  return {
    anchor,
    verb: "photo-card",
    src,
    lines,
    backLines,
    ...definedOnly({
      push: args.zoom ? parseRange(args.zoom, "zoom") : undefined,
      in: cardIn ?? (freeze ? "freeze" : undefined),
      out: cardOut ?? (freeze ? "unfreeze" : undefined),
      freeze: freeze ? { atMs: Math.round(atS * 1000) } : undefined,
      blur: args.blur === "off" ? false : undefined,
      depth: args.depth ? parseDepth(args.depth) : undefined,
      big: args.big ? lineList(args.big, "big", lines.length) : undefined,
      ramp: args.ramp === "off" ? "" : args.ramp,
      grade: args.grade === "off" ? false : undefined,
      subject: args.subject === "any" ? "any" : undefined,
      fg: args.fg === "off" ? "off" : undefined,
      lineReveal: args.reveal === "depth" ? "depth" : undefined,
      occlude: args.occlude === "bold" ? "bold" : undefined,
      plateFile: args.plate,
      drift: args.drift ? parsePair(args.drift, "drift", false) : undefined,
      zoomOrigin: args.origin ? parsePair(args.origin, "origin", true) : undefined,
      frame: args.frame ? parseFrame(args.frame) : undefined,
      matteFile: args.matte,
      color: args.color,
      shadow: args.shadow === "on" ? undefined : args.shadow,
      stroke: args.stroke === "on" ? "#111111" : args.stroke === "off" ? undefined : args.stroke,
      nudge: args.nudge ? parseNudge(args.nudge, lines.length) : undefined,
    }),
  } as Action;
}

export const VERB_REGISTRY: Record<string, VerbDef> = {
  shot: {
    positional: 1,
    planning: "duration",
    timing: "pad+dur",
    layer: 2,
    maxDurationMs: 5000,
    toAction: (anchor, args) => ({
      anchor,
      verb: "shot",
      src: args._target ?? "",
      pos: args.pos as Position | undefined,
      // push in on part of the clip: zoom=2 origin="88% 73%" zoomAt=10.4 (the clip's own seconds),
      // or zoom=auto for a capture with a cursor log (zooms on each click, like Screen Studio)
      // in=slide: push the shot before off to the left instead of crossfading (a pan along the same page)
      ...(args.in === "slide" ? { enter: "slide" as const } : {}),
      // clock=live: the clip runs on the composition's clock (its second t plays at the video's second t), for a
      // second camera of the same conversation in a deck region; with no focus= it's cropped to the face, from the
      // face bounds of the VIDEO with that file. focus="x% y%": crop point by hand.
      ...(args.clock === "live" ? { live: true as const } : {}),
      ...(args.clock !== undefined && args.clock !== "live"
        ? (() => {
            throw new Error(`shot clock= takes live, got "${args.clock}"`);
          })()
        : {}),
      ...(args.focus !== undefined ? { focus: args.focus } : {}),
      // shot <deck> slide=<name>: go to that slide as the shot starts (src/pipeline.ts)
      ...(args.slide !== undefined ? { slide: args.slide } : {}),
      // zoom=auto: Screen-Studio-style zooms planned from the capture's cursor log (src/screen-zoom/)
      ...(args.zoom === "auto"
        ? { autoZoom: true as const }
        : args.zoom !== undefined
          ? {
              zoom: num(args, "zoom", "shot"),
              origin: args.origin ?? "50% 50%",
              zoomAtMs: Math.round((num(args, "zoomAt", "shot") ?? 0) * 1000),
            }
          : {}),
    }),
  },
  img: {
    positional: 1,
    planning: "duration",
    timing: "pad+dur",
    layer: 3,
    maxDurationMs: 2000,
    toAction: (anchor, args) => ({
      anchor,
      verb: "img",
      src: args._target ?? "",
      pos: args.pos as Position | undefined,
      anim: args.anim as ImgAnimation | undefined,
      zoom: num(args, "zoom", "img"),
    }),
  },
  overlay: {
    positional: 1,
    planning: "duration",
    timing: "pad+dur",
    layer: 4,
    maxDurationMs: 5000,
    toAction: (anchor, args) => ({
      anchor,
      verb: "overlay",
      src: args._target ?? "",
      pos: args.pos as Position | undefined,
    }),
  },
  "name-card": {
    positional: 1,
    planning: "duration",
    timing: "pad+dur",
    layer: 5,
    maxDurationMs: 4000,
    defaultDurationMs: 3000,
    toAction: (anchor, args) => ({
      anchor,
      verb: "name-card",
      name: args.name ?? "",
      title: args.title ?? "",
      logo: args.logo,
      pos: args.pos as "top" | undefined,
    }),
  },
  "lower-third": {
    positional: 1,
    planning: "duration",
    timing: "pad+dur",
    layer: 5,
    maxDurationMs: 3000,
    defaultDurationMs: 3000,
    toAction: (anchor, args) => ({
      anchor,
      verb: "lower-third",
      text: args._target ?? "",
      logo: args.logo,
      pos: args.pos as "top" | undefined,
    }),
  },
  title: {
    positional: 1,
    planning: "duration",
    timing: "pad+dur",
    layer: 6,
    maxDurationMs: 3000,
    occupies: ["text"],
    toAction: (anchor, args) => ({
      anchor,
      verb: "title",
      text: args._target ?? "",
      pos: args.pos as "left" | "right" | "center" | "top" | undefined,
      icon: args.icon as "check" | "cross" | "shield" | "lightning" | "warning" | "rocket" | undefined,
    }),
  },
  type: {
    positional: 1,
    planning: "duration",
    timing: "pad+dur",
    layer: 7,
    maxDurationMs: 6000,
    occupies: ["text"],
    toAction: typeFromArgs,
  },
  collage: {
    positional: 8,
    planning: "duration",
    timing: "pad+dur",
    // its own layer, right above the camera and under a shot (a cutaway covers it): the person is cut out over
    // everything between the camera and the layer behind it (docs/layers.md § Limits)
    layer: 1,
    maxDurationMs: 8000,
    toAction: collageFromArgs,
  },
  "photo-card": {
    positional: 2,
    planning: "duration",
    timing: "pad+dur",
    layer: 8,
    defaultDurationMs: 2500,
    occupies: ["text"],
    suppressesPip: true,
    ownBehind: true,
    toAction: photoCardFromArgs,
  },
  // A screenshot, tweet or document card over the frame, and hand-drawn marks on it or on the frame
  // (docs/callouts.md). Both are drawn by the native engine only. A mark on a card without dur= holds as long as
  // the card (src/callouts/resolve.ts stretches it).
  screenshot: {
    positional: 1,
    planning: "duration",
    timing: "pad+dur",
    // their own layers, over the camera and under the captions: cards, then the marks drawn on them
    layer: 6.4,
    maxDurationMs: 12000,
    defaultDurationMs: 4000,
    toAction: screenshotFromArgs,
  },
  mark: {
    positional: 1,
    planning: "duration",
    timing: "pad+dur",
    layer: 6.6,
    maxDurationMs: 12000,
    defaultDurationMs: 2500,
    toAction: markFromArgs,
  },
  // animated bar and line charts (docs/charts.md, ./verbs-chart.ts): native engine only. A chart holds until its
  // range anchor ends (or dur=); a point anchor gets 6 s, as long as it takes to draw on and read. Its own layer,
  // over the cards (8) and under the PiP and `transition` (9), so it never renames the transition's layer.
  chart: {
    positional: 2,
    planning: "duration",
    timing: "pad+dur",
    layer: 8.5,
    maxDurationMs: 20000,
    defaultDurationMs: 6000,
    occupies: ["text"],
    toAction: chartFromArgs,
  },
  confetti: {
    positional: 0,
    planning: "duration",
    timing: "pad+dur",
    layer: 6,
    maxDurationMs: 2000,
    toAction: (anchor, args) => ({
      anchor,
      verb: "confetti",
      intensity: num(args, "intensity", "confetti"),
    }),
  },
  speedometer: {
    positional: 0,
    planning: "duration",
    timing: "pad+dur",
    layer: 6,
    maxDurationMs: 4000,
    toAction: (anchor, args) => ({
      anchor,
      verb: "speedometer",
      value: num(args, "value", "speedometer"),
    }),
  },
  "title-card": {
    positional: 1,
    planning: "duration",
    timing: "pad+dur",
    layer: 8,
    maxDurationMs: 10000,
    occupies: ["text", "layout"],
    suppressesPip: true,
    toAction: (anchor, args) => {
      const fadeMs = num(args, "fade", "title-card");
      return {
        anchor,
        verb: "title-card",
        text: args._target ?? "",
        // rings=off: a plain slide-style card (solid theme background, accent rule) instead of the rings
        ...(args.rings === "off" || args.rings === "false" ? { rings: false } : {}),
        // fade=<ms>: slow fade-in instead of the slide-up spring (dip out of the video into the card)
        ...(fadeMs !== undefined && fadeMs > 0 ? { fadeMs } : {}),
      };
    },
  },
  sequence: {
    positional: 1,
    planning: "duration",
    timing: "pad+dur",
    layer: 8,
    maxDurationMs: 8000,
    occupies: ["text", "layout"],
    toAction: (anchor, args) => ({
      anchor,
      verb: "sequence",
      text: args._target ?? "",
    }),
  },
  compare: {
    positional: 0,
    planning: "duration",
    timing: "pad+dur",
    layer: 8,
    maxDurationMs: 8000,
    occupies: ["text", "layout"],
    toAction: (anchor, args) => ({
      anchor,
      verb: "compare",
      left: args.left ?? "",
      right: args.right ?? "",
      title: args.title,
      "left-result": args["left-result"],
      "right-result": args["right-result"],
    }),
  },
  transition: {
    positional: 0,
    planning: "duration",
    timing: "pad+dur",
    layer: 9,
    maxDurationMs: 800,
    toAction: (anchor, args) => ({
      anchor,
      verb: "transition",
      type: (args.type ?? "iris") as "iris" | "gradient" | "dip",
      colors: args.colors,
    }),
  },
  stack: {
    positional: 1,
    planning: "duration",
    timing: "pad+dur",
    layer: 3,
    maxDurationMs: 8000,
    toAction: (anchor, args) => ({
      anchor,
      verb: "stack",
      src: args._target ?? "",
      bg: args.bg,
    }),
  },
  // A themed side card in the img's slot (icon + title + sub, or a photo with a caption): what
  // an earlier video hand-built as HTML → PNG → img. Holds a fixed 3 s like the other cards.
  "info-card": {
    positional: 0,
    planning: "duration",
    timing: "pad+dur",
    layer: 3,
    maxDurationMs: 8000,
    defaultDurationMs: 3000,
    toAction: infoCardFromArgs,
  },
  sfx: {
    positional: 1,
    planning: "start-only",
    timing: "pad",
    layer: -1,
    toAction: (anchor, args) => ({
      anchor,
      verb: "sfx",
      src: args._target ?? "",
      vol: num(args, "vol", "sfx"),
    }),
  },
  // Deck verbs: timing-only, like jump. Materialize folds them into clicks and renders the deck
  // track (src/deck/). They fire DECK_PAD_MS early unless the cue gives its own pad=.
  slide: {
    positional: 1,
    planning: "start-only",
    timing: "pad",
    defaultPadMs: DECK_PAD_MS,
    layer: -1,
    toAction: (anchor, args) => {
      // N, N:K, or by name (the slide's `name:` frontmatter, its `steps:` for the click): release, release:approve
      const [slide, click] = (args._target ?? "").split(":");
      const word = /^[A-Za-z][\w-]*$/;
      const num = /^\d+$/;
      if (!(num.test(slide) || word.test(slide)) || (click !== undefined && !(num.test(click) || word.test(click))))
        throw new Error(`slide needs N, N:K, name or name:step, got "${args._target ?? ""}"`);
      return {
        anchor,
        verb: "slide",
        ...(num.test(slide) ? { slide: Number(slide) } : { slideName: slide }),
        ...(click === undefined || num.test(click) ? { click: Number(click ?? 0) } : { stepName: click }),
        ...(args.deck ? { deck: args.deck } : {}),
        ...noSettle(args),
      };
    },
  },
  // Go to a named step on the current slide (its `steps:` frontmatter): `step approve`. Forward or back.
  step: {
    positional: 1,
    planning: "start-only",
    timing: "pad",
    defaultPadMs: DECK_PAD_MS,
    layer: -1,
    toAction: (anchor, args) => {
      const name = args._target;
      if (!name || !/^[A-Za-z][\w-]*$/.test(name)) throw new Error(`step needs a step name, got "${name ?? ""}"`);
      return { anchor, verb: "step", stepName: name, ...(args.deck ? { deck: args.deck } : {}), ...noSettle(args) };
    },
  },
  click: {
    positional: 1,
    planning: "start-only",
    timing: "pad",
    defaultPadMs: DECK_PAD_MS,
    layer: -1,
    toAction: (anchor, args) => {
      const count = args._target === undefined ? 1 : Number(args._target);
      if (!Number.isInteger(count) || count < 1)
        throw new Error(`click takes a positive count, got "${String(args._target)}"`);
      return {
        anchor,
        verb: "click",
        count,
        ...(args.deck ? { deck: args.deck } : {}),
        ...noSettle(args),
      };
    },
  },
  // Word-timed graphics from the KIT (src/graphic/materialize.ts): `graphic <id>` renders the kit's
  // graphic and plays it as an overlay (alpha), or as a shot with as=shot; `beat <name>` times one of
  // its moments to a word, `beat end` its length. Both are gone by the time flatten runs.
  graphic: {
    positional: 1,
    planning: "duration",
    timing: "pad+dur",
    layer: 4,
    maxDurationMs: 5000,
    toAction: (anchor, args) => {
      const id = args._target ?? "";
      if (!/^\S+$/.test(id)) throw new Error(`graphic needs a kit graphic id, got "${id}"`);
      if (args.as !== undefined && args.as !== "shot" && args.as !== "overlay")
        throw new Error(`graphic as= is shot or overlay, got "${args.as}"`);
      return {
        anchor,
        verb: "graphic",
        id,
        as: args.as === "shot" ? "shot" : "overlay",
        ...(args.pos ? { pos: args.pos as Position } : {}),
      };
    },
  },
  beat: {
    positional: 1,
    planning: "start-only",
    timing: "pad",
    defaultPadMs: DECK_PAD_MS,
    layer: -1,
    toAction: (anchor, args) => {
      const name = args._target ?? "";
      if (!/^\S+$/.test(name)) throw new Error(`beat needs a name, got "${name}"`);
      return { anchor, verb: "beat", name };
    },
  },
  // `sync <seconds>`: the shot above's clip moment lands on this word (src/compiler/shot-sync.ts).
  sync: {
    positional: 1,
    planning: "start-only",
    timing: "pad",
    layer: -1,
    toAction: (anchor, args) => {
      const secs = Number(args._target);
      if (args._target === undefined || Number.isNaN(secs) || secs < 0)
        throw new Error(`sync needs the clip's time in seconds, got "${args._target ?? ""}"`);
      return { anchor, verb: "sync", srcMs: Math.round(secs * 1000) };
    },
  },
  // `focus <x%> <y%>`: from this word the shot above keeps that part of its clip (src/compiler/shot-sync.ts).
  focus: {
    positional: 2,
    planning: "start-only",
    timing: "pad",
    layer: -1,
    toAction: (anchor, args) => {
      const point = (args._target ?? "").trim();
      if (!/^\d+(\.\d+)?% \d+(\.\d+)?%$/.test(point))
        throw new Error(`focus needs the point to keep as "x% y%", got "${point}"`);
      return { anchor, verb: "focus", focus: point };
    },
  },
  // pad= moves the pop; its length is the planner's (maxDurationMs), so dur= is refused.
  jump: {
    positional: 0,
    planning: "duration",
    timing: "pad",
    layer: -1,
    maxDurationMs: 500,
    toAction: (anchor, args) => ({
      anchor,
      verb: "jump",
      amount: num(args, "amount", "jump"),
    }),
  },
  "jump-hold": {
    positional: 0,
    planning: "duration",
    timing: "pad+dur",
    layer: -1,
    maxDurationMs: 2000,
    toAction: (anchor, args) => ({
      anchor,
      verb: "jump-hold",
      amount: num(args, "amount", "jump-hold"),
    }),
  },
  list: {
    positional: 2,
    planning: "start-only",
    timing: "pad",
    layer: -1,
    toAction: (anchor, args) => {
      let raw = args._target ?? "";
      const reveal = /\breveal$/.test(raw);
      if (reveal) raw = raw.replace(/\s*\breveal$/, "").trim();
      const m = LEADING_EMOJI_RE.exec(raw);
      const text = m ? raw.slice(m[0].length) : raw;
      const icon = m ? m[1] : undefined;
      return { anchor, verb: "list", text, icon, ...(reveal ? { reveal: true } : {}) };
    },
  },
  "list-section-intro": {
    positional: 1,
    planning: "start-only",
    timing: "pad",
    layer: -1,
    suppressesPip: true,
    toAction: (anchor, args) => ({
      anchor,
      verb: "list-section-intro",
      title: args._target ?? "",
    }),
  },
  definition: {
    positional: 1,
    planning: "start-only",
    timing: "pad",
    layer: -1,
    component: "definition-run",
    toAction: (anchor, args) => ({
      anchor,
      verb: "definition",
      heading: args._target,
      source: args.source,
      // text="…": fixed body instead of the spoken words (see DefinitionAction.text)
      text: args.text,
    }),
  },
  gauge: {
    positional: 0,
    planning: "start-only",
    timing: "pad",
    layer: -1,
    component: "gauge-run",
    toAction: (anchor) => ({
      anchor,
      verb: "gauge",
    }),
  },
  LIST: {
    positional: 1,
    planning: "start-only",
    timing: "pad",
    layer: -1,
    component: "list-panel",
    occupies: ["text", "layout"],
    toAction: (anchor, args) => {
      const title = args._target ?? "List";
      const side = args.side as ListSide | undefined;
      const size = (args.size as ListSize | undefined) ?? "compact";
      const rawStyle = args.style;
      const style = rawStyle ? (LIST_STYLE_ALIASES[rawStyle] ?? (rawStyle as ListStyle)) : undefined;
      const layout = args.layout as ListLayout | undefined;
      const active = args.active;
      // pad= moves the panel (groups.ts takes the earlier of it and the first item's lead)
      return { anchor, verb: "LIST", title, side, size, style, layout, active };
    },
  },

  // A badge marks its anchor word in the captions; it has no time of its own to shift.
  badge: {
    positional: 1,
    planning: "start-only",
    timing: "none",
    layer: -1,
    toAction: (anchor, args) => ({
      anchor,
      verb: "badge",
      src: args._target ?? "",
    }),
  },

  // --- Persistent verbs (directive behavior: state accumulates until overridden) ---
  // As anchored cues they take pad= like the block directive does (`> active main pad=-0.2`).
  camera: {
    positional: 1,
    planning: "start-only",
    timing: "pad",
    layer: -1,
    persistent: true,
    occupies: ["layout"],
    toAction: (anchor, args) => {
      // pad= puts a punch-in on the exact frame of a cut between words
      const zoom = num(args, "zoom", "camera");
      const amount = num(args, "amount", "camera");
      const period = num(args, "period", "camera");
      const breathe = args.breathe;
      if (breathe != null && breathe !== "on" && breathe !== "off") {
        throw new Error(`camera breathe= needs on or off, got "${breathe}"`);
      }
      // `camera push` is `camera slowZoom breathe=off` at 6% (docs/parallax.md)
      const push = args._target === "push";
      const depth = parseDepthMove((k) => args[k]);
      return {
        anchor,
        verb: "camera",
        preset: push ? "slowZoom" : (args._target ?? "static"),
        ...(zoom != null ? { zoom } : {}),
        ...(args.origin != null ? { origin: args.origin } : {}),
        ...(amount != null ? { amount } : push ? { amount: PUSH_AMOUNT } : {}),
        ...(push ? { breathe: false } : breathe != null ? { breathe: breathe === "on" } : {}),
        ...(period != null ? { period } : {}),
        ...(depth ? { depth } : {}),
      };
    },
  },
  active: {
    positional: 1,
    planning: "start-only",
    timing: "pad",
    layer: -1,
    persistent: true,
    occupies: ["layout"],
    toAction: (anchor, args) => ({ anchor, verb: "active", ...activeFromArgs(args) }),
  },
  switch: {
    positional: 2,
    planning: "start-only",
    timing: "pad",
    layer: -1,
    persistent: true,
    toAction: (anchor, args) => ({ anchor, verb: "switch", ...switchFromArgs(args) }),
  },
  captions: {
    positional: 1,
    planning: "start-only",
    timing: "pad",
    layer: -1,
    persistent: true,
    toAction: (anchor, args) => ({
      anchor,
      verb: "captions",
      state: args._target ?? "on",
    }),
  },
  captionStyle: {
    positional: 1,
    planning: "start-only",
    timing: "pad",
    layer: -1,
    persistent: true,
    toAction: (anchor, args) => ({
      anchor,
      verb: "captionStyle",
      style: args._target ?? "tiktok",
      ...definedOnly({
        y: num(args, "y", "caption-style"),
        font: num(args, "font", "caption-style"),
        width: num(args, "width", "caption-style"),
        combine: num(args, "combine", "caption-style"),
        pos: captionPos(args.pos),
        plate: captionPlate(args.plate),
        keywords: captionKeywords(args.keywords),
        pop: onOff(args.pop, "caption-style pop="),
      }),
    }),
  },
  theme: {
    positional: 1,
    planning: "start-only",
    timing: "pad",
    layer: -1,
    persistent: true,
    toAction: (anchor, args) => ({
      anchor,
      verb: "theme",
      name: args._target ?? "",
    }),
  },
  logo: {
    positional: 1,
    planning: "start-only",
    timing: "pad",
    layer: -1,
    persistent: true,
    toAction: (anchor, args) => ({
      anchor,
      verb: "logo",
      src: args._target ?? "",
    }),
  },
};

// Stat counters, title cards and lower thirds (docs/titles-stats.md, ./verbs-titles.ts). Native engine only; their
// own layers, above editorial type and the cards, so a title family entry never renames another verb's layer.
Object.assign(VERB_REGISTRY, {
  stat: {
    positional: 1,
    planning: "duration",
    timing: "pad+dur",
    layer: 10,
    maxDurationMs: 6000,
    defaultDurationMs: 3000,
    toAction: statFromArgs,
  },
  tag: {
    positional: 1,
    planning: "duration",
    timing: "pad+dur",
    layer: 10,
    maxDurationMs: 6000,
    defaultDurationMs: 3500,
    toAction: tagFromArgs,
  },
  // reached as `title "…" style=…` (the alias below); a title without style= is still the text pill
  "title-style": {
    positional: 1,
    planning: "duration",
    timing: "pad+dur",
    layer: 11,
    maxDurationMs: 6000,
    defaultDurationMs: 3000,
    occupies: ["text"],
    toAction: titleStyleFromArgs,
  },
} satisfies Record<string, VerbDef>);

/** Reverse lookup: component name → verb key, derived from VerbDef.component fields. */
export const COMPONENT_TO_VERB: Record<string, string> = Object.fromEntries(
  Object.entries(VERB_REGISTRY)
    .filter(([, def]) => def.component)
    .map(([verb, def]) => [def.component!, verb]),
);

/**
 * Verb aliases: rewrite one verb to another with default args and side effects.
 * Rules are tried in order; first match wins. If no rule matches, the verb passes through unchanged.
 */
const VERB_ALIASES: Record<string, VerbAlias[]> = {
  fullscreen: [
    {
      target: "shot",
      matchTarget: /\.(mp4|mov|webm)$/i,
      defaults: { pos: "full" },
      directives: { captions: "off" },
    },
    {
      target: "img",
      defaults: { pos: "full" },
      directives: { captions: "off" },
    },
  ],
  card: [
    {
      target: "img",
      defaults: { pos: "center", anim: "slide-down" },
    },
  ],
  // the typed-title family (docs/titles-stats.md): `title "…" style=chapter|terminal|stamp|later`
  title: [{ target: "title-style", whenArgs: ["style"] }],
  "lower-third": [
    // the native lower third: `lower-third name="…" role="…"` is `tag style=name`
    { target: "tag", whenArgs: ["role"] },
    {
      target: "name-card",
      whenArgs: ["name", "title"],
    },
  ],
};

/** Verbs whose positional target is a media file (a folder, for `stack`). */
const MEDIA_VERBS = new Set(["shot", "img", "overlay", "stack", "sfx", "badge", "logo", "photo-card", "screenshot"]);

/** Whether a cue's first argument names media: a media verb, or an alias (`card`, `fullscreen`) of only media verbs. */
export function takesMedia(verb: string): boolean {
  if (MEDIA_VERBS.has(verb)) return true;
  const rules = VERB_ALIASES[verb];
  return !!rules && rules.every((r) => MEDIA_VERBS.has(r.target));
}

/** Cue arguments that name media whatever the verb (`name-card logo=…`, `info-card photo=…`); `none` is not a file. */
export const MEDIA_ARGS = ["logo", "photo", "matte", "plate"];

/** Apply verb aliases: rewrite verb + args + directives. Returns null if no alias matched. */
export function applyVerbAlias(
  verb: string,
  args: Args,
): { verb: string; args: Args; directives?: Record<string, string> } | null {
  const rules = VERB_ALIASES[verb];
  if (!rules) return null;

  for (const rule of rules) {
    if (rule.matchTarget) {
      const target = args._target;
      if (!target || !rule.matchTarget.test(target)) continue;
    }
    if (rule.whenArgs) {
      if (!rule.whenArgs.some((k) => args[k] != null)) continue;
    }
    // Merge defaults with input args (input args take precedence) into a new object
    const mergedArgs = rule.defaults ? { ...rule.defaults, ...args } : args;
    return { verb: rule.target, args: mergedArgs, directives: rule.directives };
  }

  return null;
}

/**
 * The positional arguments a cue has beyond what its verb takes, as one string (`> [1]: sfx riser builds up` →
 * `builds up`), or undefined when there are none. A cue line has no trailing comment: text after the arguments was
 * being read as content (`type`, `stat`), a file name (`sfx`) or nothing at all (`camera`), so the parser refuses
 * it (src/compiler/parse.ts). An alias counts as the verb it resolves to; an unknown verb is left to the compiler's
 * own error.
 */
export function strayCueText(verb: string, rawArgs: string): string | undefined {
  // an alias counts as the verb it stands for with these arguments (`title … style=` is title-style, a plain
  // `title` is title), as the compiler resolves it (src/compiler/resolve.ts)
  const def = VERB_REGISTRY[applyVerbAlias(verb, parseCueArgs(rawArgs))?.verb ?? verbKey(verb)];
  if (!def) return undefined;
  const allowed = def.positional;
  const parts = rawArgs.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
  const positional = parts.filter((p) => !/^([\w-]+)=(.+)$/.test(p));
  return positional.length > allowed ? positional.slice(allowed).join(" ") : undefined;
}
