/**
 * music-view.ts — the music under a composition, as beds: what plays when, how loud, and what of it repeats.
 *
 *   in      a resolved project and one of its compositions
 *   out     the layers that are music, grouped into beds, each on the composition's clock
 *   owns    which pinned layers are music, which belong to one bed, how loud a layer is at an instant, how
 *           long a bar of it is, and where its last note lands
 *   not     changing any of it (music-edits.ts), drawing or playing it (client/music-*.ts)
 *
 * Runs in the editor's page and on its server. Where a layer starts is worked out as the Descript app does
 * (`componentTime`, lib/app-clips.ts), so what is drawn is where Descript plays it.
 */
import { clipsOf, componentTime, refLookup, type RawScene } from "../app-clips.js";
import { asComp, asRef, later, playedLen, plus, type CompT, type PlayDur, type RecDur, type RefT } from "../clock-types.js";
import type { AudioSegment, DescriptDocument, Effect, MediaRef, PinComponent, PinScene, ResolvedComposition, Tau } from "../types.js";

/** A point of the volume line: a time of the recording, and what the level is multiplied by there. */
export interface VolumePoint { offset: RefT; value: number }

/** One pinned clip of music. */
export interface MusicLayer {
  /** its scene's id, which names it in an edit */
  id: string;
  name: string;
  /** the recording it plays, the file's name, and how long it is */
  ref: string;
  file: string;
  media: RecDur;
  start: CompT;
  end: CompT;
  /** the stretch of the recording */
  offset: RefT;
  duration: RecDur;
  speed: number;
  /** clip, scene and track gain together; 0 when the layer is muted */
  gain: number;
  line: VolumePoint[];
  /** played seconds */
  fadeIn: PlayDur;
  fadeOut: PlayDur;
  /** the word it hangs on */
  caret: string;
}

/** The step a bed's length goes in, and what says so: the tempo in the file's name, or how far apart the
 *  passes of a loop are. A document says nothing of bars. */
export interface Step { seconds: RecDur; of: "bar" | "pass" }
/** The part of a bed that can be made longer or shorter: layers of one recording, one after the other. */
export interface LoopRun {
  /** its layers, by place in the bed */
  from: number;
  to: number;
  ref: string;
  /** null: nothing says how long a bar is, so any length is as good as another */
  step: Step | null;
  /** the stretch of the recording that is played round again */
  restart: RefT;
  limit: RefT;
}

export interface MusicBed {
  /** its first layer's */
  id: string;
  layers: MusicLayer[];
  /** how many of them follow on each other; the rest play over those, after them in the list */
  line: number;
  start: CompT;
  end: CompT;
  loop: LoopRun;
  /** the layer after the loop, which the bed ends on, by its place */
  ending: number | null;
}

/** What the name of a layer starts with that plays over a bed, a lead or a pad: a document has no other place to say it. */
export const OVER = "over: ";
/** s — layers no further apart than this follow on each other. */
const TOUCHING = 0.05;
/** s — the longest overlap that is a join and not two things at once. */
const LONGEST_JOIN = 1;

export const isPin = (c: { type?: unknown }): c is PinComponent => c.type === "sceneComponent" && "sceneId" in c;
export const pinsOf = (comp: ResolvedComposition["composition"]): PinComponent[] => (comp.timeline.pins?.components ?? []).filter(isPin);
/** The one clip a layer plays. */
export const layerTau = (scene: PinScene): Tau | null => {
  const { taus } = scene.timeline.superTau;
  return taus.length === 1 ? taus[0] : null;
};
type Sounding = AudioSegment & { mediaRefId: string };
/** Music is a layer that says nothing. A pinned clip of speech (`addAudioPin`, lib/store/handlers/pins.ts) has
 *  its words as its text and is cut to a picture-less channel. */
function musicOf(scene: PinScene): Sounding | null {
  const tau = layerTau(scene), a = tau?.audioSegment;
  if (!tau || tau.isBlocked || !a?.mediaRefId || a.duration <= 0 || a.channels === "audio" || /[\p{L}\p{N}]/u.test(tau.text.string)) return null;
  return { ...a, mediaRefId: a.mediaRefId };
}

