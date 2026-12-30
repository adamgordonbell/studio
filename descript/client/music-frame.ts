// client/music-frame.ts — Music mode's canvas as data: the whole episode small, then the speech as one slim lane of
// words, then the music under it; what is under the pointer; and how far a drag takes a thing.
//
// In: the words, clips and beds (composition time), the camera, the size, what is held. Out: boxes in CSS px, a
// target for a place, a time or a level for a drag. Must not know: the canvas, mouse events, the store, or how an
// edit is made.
import { asComp, plus, type CompT, type PlayDur } from "../lib/clock-types.js";
import { bedLine, decibels, landingOf, mainLevel, type MusicBed, type MusicLayer } from "../lib/fst/music-view.js";
import { lengthRange } from "../lib/fst/music-edits.js";
import { clipShift, type HeardWord, type VoiceClip } from "../lib/fst/voice-lane.js";

/** px a second, and the time at the left edge */
export interface Camera { pxps: number; left: number }
export const MIN_PXPS = 2, MAX_PXPS = 800;

/** What a press has hold of, and how far it has gone. */
export type Held =
  | { on: "bed"; bed: MusicBed; by: PlayDur; snap: Snap | null }
  | { on: "level"; bed: MusicBed; by: number }
  /** `after`: the bed as it would be; `why`: it can go no further */
  | { on: "length"; bed: MusicBed; edge: "start" | "end"; by: PlayDur; after: MusicBed; why?: string }
  | { on: "clip"; clip: VoiceClip; by: PlayDur; grid: readonly GridLine[]; snap: Snap | null; goes: MusicBed | null };

export interface Snap { at: CompT; says: string }

export interface FrameInput {
  cam: Camera;
  size: { w: number; h: number };
  words: readonly HeardWord[];
  clips: readonly VoiceClip[];
  beds: readonly MusicBed[];
  /** the last word's end, and where playback ends */
  total: CompT;
  end: CompT;
  head: CompT;
  held: Held | null;
  measure: (text: string) => number;
}

// ─── Heights, CSS px ───────────────────────────────────────────────────────
export const OVERVIEW_H = 44, RULER_H = 22, WAVE_H = 58, TEXT_ROW = 19, TEXT_ROWS = 3, LANE_GAP = 8;
const VOICE_Y = OVERVIEW_H + RULER_H, VOICE_H = WAVE_H + TEXT_ROW * TEXT_ROWS + 10, MUSIC_Y = VOICE_Y + VOICE_H + LANE_GAP;
/** a bed's name and level stand over its sound */
const HEAD_H = 22;
/** px — how far off an edge or the volume line a press still takes it */
export const EDGE_PX = 16, LINE_PX = 11;

// ─── Bars and lines ────────────────────────────────────────────────────────

export interface GridLine { t: CompT; bar: boolean }
const BEATS = 4;

/** The bars and beats of a bed, from its start to where it lands. None where nothing says how long a bar is; where
 *  only the length of a pass is known, a line for each pass. */
export function gridOf(bed: MusicBed): GridLine[] {
  const { from, to, step, restart } = bed.loop, out: GridLine[] = [];
  if (!step) return out;
  const land = landingOf(bed), beats = step.of === "bar" ? BEATS : 1, beat = step.seconds / beats;
  const add = (l: MusicLayer, phase: number, until: number): void => {
    for (let k = Math.ceil(phase / beat - 1e-3); ; k++) {
      const t = plus(l.start, (k * beat - phase) / l.speed);
      if (t > until - 1e-3) return;
      out.push({ t, bar: k % beats === 0 });
    }
  };
  for (let i = from; i <= to; i++) add(bed.layers[i], bed.layers[i].offset - restart, bed.layers[i + 1]?.start ?? bed.layers[i].end);
  if (bed.ending !== null && land !== null) { add(bed.layers[bed.ending], 0, land); out.push({ t: land, bar: true }); }
  return out;
}
/** The bed that plays over `t`, begun before it: what speech there is laid against. */
export const bedOver = (beds: readonly MusicBed[], t: CompT): MusicBed | null => [...beds].reverse().find((b) => b.start < t - 1e-3 && b.end > t) ?? null;

