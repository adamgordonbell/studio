// The verbs of stat counters, title cards and lower thirds (docs/titles-stats.md): `stat`, `title … style=` and
// `tag`, from a cue's arguments to an action. The registry (./verb-registry.ts) holds their timing and layer.
import type { AnchorRef } from "./types/timeline";
import type { StatAction, StatNumber, TagAction, TitleSide, TitleStyle, TitleStyleAction } from "./types/titles";

type Args = Partial<Record<string, string>>;

function pick<T extends string>(args: Args, key: string, allowed: readonly T[], verb: string): T | undefined {
  const v = args[key];
  if (v === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(v))
    throw new Error(`${verb} ${key}= takes ${allowed.join(" | ")}, got "${v}"`);
  return v as T;
}

function seconds(args: Args, key: string, verb: string): number | undefined {
  const raw = args[key];
  if (raw === undefined) return undefined;
  const n = raw.trim() === "" ? NaN : Number(raw.replace(/s$/, ""));
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${verb} ${key}= needs seconds, got "${raw}"`);
  return n;
}

const SIDES = ["auto", "left", "right"] as const;
/** `side=left|right`, or the freer side (`side=auto`, or none): undefined. */
const sideOf = (args: Args, verb: string): TitleSide | undefined => {
  const s = pick(args, "side", SIDES, verb);
  return s === "auto" ? undefined : s;
};

/** The lines of a quoted target, ` / ` between them (spaces round it, so a path or a URL keeps its slashes). */
const linesOf = (target: string | undefined): string[] =>
  (target ?? "")
    .split(/\s+\/\s+/)
    .map((l) => l.trim())
    .filter(Boolean);

/** Keys a verb knows: anything else on the cue is an error, not a silent drop. */
function only(args: Args, verb: string, keys: string[]): void {
  const known = new Set(["_target", "pad", "dur", ...keys]);
  const extra = Object.keys(args).filter((k) => !known.has(k));
  if (extra.length) throw new Error(`${verb} takes no ${extra.map((k) => `${k}=`).join(", ")} (docs/titles-stats.md)`);
}

/**
 * `"3.2x"`, `"$1.2M"`, `"12,400"`, `"99.9%"`, `"~40 ms"` → the number and what goes round it. The number is the
 * first run of digits (with its commas and decimal point); everything before it is the prefix, after it the suffix.
 */
export function parseStatNumber(written: string): StatNumber {
  const m = /^(.*?)(-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)(.*)$/.exec(written.trim());
  if (!m) throw new Error(`stat needs a number in quotes ("3.2x", "$1.2M", "99%"), got "${written}"`);
  const [, prefix, num, suffix] = m;
  if (/\d/.test(suffix)) throw new Error(`stat takes one number, got "${written}"`);
  const plain = num.replace(/,/g, "");
  const dot = plain.indexOf(".");
  return {
    prefix,
    suffix,
    to: Number(plain),
    decimals: dot < 0 ? 0 : plain.length - dot - 1,
    commas: num.includes(","),
  };
}

/** `stat "3.2x" label="faster deploys" from=0 count=1.2 side=left accent=#FFC940`. */
export function statFromArgs(anchor: AnchorRef, args: Args): StatAction {
  only(args, "stat", ["label", "from", "count", "side", "accent", "color"]);
  const number = parseStatNumber(args._target ?? "");
  let from = 0;
  if (args.from !== undefined) {
    from = Number(args.from.replace(/,/g, "").replace(/^[^\d-]+|[^\d]+$/g, ""));
    if (!Number.isFinite(from)) throw new Error(`stat from= needs a number, got "${args.from}"`);
  }
  return {
    anchor,
    verb: "stat",
    number,
    from,
    ...defined({
      label: args.label,
      count: seconds(args, "count", "stat"),
      side: sideOf(args, "stat"),
      accent: args.accent,
      color: args.color,
    }),
  };
}

const TITLE_STYLES: readonly TitleStyle[] = ["chapter", "terminal", "stamp", "later"];

/** `title "Chapter 2: The Migration" style=chapter` (and terminal, stamp, later). */
export function titleStyleFromArgs(anchor: AnchorRef, args: Args): TitleStyleAction {
  const style = pick(args, "style", TITLE_STYLES, "title");
  if (!style) throw new Error(`title style= takes ${TITLE_STYLES.join(" | ")}`);
  only(args, `title style=${style}`, ["style", "bg", "panel", "side", "accent", "color"]);
  const lines = linesOf(args._target);
  if (!lines.length) throw new Error(`title style=${style} needs its text in quotes`);
  if (lines.length > (style === "terminal" ? 4 : 2))
    throw new Error(`title style=${style} takes at most ${style === "terminal" ? 4 : 2} lines, got ${lines.length}`);
  if (args.panel !== undefined && style !== "terminal") throw new Error(`title panel= is for style=terminal`);
  if (args.bg !== undefined && style !== "chapter" && style !== "later")
    throw new Error(`title bg= is for style=chapter and style=later`);
  return {
    anchor,
    verb: "title-style",
    style,
    lines,
    ...defined({
      bg: pick(args, "bg", ["card", "over"] as const, "title"),
      panel: args.panel === undefined ? undefined : pick(args, "panel", ["on", "off"] as const, "title") === "on",
      side: sideOf(args, "title"),
      accent: args.accent,
      color: args.color,
    }),
  };
}

/**
 * `tag "KubeCon NA 2026"`, `tag "Catalyst / Core contributor"` (a stack of chips), and the lower third:
 * `tag "Adam Gordon Bell / Developer Advocate" style=name`, or `tag name="…" role="…"` (also reached as
 * `lower-third name="…" role="…"`).
 */
export function tagFromArgs(anchor: AnchorRef, args: Args): TagAction {
  only(args, "tag", ["style", "name", "role", "side", "tone", "look", "font", "accent"]);
  const named = args.name !== undefined || args.role !== undefined;
  const style = pick(args, "style", ["chip", "name"] as const, "tag") ?? (named ? "name" : "chip");
  const lines = named ? [args.name ?? "", args.role ?? ""].filter(Boolean) : linesOf(args._target);
  if (named && args._target) throw new Error(`tag takes its text in quotes or as name=/role=, not both`);
  if (!lines.length) throw new Error(`tag needs its text in quotes ("KubeCon NA 2026") or name=/role=`);
  if (style === "name" && lines.length > 2)
    throw new Error(`tag style=name takes a name and a role, got ${lines.length} lines`);
  if (style === "chip" && lines.length > 4) throw new Error(`tag takes at most 4 chips, got ${lines.length}`);
  const font = pick(args, "font", ["serif"] as const, "tag");
  if (font && style === "name") throw new Error(`tag font= is for chips, not the lower third (style=name)`);
  return {
    anchor,
    verb: "tag",
    style,
    lines,
    ...defined({
      side: sideOf(args, "tag"),
      tone: pick(args, "tone", ["light", "dark"] as const, "tag"),
      look: pick(args, "look", ["edge", "pill", "bare"] as const, "tag"),
      font,
      accent: args.accent,
    }),
  };
}

function defined<T extends Record<string, unknown>>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}