export const isVolume = (e: Effect): boolean => e.type === "volume" && !e.isDisabled;
/** The app writes a volume point's value as one number (docs/music-beds.md), on the recording's clock. */
const pointsOf = (e: Effect): VolumePoint[] => e.keyframes.map((k) => ({ offset: asRef(k.offset), value: Number(k.value) }));

function layerOf(scene: PinScene, a: Sounding, start: CompT, caret: string, media: MediaRef | undefined): MusicLayer {
  const speed = a.speed || 1, fades = a.audioFades;
  const sounds = !scene.isMuted;
  return {
    id: scene.id, name: scene.name ?? "music", ref: a.mediaRefId, file: media?.displayName ?? media?.name ?? scene.name ?? "", media: media?.audio?.duration ?? a.offset + a.duration, start, end: plus(start, playedLen(a.duration, speed)),
    offset: a.offset, duration: a.duration, speed, caret,
    gain: sounds ? (a.gain ?? 1) * (scene.gain ?? 1) * (scene.timeline.superTau.gain ?? 1) : 0,
    line: (a.effects ?? []).filter(isVolume).flatMap(pointsOf).sort((x, y) => x.offset - y.offset),
    // an older form has them negative (docs/music-beds.md)
    fadeIn: playedLen(Math.abs(Number(fades?.fadeInDuration ?? 0)), speed), fadeOut: playedLen(Math.abs(Number(fades?.fadeOutDuration ?? 0)), speed),
  };
}

/** Every layer of music under a composition, in the order they start. */
export function musicLayers(doc: DescriptDocument, rc: ResolvedComposition): MusicLayer[] {
  const pins = pinsOf(rc.composition);
  if (!pins.length) return [];
  const scenes = new Map((doc.pinScenes ?? []).map((s) => [s.id, s]));
  const refOf = refLookup(doc), clips = new Map(clipsOf(rc.composition as unknown as RawScene, refOf).map((c) => [c.tau.id, c]));
  return pins.flatMap((p) => {
    const scene = scenes.get(p.sceneId), a = scene && musicOf(scene), clip = clips.get(p.tauAnchor.tauId);
    if (!scene || !a || !clip) return [];
    const at = componentTime(clip, { tauAnchor: p.tauAnchor, offsetFromBaseTime: p.offsetFromBaseTime ?? 0 });
    return [layerOf(scene, a, asComp(at), `${p.tauAnchor.tauId}@${p.tauAnchor.location}`, refOf(a.mediaRefId))];
  }).sort((a, b) => a.start - b.start || a.end - b.end);
}

/** Whether `next` belongs to the bed that ends in `last`. Hung on one word they were laid as one bed; hung on
 *  two, they are one where the one fades into the other or meets it exactly. */
function follows(last: MusicLayer, next: MusicLayer, end: CompT): boolean {
  if (last.caret === next.caret) return next.start - end <= TOUCHING;
  const over = end - next.start;
  if (Math.abs(over) <= 2e-3) return true;
  const fade = Math.min(last.fadeOut, next.fadeIn);
  return over > 0 && over <= LONGEST_JOIN && fade > 0 && Math.abs(over - fade) <= 0.02;
}

/** Does `b` play the recording of `a` again from an earlier place? A clip that was only split goes straight on. */
const repeats = (a: MusicLayer, b: MusicLayer): boolean => a.ref === b.ref && b.offset < a.offset + a.duration - (a.end - b.start) * a.speed - TOUCHING;

interface Pass { restart: RefT; limit: RefT }
/** The stretch of each recording that is played round again, read off where one is: from the place it starts
 *  over to where the pass before it ran out. */
function passesOf(beds: readonly (readonly MusicLayer[])[]): Map<string, Pass> {
  const out = new Map<string, Pass>();
  for (const layers of beds) for (let i = 1; i < layers.length; i++) {
    const a = layers[i - 1], b = layers[i];
    if (!repeats(a, b)) continue;
    // the join is laid over the next pass, so it is no part of this one
    const limit = plus(a.offset, (b.start - a.start) * a.speed), had = out.get(a.ref);
    if (!had || limit - b.offset > had.limit - had.restart) out.set(a.ref, { restart: b.offset, limit });
  }
  return out;
}

