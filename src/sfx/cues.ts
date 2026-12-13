// Sound cues from graphic events (docs/sfx.md). Pure: a planned composition and the deck cues in, a list of sounds
// with their times out. The mixer (mix.ts) turns the list into one sound file.
//
// Each graphic event the planner placed maps to a default sound, timed against what the picture does:
//   type          none: text coming in is silent unless the block's own `sfx=` asks. With `sfx=auto`: the first
//                 word gets a short whoosh peaking as it lands, each later line a tick on its first word, a big
//                 (hero) line a pop on its first word
//   punch-in      a cut to a tighter camera (`camera static zoom=`), or a `jump`: a low hit
//   cutaways      shot, img, overlay, stack: a whoosh peaking on the entrance; a picture-in-picture: a low pop
//   cards         chart, graphic, gauge-run, speedometer: a short whoosh; badge, logo, confetti, collage: a pop;
//                 a mark: a click; any graphic not in the table: a short whoosh
//   words         none: on-screen words (title, name-card, lower-third, stat, tag, …) are silent, as subtitles are,
//                 unless the block's own `sfx=` asks (`auto`: a short whoosh, a pop for a tag)
//   transitions   a switch between recordings that is not a cut, a `transition`: a swipe
//   deck          a slide change: a whoosh; a click or step: none (it mostly reveals text), a click with `sfx=auto`
// A cue's `sfx=` overrides: `off` silences the block, a library name plays that sound instead, `auto` turns the
// defaults on for that block when the project has them off (and, on a `type` block, at all).
import type { Composition, LayerEntry } from "../types/composition";

/** Sounds no closer than this (between the instants they hit): the brief's 150 ms, so two never smear into one. */
export const MIN_GAP_MS = 150;
/** A whoosh or swipe and any other hit: this far apart, so the hit does not land inside the whoosh's noise. */
export const SUSTAINED_GAP_MS = 250;
/** At most this many defaults in any DENSITY_WINDOW_MS: the reference videos run 3–4 hits in 5 s near graphics. */
export const MAX_PER_WINDOW = 4;
export const DENSITY_WINDOW_MS = 5000;
/** A transient lands this far ahead of the picture: the editor's habit of a sound 1–2 frames early. */
export const LEAD_FRAMES = 1;
/** Pitch variation per hit, in semitones either way, and level variation in dB either way. */
export const PITCH_JITTER_ST = 1;
export const LEVEL_JITTER_DB = 1.5;

/** A cue's `sfx=`: `auto`, `off`, or a library sound's name. */
export type SfxSetting = string;

export interface Cue {
  /** The instant in the picture the sound belongs to (composition ms) */
  atMs: number;
  sound: string;
  /** What made it, for the report: `type`, `type-hero`, `punch-in`, `slide`, `sfx` (an explicit cue), … */
  kind: string;
  source: "auto" | "explicit";
  /** `onset`: the sound's transient lands LEAD_FRAMES before atMs; `peak`: its loudest moment lands on atMs */
  align: "onset" | "peak";
  /** level against the project's sfx level, before the per-hit variation */
  trimDb: number;
}

export interface PlacedCue extends Cue {
  /** when the file starts playing */
  startMs: number;
  /** when it is heard: start + the sound's peak (what MIN_GAP_MS is measured between) */
  hitMs: number;
  /** playback rate (varispeed: pitch and length together) */
  rate: number;
  /** the per-hit level variation, dB */
  jitterDb: number;
  /** how far it was turned down to clear the speech around it (mix.ts SPEECH_CLEARANCE_DB), dB, ≤ 0 */
  clearDb?: number;
}

/** Sounds the library has; a cue naming any other is an error the caller reports. */
export interface SoundInfo {
  peakMs: number;
}

const PRIORITY: Record<string, number> = {
  hit: 6,
  pop: 5,
  "pop-low": 5,
  ding: 5,
  riser: 5,
  whoosh: 4,
  "whoosh-long": 4,
  "whoosh-short": 4,
  swipe: 4,
  click: 3,
};
const TRIM: Record<string, number> = { "tick-1": -5, "tick-2": -5, "tick-3": -5, click: -3, "whoosh-long": -2 };
const TICKS = ["tick-1", "tick-2", "tick-3"];

/** What a graphic is, for its default sound. Each kind has one sound (KIND_SOUND). */
type CardKind = "cutaway" | "card" | "pop" | "pip" | "mark" | "switch";