/** s — a word followed by this much of nothing ends a line. */
const LINE_GAP = 0.25;
/** s — nearer than this, a note is heard as on the end of the line. */
export const ON_LINE_S = 0.15;
/** Where somebody stops. */
export function lineEnds(words: readonly HeardWord[]): { t: CompT; text: string }[] {
  let said = asComp(-1);
  return words.flatMap((w, i) => {
    if (w.end > said) said = w.end;
    const next = words[i + 1];
    return !next || next.start - said >= LINE_GAP ? [{ t: said, text: w.text }] : [];
  });
}
export interface Landing { t: CompT; /** seconds after the end of the line nearest to it; null: nobody stops near it */ off: PlayDur | null }
export function landingBy(bed: MusicBed, ends: readonly { t: CompT }[]): Landing | null {
  const t = landingOf(bed);
  if (t === null) return null;
  const off = ends.reduce<number | null>((best, e) => (best === null || Math.abs(t - e.t) < Math.abs(best) ? t - e.t : best), null);
  return { t, off: off !== null && Math.abs(off) <= 3 ? off : null };
}
const onLine = (l: Landing | null): boolean => l !== null && l.off !== null && Math.abs(l.off) <= ON_LINE_S;

/** The bed over a clip that lands on a line the clip takes along when it is shifted, and how long its bars are. */
export function landsLater(beds: readonly MusicBed[], words: readonly HeardWord[], clip: Pick<VoiceClip, "start">): { bed: MusicBed; bar: PlayDur } | null {
  const bed = bedOver(beds, clip.start), land = bed && landingBy(bed, lineEnds(words)), bar = bed && lengthRange(bed).step;
  return bed && land && bar && bed.loop.step?.of === "bar" && onLine(land) && land.t > clip.start ? { bed, bar } : null;
}
/** The bed to make longer by as much as a clip is shifted, so that it still lands on its line: when that is whole
 *  bars. Any other shift leaves it, and its landing off its line. */
export function bedAlong(beds: readonly MusicBed[], words: readonly HeardWord[], clip: Pick<VoiceClip, "start">, by: PlayDur): MusicBed | null {
  const on = landsLater(beds, words, clip);
  return on && Math.abs(by) >= on.bar / 2 && Math.abs(by - Math.round(by / on.bar) * on.bar) <= 0.006 && by >= lengthRange(on.bed).least - 1e-3 ? on.bed : null;
}

// ─── Drags ─────────────────────────────────────────────────────────────────

const SNAP_PX = 10, BEAT_PX = 6;

/** How far a bed goes: its start, or the note it lands on, to the start or end of a word. `free`: just as far as
 *  the pointer. */
export function moveBy(bed: MusicBed, px: number, cam: Camera, at: { words: readonly HeardWord[]; clips: readonly VoiceClip[] }, total: CompT, free: boolean): { by: PlayDur; snap: Snap | null } {
  const by = Math.min(total - 0.1, Math.max(0, bed.start + px / cam.pxps)) - bed.start;
  if (free) return { by, snap: null };
  const land = landingOf(bed), reach = SNAP_PX / cam.pxps;
  let best: { by: number; snap: Snap; far: number } | null = null;
  const look = (from: CompT, to: CompT, says: string): void => {
    const far = Math.abs(from + by - to);
    if (far <= reach && (!best || far < best.far - 1e-6) && bed.start + (to - from) >= 0) best = { by: to - from, snap: { at: to, says }, far };
  };
  for (const w of at.words) {
    if (land !== null) { look(land, w.end, `lands on the end of “${w.text}”`); look(land, w.start, `lands with “${w.text}”`); }
    look(bed.start, w.start, `starts with “${w.text}”`); look(bed.start, w.end, `starts after “${w.text}”`);
  }
  for (const c of at.clips) if (c.space > 0) look(bed.start, plus(c.start, -c.space), "starts with the space");
  const found = best as { by: number; snap: Snap } | null;
  return found ? { by: found.by, snap: found.snap } : { by, snap: null };
}

/** How far a clip goes: its first word to a bar of the music there, or a beat of it; or by whole bars, `whole` long,
 *  where that lets a bed still land on its line. */