/** s — how long a bar is, when the file's name gives its tempo ("riff 110bpm.wav"). Four beats to the bar. */
export function barOf(file: string): RecDur | null {
  const m = /(\d{2,3}(?:\.\d+)?)\s*bpm\b/i.exec(file), bpm = m ? Number(m[1]) : 0;
  return bpm >= 40 && bpm <= 240 ? 240 / bpm : null;
}

function runOf(layers: readonly MusicLayer[], from: number, to: number, passes: ReadonlyMap<string, Pass>): LoopRun {
  const { ref, file, media, offset } = layers[from], bar = barOf(file), pass = passes.get(ref);
  if (bar !== null) {
    const restart = plus<RefT>(offset, -Math.floor((offset + 1e-3) / bar) * bar);
    // a trim of whole bars may be a hair longer than the file
    return { from, to, ref, step: { seconds: bar, of: "bar" }, restart, limit: plus(restart, Math.max(1, Math.floor((media - restart + 5e-3) / bar)) * bar) };
  }
  if (pass) return { from, to, ref, step: { seconds: pass.limit - pass.restart, of: "pass" }, ...pass };
  return { from, to, ref, step: null, restart: asRef(0), limit: asRef(media) };
}

/** The part of a bed its length is in: the layers of one recording that there are most of, and with one of each,
 *  the recording that repeats elsewhere, then one that is not what the bed ends on, then the longest. */
function loopIn(layers: readonly MusicLayer[], passes: ReadonlyMap<string, Pass>): LoopRun {
  const runs: { from: number; to: number; rank: number[] }[] = [];
  for (let from = 0; from < layers.length;) {
    let to = from;
    while (to + 1 < layers.length && layers[to + 1].ref === layers[from].ref && !(to + 2 === layers.length && saidLanding(layers[to + 1]) !== null)) to++;
    runs.push({ from, to, rank: [to - from, passes.has(layers[from].ref) ? 1 : 0, to < layers.length - 1 ? 1 : 0, layers[to].end - layers[from].start] });
    from = to + 1;
  }
  const [{ from, to }] = runs.sort((a, b) => b.rank[0] - a.rank[0] || b.rank[1] - a.rank[1] || b.rank[2] - a.rank[2] || b.rank[3] - a.rank[3]);
  return runOf(layers, from, to, passes);
}

/** The beds under a composition, in order. */
export function musicBeds(doc: DescriptDocument, rc: ResolvedComposition): MusicBed[] {
  const groups: MusicLayer[][] = [];
  for (const l of musicLayers(doc, rc)) {
    const open = groups.find((g) => follows(g[g.length - 1], l, endOf(g)));
    if (open) open.push(l);
    else groups.push([l]);
  }
  const passes = passesOf(groups.map((g) => g.filter((l) => !l.name.startsWith(OVER))));
  return groups.map((layers) => {
    const over = layers.filter((l) => l.name.startsWith(OVER)), own = layers.filter((l) => !l.name.startsWith(OVER)), line = own.length ? own : over, all = own.length ? [...own, ...over] : over;
    const loop = loopIn(line, passes), last = line.length - 1;
    const ending = last <= loop.to ? null : saidLanding(line[last]) !== null ? last : loop.to + 1;
    return { id: all[0].id, layers: all, line: line.length, start: layers[0].start, end: endOf(layers), loop, ending };
  });
}
const endOf = (layers: readonly MusicLayer[]): CompT => layers.reduce((t, l) => later(t, l.end), layers[0].end);

/** How many bars, or passes, the loop of a bed is; null where nothing says how long one is. */
export function stepsOf({ layers, loop: { from, to, step } }: MusicBed): number | null {
  return step && Math.round(layers.slice(from, to + 1).reduce((s, l) => s + l.duration, 0) / step.seconds);
}

/**
 * Where the last note of a bed lands, on the clock of its ending's recording: what is put on the end of a spoken
 * line. A document does not say. The file's name may ("ring out lands 2.2s.wav"); failing that an ending with a
 * tempo is one bar of run-in and then the note. Null: nothing says.
 */