const KIND_SOUND: Record<CardKind, string> = {
  cutaway: "whoosh",
  card: "whoosh-short",
  pop: "pop",
  pip: "pop-low",
  mark: "click",
  switch: "swipe",
};

/**
 * The graphics by kind. Names only, no imports: some are components of other feature branches (photo cards,
 * collages, callouts, titles and stats, charts), listed here so they sound when they land.
 */
const CARD_KIND: Record<string, CardKind> = {
  shot: "cutaway",
  img: "cutaway",
  overlay: "cutaway",
  stack: "cutaway",
  sequence: "cutaway",
  compare: "cutaway",
  "photo-card": "cutaway",
  screenshot: "cutaway",
  graphic: "card",
  title: "card",
  "title-card": "card",
  "title-style": "card",
  "name-card": "card",
  "lower-third": "card",
  "info-card": "card",
  "list-panel": "card",
  "list-section-intro": "cutaway",
  "definition-run": "card",
  "gauge-run": "card",
  speedometer: "card",
  stat: "card",
  chart: "card",
  badge: "pop",
  logo: "pop",
  confetti: "pop",
  collage: "pop",
  tag: "pop",
  pip: "pip",
  mark: "mark",
  transition: "switch",
};

/**
 * What is not a graphic entrance: the recording, its sound, captions, mattes, the deck (deckCues) and type
 * (typeCues). Any other component, one this table has never heard of included, enters over the picture like a card.
 */
const NOT_A_CARD = new Set(["video", "audio", "caption", "mask", "deck-over", "type"]);

/**
 * On-screen words: silent by default, the way subtitles are. A block's own `sfx=auto` gives it its kind's sound
 * (CARD_KIND), `sfx=<name>` that sound.
 */
const ON_SCREEN_WORDS = new Set([
  "title",
  "title-card",
  "title-style",
  "name-card",
  "lower-third",
  "info-card",
  "list-panel",
  "list-section-intro",
  "definition-run",
  "stat",
  "tag",
]);

/** A component's default sound, or none. `asked`: the block's own `sfx=auto`, which on-screen words need. */
export function cardSound(component: string, asked = false): string | undefined {
  if (NOT_A_CARD.has(component)) return undefined;
  if (ON_SCREEN_WORDS.has(component) && !asked) return undefined;
  return KIND_SOUND[CARD_KIND[component] ?? "card"];
}
/** where in a card's entrance its whoosh peaks: most entrances run 0.2–0.4 s */
const CARD_PEAK_MS = 120;

interface Ctx {
  defaultOn: boolean;
  out: Cue[];
  tick: number;
}

function setting(props: Record<string, unknown> | undefined): SfxSetting | undefined {
  const v = props?.sfx;
  return typeof v === "string" ? v : undefined;
}

/** Whether this entry gets its default sounds, a named sound instead, or none. */
function decide(ctx: Ctx, s: SfxSetting | undefined): "auto" | "off" | { name: string } {
  if (s === "off") return "off";
  if (s === "auto") return "auto";
  if (s) return { name: s };
  return ctx.defaultOn ? "auto" : "off";
}

function push(ctx: Ctx, c: Omit<Cue, "source" | "trimDb"> & { trimDb?: number }): void {
  ctx.out.push({ source: "auto", trimDb: TRIM[c.sound] ?? 0, ...c });
}

function typeCues(ctx: Ctx, e: LayerEntry, fps: number): void {
  const p = e.props as {
    lines?: { startMs: number; words?: { startMs: number }[] }[];
    hero?: number[];
    sfx?: string;
  };
  // text coming in makes no sound by default, `sfx: auto` or not: only the block's own sfx=auto or sfx=<name>
  const own = setting(p);
  if (own === undefined) return;
  const how = decide(ctx, own);
  if (how === "off" || !p.lines?.length) return;
  const frame = 1000 / fps;
  // each word (or line) enters on its spoken word, a frame early (docs/editorial-type.md)
  const appear = (ms: number) => Math.max(e.startMs, ms - frame);
  if (typeof how === "object") {
    push(ctx, { atMs: appear(p.lines[0].startMs), sound: how.name, kind: "type", align: "onset" });
    return;
  }
  const hero = new Set(p.hero ?? []);
  p.lines.forEach((line, i) => {
    const words = line.words?.length ? line.words : [{ startMs: line.startMs }];
    if (hero.has(i)) {
      // the big line lands with one pop, not a pop or tick per word: that was twice the reference videos' density
      push(ctx, { atMs: appear(words[0].startMs), sound: "pop", kind: "type-hero", align: "onset" });
    } else if (i === 0) {
      // the whoosh peaks a little into the word's rise, so it starts a few frames before the word shows
      push(ctx, { atMs: appear(words[0].startMs) + 60, sound: "whoosh-short", kind: "type", align: "peak" });
    } else {
      push(ctx, {
        atMs: appear(words[0].startMs),
        sound: TICKS[ctx.tick++ % TICKS.length],
        kind: "type-line",
        align: "onset",
      });
    }
  });
}