export function shiftBy(clip: VoiceClip, first: CompT, px: number, cam: Camera, grid: readonly GridLine[], free: boolean, whole: PlayDur | null = null): { by: PlayDur; snap: Snap | null } {
  const by = px / cam.pxps;
  let best: { to: PlayDur; says: string; near: number } | null = null;
  const look = (to: PlayDur, says: string, reach: number): void => {
    const near = (Math.abs(by - to) * cam.pxps) / reach;
    if (near <= 1 && (!best || near < best.near)) best = { to, says, near };
  };
  if (!free) {
    for (const line of grid) look(line.t - first, line.bar ? "on the bar" : "on the beat", line.bar ? SNAP_PX : BEAT_PX);
    const n = whole === null ? 0 : Math.round(by / whole);
    if (whole !== null && n !== 0) look(n * whole, `${Math.abs(n)} bar${Math.abs(n) === 1 ? "" : "s"} ${n > 0 ? "more" : "less"}: the bed still lands on its line`, SNAP_PX);
  }
  const to = (best as { to: PlayDur; says: string } | null), got = clipShift(clip, to?.to ?? by);
  return { by: got, snap: to && Math.abs(got - to.to) <= 0.006 ? { at: plus(first, to.to), says: to.says } : null };
}

/** How much longer a bed gets with an edge dragged: whole bars where they are known, to the hundredth elsewhere. */
export function lengthBy(bed: MusicBed, edge: "start" | "end", px: number, cam: Camera): { by: PlayDur; why?: string } {
  const { least, most, step } = lengthRange(bed), want = (edge === "end" ? px : -px) / cam.pxps, room = edge === "start" ? bed.start : Infinity;
  const at = step === null ? Math.round(want * 100) / 100 : Math.round(want / step) * step;
  const top = Math.min(most, step === null ? room : Math.floor(room / step + 1e-6) * step), by = Math.max(least, Math.min(top, at));
  const why = at > by ? (room < most ? "it starts with the episode" : step === null ? "no bars known, so it cannot loop" : "that is as long as it gets") : at < by ? "that is as short as it gets" : undefined;
  return { by, ...(why && Math.abs(at - by) > 1e-6 ? { why } : {}) };
}

const TOP_DB = 9, BOTTOM_DB = -33;
const dbOf = (level: number): number => (level <= 0 ? -Infinity : 20 * Math.log10(level));
/** What a level is times by with the line dragged `py` down over a lane this high; still near where it was. */
export function levelBy(py: number, laneH: number): number {
  const db = (-py / (laneH - HEAD_H)) * (TOP_DB - BOTTOM_DB);
  return Math.abs(db) < 0.25 ? 1 : 10 ** ((Math.round(db * 10) / 10) / 20);
}

// ─── The frame ─────────────────────────────────────────────────────────────

export interface TextAt { x: number; row: number; text: string }
export interface ClipBox { clip: VoiceClip; x: number; w: number; held: boolean }
export interface SpaceBox { clip: VoiceClip; x: number; w: number; says: string }
export interface BedBox {
  bed: MusicBed;
  x: number;
  w: number;
  layers: { layer: MusicLayer; x: number; w: number }[];
  joins: { x: number; loop: boolean }[];
  bars: number[];
  line: { x: number; y: number }[];
  landing: { x: number; on: boolean; says: string } | null;
  name: string;
  level: string;
  held: boolean;
}
export interface MusicFrame {
  size: { w: number; h: number };
  cam: Camera;
  /** seconds across the overview */
  whole: number;
  overview: { beds: { x: number; w: number; id: string }[]; view: { x: number; w: number }; head: number; end: number };
  ticks: { x: number; text: string }[];
  voice: { y: number; h: number; clips: ClipBox[]; spaces: SpaceBox[]; text: TextAt[]; shift: { from: CompT; by: PlayDur } | null };
  music: { y: number; h: number; beds: BedBox[] };
  grid: { x: number; bar: boolean }[];
  guide: { x: number; says: string } | null;
  /** what the drag comes to, by the pointer's lane */
  said: { x: number; lane: "voice" | "music"; text: string } | null;
  head: number;
  end: number;
}