export function landingIn(ending: Ending): RefT | null {
  const at = LANDS.test(ending.file) ? null : barOf(ending.file);
  return saidLanding(ending) ?? (at !== null && inside(ending, at) ? asRef(at) : null);
}
type Ending = Pick<MusicLayer, "file" | "offset" | "duration">;
const LANDS = /\blands?\s*(?:at\s*)?(\d+(?:\.\d+)?)\s*s?\b/i;
const inside = (l: Ending, at: number): boolean => at >= l.offset && at < l.offset + l.duration;
/** The landing the file's name says, where this layer plays it: of a bed made of one take, that layer is the ending. */
export function saidLanding(l: Ending): RefT | null {
  const said = LANDS.exec(l.file), at = said ? Number(said[1]) : null;
  return at !== null && inside(l, at) ? asRef(at) : null;
}
/** The same, on the composition's clock. */
export function landingOf(bed: MusicBed): CompT | null {
  if (bed.ending === null) return null;
  const l = bed.layers[bed.ending], at = landingIn(l);
  return at === null ? null : plus(l.start, (at - l.offset) / l.speed);
}

/** The volume line of a layer at a time of its recording: level between the points, and flat past the ends. */
export function lineAt(line: readonly VolumePoint[], at: RefT): number {
  if (!line.length) return 1;
  const i = line.findIndex((p) => p.offset >= at);
  if (i < 0) return line[line.length - 1].value;
  if (i === 0) return line[0].value;
  const a = line[i - 1], b = line[i], span = b.offset - a.offset;
  return span <= 0 ? b.value : a.value + ((at - a.offset) / span) * (b.value - a.value);
}

/** What the volume line of a layer says at a composition time, without its fades. */
export const levelAt = (l: MusicLayer, t: CompT): number => l.gain * lineAt(l.line, plus(l.offset, (t - l.start) * l.speed));

/** How loud a layer is at a composition time, fades and all. */
export function gainAt(l: MusicLayer, t: CompT): number {
  if (t < l.start || t > l.end) return 0;
  const up = l.fadeIn > 0 ? Math.min(1, (t - l.start) / l.fadeIn) : 1, down = l.fadeOut > 0 ? Math.min(1, (l.end - t) / l.fadeOut) : 1;
  return levelAt(l, t) * up * down;
}

/** The times where a layer's gain bends, from its start to its end. */
export function bendsOf(l: MusicLayer): CompT[] {
  const at = [l.start, ...l.line.map((p) => plus(l.start, (p.offset - l.offset) / l.speed)), plus(l.start, l.fadeIn), plus(l.end, -l.fadeOut), l.end];
  return [...new Set(at.filter((t) => t >= l.start && t <= l.end))].sort((a, b) => a - b);
}

/** The volume line of a bed: at each bend, the level of the layer that has come in last. */
export function bedLine(bed: MusicBed): { t: CompT; level: number }[] {
  const line = bed.layers.slice(0, bed.line);
  return line.flatMap((l, i) => {
    const until = line.at(i + 1)?.start ?? l.end, bends = [l.start, ...l.line.map((p) => plus(l.start, (p.offset - l.offset) / l.speed)).filter((t) => t > l.start && t < until), asComp(Math.min(until, l.end))];
    return bends.map((t) => ({ t, level: levelAt(l, t) }));
  });
}

/** The level a bed is spoken of by: the one it has for most of its length. */
export function mainLevel(bed: MusicBed): number {
  const line = bedLine(bed), held = new Map<number, number>();
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1], b = line[i], key = Math.round(((a.level + b.level) / 2) * 1000) / 1000;
    held.set(key, (held.get(key) ?? 0) + (b.t - a.t));
  }
  return [...held].sort((x, y) => y[1] - x[1])[0]?.[0] ?? line[0]?.level ?? 0;
}

export const decibels = (level: number): string => (level <= 0 ? "−∞ dB" : `${level < 0.9995 ? "−" : level > 1.0005 ? "+" : ""}${Math.abs(20 * Math.log10(level)).toFixed(1)} dB`);