/** How far in the camera is at the end of a video entry, and at its start. */
function zoomOf(e: LayerEntry): { start: number; end: number } {
  const cam = (e.props as { camera?: { preset?: string; zoom?: number; amount?: number } }).camera;
  const z = cam?.zoom ?? 1;
  if (cam?.preset === "slowZoom") return { start: z, end: z * (1 + (cam.amount ?? 0)) };
  return { start: z, end: z };
}

function videoCues(ctx: Ctx, entries: LayerEntry[]): void {
  const prevBySrc = new Map<string, LayerEntry>();
  const jumps = new Set<number>();
  for (const e of entries) {
    if (e.component !== "video") continue;
    const p = e.props as {
      src: string;
      camera?: { sfx?: string };
      enter?: unknown;
      zoomSegments?: { type: string; startMs: number }[];
    };
    const how = decide(ctx, setting(p.camera));
    const prev = prevBySrc.get(p.src);
    prevBySrc.set(p.src, e);
    if (p.enter && how !== "off") {
      // a switch that is not a cut: the transition is centred on the entry's start
      push(ctx, {
        atMs: e.startMs,
        sound: typeof how === "object" ? how.name : "swipe",
        kind: "switch",
        align: "peak",
      });
    }
    if (prev && how !== "off" && Math.abs(prev.endMs - e.startMs) < 1 && zoomOf(e).start > zoomOf(prev).end + 0.05) {
      const sound = typeof how === "object" ? how.name : "hit";
      push(ctx, { atMs: e.startMs, sound, kind: "punch-in", align: "onset" });
    }
    for (const z of p.zoomSegments ?? []) {
      if (z.type !== "jump" || jumps.has(z.startMs) || z.startMs < e.startMs || z.startMs >= e.endMs) continue;
      jumps.add(z.startMs);
      if (how === "off") continue;
      push(ctx, {
        atMs: z.startMs,
        sound: typeof how === "object" ? how.name : "hit",
        kind: "jump",
        align: "onset",
        trimDb: -2,
      });
    }
  }
}

function cardCues(ctx: Ctx, e: LayerEntry): void {
  const own = setting(e.props as Record<string, unknown>);
  const how = decide(ctx, own);
  if (how === "off") return;
  // a block's own `sfx=<name>` plays on any component, one with no default included
  const name = typeof how === "object" ? how.name : cardSound(e.component, own === "auto");
  if (!name) return;
  const peak = name.startsWith("whoosh") || name === "swipe";
  push(ctx, {
    atMs: e.startMs + (peak ? CARD_PEAK_MS : 0),
    sound: name,
    kind: e.component,
    align: peak ? "peak" : "onset",
  });
}

/** A deck cue as the timeline has it: when it fires (its pad applied) and its own `sfx=`. */
export interface DeckCue {
  verb: string;
  startMs: number;
  sfx?: string;
}

function deckCues(ctx: Ctx, cues: DeckCue[]): void {
  for (const c of cues) {
    if (c.verb !== "slide" && c.verb !== "click" && c.verb !== "step") continue;
    // a click or step mostly reveals text, and the cue cannot say whether it does: silent unless it asks
    if (c.verb !== "slide" && c.sfx === undefined) continue;
    const how = decide(ctx, c.sfx);
    if (how === "off") continue;
    const slide = c.verb === "slide";
    const name = typeof how === "object" ? how.name : slide ? "whoosh" : "click";
    push(ctx, {
      atMs: c.startMs + (slide ? CARD_PEAK_MS : 0),
      sound: name,
      kind: c.verb,
      align: name.startsWith("whoosh") ? "peak" : "onset",
    });
  }
}

/**
 * Every graphic event's sound: the defaults where the project (`sfx: auto`) or the block (`sfx=auto`) has them on,
 * a block's named sound wherever it names one.
 */