export const timeAt = (cam: Camera, x: number): CompT => asComp(Math.max(0, cam.left + x / cam.pxps));
export const clampCam = ({ pxps, left }: Camera, w: number, end: number): Camera => {
  const p = Math.min(MAX_PXPS, Math.max(Math.max(MIN_PXPS, w / (end + 4)), pxps));
  return { pxps: p, left: Math.max(0, Math.min(left, end + 2 - w / p)) };
};
const STEPS = [0.1, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
function ticksOf(cam: Camera, w: number): MusicFrame["ticks"] {
  const step = STEPS.find((s) => s * cam.pxps >= 76) ?? 1800, out: MusicFrame["ticks"] = [];
  for (let k = Math.ceil(cam.left / step); (k * step - cam.left) * cam.pxps < w; k++) out.push({ x: (k * step - cam.left) * cam.pxps, text: clock(k * step, step < 1 ? 1 : 0) });
  return out;
}
export const clock = (t: number, to = 1): string => { const r = Number(t.toFixed(to)), m = Math.floor(r / 60); return `${m}:${(r - m * 60).toFixed(to).padStart(to ? 3 + to : 2, "0")}`; };

const SPACE_W = 5;
/** Every word over the place it is said, on the first row with room; null when some find none. */
function wordByWord(words: readonly { x: number; text: string }[], measure: (t: string) => number): TextAt[] | null {
  const free = Array.from({ length: TEXT_ROWS }, () => -Infinity), out: TextAt[] = [];
  let lost = 0;
  for (const { x, text } of words) {
    const row = free.findIndex((f) => f <= x);
    if (row < 0) { if (++lost > words.length * 0.03) return null; continue; }
    out.push({ x, row, text });
    free[row] = x + measure(text) + SPACE_W;
  }
  return out;
}
const PHRASE_PX = 150;
/** Too far out for each word to have a place: line by line from where it starts, as much of it as fits. `apart`: where the
 *  space before the word begins, and text does not run over that. */
function byPhrase(words: readonly { x: number; x1: number; text: string; apart: number | null }[], measure: (t: string) => number, w: number): TextAt[] {
  const blocks: { x: number; words: string[]; apart: number | null }[] = [];
  let last = -Infinity;
  for (const one of words) {
    const open = blocks[blocks.length - 1];
    if (!open || one.apart !== null || (one.x - open.x >= PHRASE_PX && (one.x - last > 1.5 || one.x - open.x >= PHRASE_PX * 1.6))) blocks.push({ x: one.x, words: [one.text], apart: one.apart });
    else open.words.push(one.text);
    last = one.x1;
  }
  return blocks.flatMap(({ x, words: said }, i) => {
    const next = blocks[i + 1], wide = next ? (next.apart === null ? next.x - 14 : next.apart - 4) - x : Math.max(w, x + PHRASE_PX) - x, rows: string[] = [""];
    for (const [k, word] of said.entries()) {
      const row = rows[rows.length - 1], more = row ? `${row} ${word}` : word;
      if (!row || measure(more) <= wide) { rows[rows.length - 1] = more; continue; }
      if (rows.length < TEXT_ROWS) { rows.push(word); continue; }
      if (k < said.length) rows[rows.length - 1] = `${row} …`;
      break;
    }
    return rows.map((text, row) => ({ x, row, text }));
  });
}

/** The beds as what is held would leave them. */
export function bedsHeld(beds: readonly MusicBed[], held: Held | null): MusicBed[] {
  const later = (b: MusicBed, by: PlayDur): MusicBed => ({ ...b, start: plus(b.start, by), end: plus(b.end, by), layers: b.layers.map((l) => ({ ...l, start: plus(l.start, by), end: plus(l.end, by) })) });
  if (!held) return [...beds];
  return beds.map((b) => {
    if (held.on === "clip") return held.goes?.layers.some((l) => b.layers.some((m) => m.id === l.id)) ? held.goes : b.start >= held.clip.start - 1e-3 ? later(b, held.by) : b;
    if (b.id !== held.bed.id) return b;
    if (held.on === "bed") return later(b, held.by);
    if (held.on === "length") return held.after;
    return { ...b, layers: b.layers.map((l) => ({ ...l, gain: Math.min(4, l.gain * held.by) })) };
  });
}

export function musicFrame(i: FrameInput): MusicFrame {
  const { cam, size: { w, h }, held } = i, x = (t: number): number => (t - cam.left) * cam.pxps;
  const shift = held?.on === "clip" ? { from: held.clip.start, by: held.by } : null, now = (t: CompT): number => t + (shift && t >= shift.from - 1e-6 ? shift.by : 0);
  const seen = (a: number, b: number): boolean => b >= -40 && a <= w + 40;
  const musicH = Math.max(120, h - MUSIC_Y - 4), inTop = MUSIC_Y + HEAD_H, inH = musicH - HEAD_H - 4;
  const yOf = (level: number): number => inTop + ((TOP_DB - Math.max(BOTTOM_DB, Math.min(TOP_DB, dbOf(level)))) / (TOP_DB - BOTTOM_DB)) * inH;

  const clips = i.clips.map((clip): ClipBox => ({ clip, x: x(now(clip.start)), w: (clip.end - clip.start) * cam.pxps, held: held?.on === "clip" && held.clip.tauId === clip.tauId })).filter((c) => seen(c.x, c.x + c.w));
  const spaces = i.clips.flatMap((clip): SpaceBox[] => {
    const long = clip.space + (held?.on === "clip" && held.clip.tauId === clip.tauId ? held.by : 0), at = x(now(clip.start));
    return long > 0.004 && seen(at - long * cam.pxps, at) ? [{ clip, x: at - long * cam.pxps, w: long * cam.pxps, says: `${long.toFixed(2)} s` }] : [];
  });
  const opened = new Map(spaces.map((s) => [s.clip.tauId, s.x]));
  const said = i.words.map((word, k) => ({ apart: i.words[k - 1]?.tauId === word.tauId ? null : opened.get(word.tauId) ?? null, x: x(now(word.start)), x1: x(now(word.start) + word.end - word.start), text: word.text })).filter((q) => seen(q.x - 260, q.x1));

  const all = bedsHeld(i.beds, held), moved = i.words.map((word) => ({ ...word, start: asComp(now(word.start)), end: asComp(now(word.start) + word.end - word.start) })), ends = lineEnds(moved);
  const beds = all.map((bed, k): BedBox => {
    const land = landingBy(bed, ends), step = bed.loop.step, level = mainLevel(bed), mine = held !== null && held.on !== "clip" && held.bed.id === i.beds[k].id;
    const bars = Math.round(bed.layers.slice(bed.loop.from, bed.loop.to + 1).reduce((s, l) => s + l.duration, 0) / (step?.seconds ?? 1));
    return {
      bed, x: x(bed.start), w: (bed.end - bed.start) * cam.pxps, held: mine,
      layers: bed.layers.map((layer) => ({ layer, x: x(layer.start), w: (layer.end - layer.start) * cam.pxps })),
      joins: bed.layers.slice(1).map((l, n) => ({ x: x(l.start), loop: n + 1 <= bed.loop.to && n + 1 > bed.loop.from })),
      bars: step ? gridOf(bed).filter((g) => g.bar).map((g) => x(g.t)) : [],
      line: bedLine(bed).map((p) => ({ x: x(p.t), y: yOf(p.level) })),
      landing: land && { x: x(land.t), on: onLine(land), says: land.off === null ? "" : onLine(land) ? "on the line" : `${Math.abs(land.off).toFixed(2)} s ${land.off > 0 ? "after" : "before"} the line ends` },
      name: `${bed.layers[0].name}${step ? ` · ${bars} ${step.of}${bars === 1 ? "" : step.of === "pass" ? "es" : "s"}` : ""}`,
      level: level > 0 ? decibels(level) : "muted",
    };
  }).filter((b) => seen(b.x, b.x + b.w));

  const whole = Math.max(i.end, ...all.map((b) => b.end), 1) + (shift?.by ?? 0), o = (t: number): number => (t / whole) * w;
  const snap = held && "snap" in held ? held.snap : null;
  return {
    size: i.size, cam, whole,
    overview: { beds: all.map((b) => ({ x: o(b.start), w: Math.max(3, o(b.end - b.start)), id: b.id })), view: { x: o(cam.left), w: Math.min(w, o(w / cam.pxps)) }, head: o(i.head), end: o(i.total) },
    ticks: ticksOf(cam, w),
    voice: { y: VOICE_Y, h: VOICE_H, clips, spaces, text: wordByWord(said, i.measure) ?? byPhrase(said, i.measure, w), shift },
    music: { y: MUSIC_Y, h: musicH, beds },
    grid: held?.on === "clip" ? held.grid.map((g) => ({ x: x(g.t), bar: g.bar })).filter((g) => seen(g.x, g.x)) : [],
    guide: snap && { x: x(snap.at), says: snap.says },
    said: held && saying(held, x),
    head: x(i.head), end: x(i.total),
  };
}

function saying(h: Held, x: (t: number) => number): NonNullable<MusicFrame["said"]> {
  switch (h.on) {
    case "bed": return { x: x(h.bed.start + h.by), lane: "music", text: `${clock(h.bed.start + h.by)}  (${signed(h.by)} s)` };
    case "level": return { x: x(h.bed.start), lane: "music", text: `${decibels(h.by)}  → ${decibels(mainLevel(h.bed) * h.by)}` };
    case "length": {
      const { step } = h.bed.loop, by = step ? h.by / (step.seconds / h.bed.layers[h.bed.loop.from].speed) : h.by, n = Math.round(by);
      return { x: x(h.edge === "end" ? h.after.end : h.after.start), lane: "music", text: `${step ? `${n > 0 ? "+" : n < 0 ? "−" : ""}${Math.abs(n)} ${step.of}${Math.abs(n) === 1 ? "" : step.of === "pass" ? "es" : "s"}` : `${signed(h.by)} s`}${h.why ? ` · ${h.why}` : ""}` };
    }
    case "clip": return { x: x(h.clip.start + h.by), lane: "voice", text: `${(h.clip.space + h.by).toFixed(2)} s of space${h.goes ? " · the bed goes with it" : ""}` };
  }
}
const signed = (s: number): string => `${s < 0 ? "−" : "+"}${Math.abs(s).toFixed(2)}`;

// ─── What is under the pointer ─────────────────────────────────────────────

export type MusicTarget =
  | { kind: "overview"; t: number }
  | { kind: "edge"; bed: MusicBed; edge: "start" | "end" }
  | { kind: "line"; bed: MusicBed }
  | { kind: "bed"; bed: MusicBed }
  | { kind: "clip"; clip: VoiceClip; space: boolean }
  | { kind: "empty" };

/** Where a bed's volume line is at `x`. */
function lineY(line: BedBox["line"], x: number): number {
  const k = line.findIndex((p) => p.x >= x);
  if (k <= 0) return line[k < 0 ? line.length - 1 : 0]?.y ?? 0;
  const a = line[k - 1], b = line[k];
  return b.x - a.x < 1e-6 ? b.y : a.y + ((x - a.x) / (b.x - a.x)) * (b.y - a.y);
}

export function musicHitAt(f: MusicFrame, x: number, y: number): MusicTarget {
  if (y < OVERVIEW_H) return { kind: "overview", t: (x / f.size.w) * f.whole };
  if (y >= f.voice.y && y < f.voice.y + f.voice.h) {
    const clip = f.voice.clips.find((c) => x >= c.x && x < c.x + c.w), space = f.voice.spaces.find((s) => x >= s.x && x < s.x + s.w);
    return space ? { kind: "clip", clip: space.clip, space: true } : clip ? { kind: "clip", clip: clip.clip, space: false } : { kind: "empty" };
  }
  if (y < f.music.y) return { kind: "empty" };
  for (const b of [...f.music.beds].reverse()) {
    const reach = Math.min(EDGE_PX, b.w / 4);
    if (x < b.x - EDGE_PX / 2 || x > b.x + b.w + EDGE_PX / 2) continue;
    if (x < b.x + reach) return { kind: "edge", bed: b.bed, edge: "start" };
    if (x > b.x + b.w - reach) return { kind: "edge", bed: b.bed, edge: "end" };
    return Math.abs(y - lineY(b.line, x)) <= LINE_PX ? { kind: "line", bed: b.bed } : { kind: "bed", bed: b.bed };
  }
  return { kind: "empty" };
}