export function graphicCues(
  composition: Composition,
  opts: { defaultOn: boolean; deck?: DeckCue[]; fps?: number },
): Cue[] {
  const ctx: Ctx = { defaultOn: opts.defaultOn, out: [], tick: 0 };
  const fps = opts.fps ?? 30;
  for (const layer of composition.layers) {
    const entries = [...layer.entries].sort((a, b) => a.startMs - b.startMs);
    if (entries.some((e) => e.component === "video")) videoCues(ctx, entries);
    for (const e of entries) {
      if (e.component === "type") typeCues(ctx, e, fps);
      // the recording's own sounds (punch-ins, switches) are videoCues'
      else if (e.component !== "video") cardCues(ctx, e);
    }
  }
  deckCues(ctx, opts.deck ?? []);
  return ctx.out.sort((a, b) => a.atMs - b.atMs);
}

/** A whoosh or swipe is noise spread over a few hundred ms: another hit inside it smears into it. */
const sustained = (sound: string | undefined) => !!sound && (sound.startsWith("whoosh") || sound === "swipe");

/** Whether one more hit at `t` would put more than MAX_PER_WINDOW sounds in some DENSITY_WINDOW_MS. */
function crowded(placed: PlacedCue[], t: number): boolean {
  const hits = [...placed.map((k) => k.hitMs), t].filter((h) => Math.abs(h - t) < DENSITY_WINDOW_MS);
  return hits.some(
    (from) => from <= t && hits.filter((h) => h >= from && h < from + DENSITY_WINDOW_MS).length > MAX_PER_WINDOW,
  );
}

/** A small deterministic generator (mulberry32) seeded from a string: the same cue varies the same way each time. */
function rng(seed: string): () => number {
  let h = 1779033703 ^ seed.length;
  for (let i = 0; i < seed.length; i++) {
    h = Math.imul(h ^ seed.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Place the cues: each one's start from its alignment, a small seeded pitch and level variation, then thin them so
 * no two are heard closer than MIN_GAP_MS (SUSTAINED_GAP_MS when either is a whoosh or swipe) and no
 * DENSITY_WINDOW_MS holds more than MAX_PER_WINDOW. An explicit cue always stays; between two defaults the more prominent
 * sound stays (a hit over a whoosh over a click over a tick), then the earlier. `reservedMs`: sounds played
 * outside the bus (a project's own sound files), which a default keeps clear of too.
 */
export function placeCues(
  cues: Cue[],
  sounds: Map<string, SoundInfo>,
  opts: { fps?: number; durationMs: number; reservedMs?: number[] },
): { placed: PlacedCue[]; dropped: PlacedCue[] } {
  const lead = (LEAD_FRAMES * 1000) / (opts.fps ?? 30);
  const all: PlacedCue[] = [];
  for (const c of cues) {
    const s = sounds.get(c.sound);
    if (!s) continue;
    const r = rng(`${c.sound}:${Math.round(c.atMs)}`);
    const rate = 2 ** (((r() * 2 - 1) * PITCH_JITTER_ST) / 12);
    const jitterDb = (r() * 2 - 1) * LEVEL_JITTER_DB;
    const peak = s.peakMs / rate;
    const hitMs = c.align === "peak" ? c.atMs : c.atMs - lead;
    const startMs = Math.max(0, hitMs - peak);
    if (startMs >= opts.durationMs) continue;
    all.push({ ...c, startMs, hitMs: startMs + peak, rate, jitterDb });
  }
  const rank = (c: PlacedCue) => (c.source === "explicit" ? 100 : (PRIORITY[c.sound] ?? 1));
  const order = [...all].sort((a, b) => rank(b) - rank(a) || a.hitMs - b.hitMs);
  const placed: PlacedCue[] = [];
  const dropped: PlacedCue[] = [];
  const reserved = opts.reservedMs ?? [];
  for (const c of order) {
    const near = (k: { hitMs: number; sound?: string }) =>
      Math.abs(k.hitMs - c.hitMs) < (sustained(c.sound) || sustained(k.sound) ? SUSTAINED_GAP_MS : MIN_GAP_MS);
    const clash =
      c.source !== "explicit" &&
      (placed.some(near) || reserved.some((t) => near({ hitMs: t })) || crowded(placed, c.hitMs));
    (clash ? dropped : placed).push(c);
  }
  const byTime = (a: PlacedCue, b: PlacedCue) => a.hitMs - b.hitMs;
  return { placed: placed.sort(byTime), dropped: dropped.sort(byTime) };
}
