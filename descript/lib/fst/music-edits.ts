/**
 * music-edits.ts — the edits Music mode and `descript music` make to a bed: put it somewhere else, make it louder
 * or quieter, all of it or for a while, make it longer or shorter, take it off, put it on another composition.
 *
 *   in      a composition, a bed by the ids of its layers' scenes, and the change
 *   out     the Edit[], or a refusal
 *   owns    which word a bed hangs on, and how a loop is laid out again to another length
 *   not     which layers are a bed, or how long a bar is (music-view.ts)
 *
 * Each is one `swapParts` (lib/store/swap-parts.ts): what the changed parts of the document were and are. Undo
 * is then the same swap the other way, to the byte. Runs in the editor's page and on its server, which must make
 * the same document of it: new ids are seeded from the ones there.
 */
import { clipsOf, componentTime, refLookup, type RawScene } from "../app-clips.js";
import { plus, recordedLen, type CompT, type PlayDur, type RecDur, type RefT } from "../clock-types.js";
import { compPlaces } from "../coordinate-clock.js";
import { idsInUse, uniqueId } from "../doc-ids.js";
import { must, mustGet } from "../maps.js";
import { compAnchorPoints, compTimeToAnchor } from "../music-beds.js";
import { requireComposition } from "../pick-comp.js";
import { Refused } from "../refused.js";
import { isSpacer } from "../spacer.js";
import { applyEdits } from "../store/apply-edits.js";
import { restoreComponentOrder } from "../store/anchors.js";
import { makeTrack } from "../store/make.js";
import { partsBetween } from "../store/swap-parts.js";
import type { Edit } from "../store/types.js";
import { shiftEdits } from "./voice-lane.js";
import type { Composition, DescriptDocument, Effect, PinComponent, PinScene, ResolvedComposition, ResolvedProject, Tau } from "../types.js";
import { formatTimeHundredths } from "../utils.js";
import { isPin, isVolume, layerTau, lineAt, musicBeds, pinsOf, type LoopRun, type MusicBed, type MusicLayer, type VolumePoint } from "./music-view.js";

export type MusicChange =
  /** its first layer starts there */
  | { do: "move"; to: CompT }
  /** the gain of every layer times this */
  | { do: "level"; by: number }
  /** its loop this much longer, or shorter: at its end, or at its start with the end staying where it is */
  | { do: "length"; by: PlayDur; edge: "start" | "end" }
  | { do: "remove" }
  /** Its volume line from one time to another: times `by`, or at the level `to`. It gets there over `ramp` seconds
   *  before, and back over as many after. */
  | { do: "swell"; from: CompT; until: CompT; ramp: PlayDur; as: { by: number } | { to: number } }
  /** A clip of the speech and all after it this much later, or sooner. A bed begun by then stays where it is; one
   *  named by the edit gets longer by as much, so that it still ends where it did. */
  | { do: "space"; clip: string; by: PlayDur };

export type BedChange = Exclude<MusicChange, { do: "space" }>;

export interface MusicSpec {
  op: "music";
  /** Composition NAME. */
  comp: string;
  /** its layers, by their scenes' ids. A change of a space names one only to have it go with the space. */
  bed: string[];
  change: MusicChange;
}

/** The most a layer is turned up to: what the app's own volume points go to (docs/music-beds.md). */
export const GAIN_MAX = 4;
/** Quieter than this it could not be told from nothing, nor turned up again. */
export const GAIN_MIN = 0.01;
/** s — a bed's loop is not made shorter than this where nothing says how long a bar is. */
const LEAST_LOOP = 0.5;
const round6 = (x: number): number => Math.round(x * 1e6) / 1e6;
const at6 = (t: RefT): RefT => plus(t, round6(t) - t);

export function buildMusicEdits(project: ResolvedProject, { comp, bed: ids, change }: MusicSpec): Edit[] {
  const rc = requireComposition(project.compositions, comp), { doc } = project;
  if (change.do === "space") return spaced(project, rc, ids, change);
  const bed = bedOf(doc, rc, ids);
  const parts = partsBetween(doc, bedChanged(project, rc, bed, change));
  if (!parts.length) throw new Refused("that changes nothing");
  return [{ type: "swapParts", parts }];
}

/** The document with a bed changed. */
function bedChanged(project: ResolvedProject, rc: ResolvedComposition, bed: MusicBed, change: BedChange): DescriptDocument {
  return change.do === "move" ? placed(project, rc, bed, bed.layers.map((l) => plus(l.start, change.to - bed.start)))
    : change.do === "level" ? levelled(project.doc, bed, change.by)
    : change.do === "remove" ? without(project.doc, rc.composition, new Set(bed.layers.map((l) => l.id)))
    : change.do === "swell" ? swelled(project.doc, bed, change)
    : lengthened(project, rc, bed, change.by, change.edge);
}
/** The bed as a change would leave it, to show before it is made. Throws what the edit would. */
export function bedAfter(project: ResolvedProject, comp: string, bed: MusicBed, change: BedChange): MusicBed {
  const rc = requireComposition(project.compositions, comp), next = withDoc(project, bedChanged(project, rc, bed, change)), mine = new Set(bed.layers.map((l) => l.id));
  const found = musicBeds(next.doc, requireComposition(next.compositions, comp)).find((b) => b.layers.some((l) => mine.has(l.id)));
  if (!found) throw new Refused("nothing would be left of it");
  return found;
}

function bedOf(doc: DescriptDocument, rc: ResolvedComposition, ids: readonly string[]): MusicBed {
  const bed = musicBeds(doc, rc).find((b) => b.layers.length === ids.length && b.layers.every((l) => ids.includes(l.id)));
  if (!bed) throw new Refused("that bed has changed since: nothing was done");
  return bed;
}

/** The space, and the beds where they are to be after it: none begun by then is moved, though the word it hangs
 *  on may be. Where that asks for nothing more, the edits are those of any other space. */
function spaced(project: ResolvedProject, rc: ResolvedComposition, ids: readonly string[], { clip: tauId, by }: Extract<MusicChange, { do: "space" }>): Edit[] {
  const { clip, edits } = shiftEdits(project, rc, tauId, by), was = musicBeds(project.doc, rc);
  if (!was.length) return edits;
  let cur = applyEdits(project, edits, { share: true }), moved = false;
  const compNow = (): ResolvedComposition => { const c = cur.compositions.find((x) => x.composition.id === rc.composition.id); if (!c) throw new Refused("the composition is gone"); return c; };
  const longer = compNow().duration - rc.duration;
  for (const bed of was) {
    const now = compNow(), mine = bed.layers.map((l) => l.id), at = musicBeds(cur.doc, now).find((b) => b.layers.some((l) => mine.includes(l.id)));
    const start = plus(bed.start, bed.start < clip.start - 1e-3 ? 0 : longer);
    if (!at || Math.abs(at.start - start) < 2e-3) continue;
    cur = withDoc(cur, placed(cur, now, bed, bed.layers.map((l) => plus(l.start, start - bed.start))));
    moved = true;
  }
  if (ids.length) {
    const now = compNow();
    cur = withDoc(cur, lengthened(cur, now, bedOf(cur.doc, now, ids), longer, "end"));
    moved = true;
  }
  return moved ? [{ type: "swapParts", parts: partsBetween(project.doc, cur.doc) }] : edits;
}

// ─── The document with something changed ────────────────────────────────────

const withComp = (doc: DescriptDocument, comp: Composition): DescriptDocument => ({ ...doc, compositions: doc.compositions.map((c) => (c.id === comp.id ? comp : c)) });
const withScenes = (doc: DescriptDocument, of: (s: PinScene) => PinScene): DescriptDocument => ({ ...doc, pinScenes: (doc.pinScenes ?? []).map(of) });
/** The project with only its music changed: the clips, and so all that was worked out from them, are the same. */
export const withDoc = (project: ResolvedProject, doc: DescriptDocument): ResolvedProject =>
  ({ ...project, doc, compositions: project.compositions.map((c) => ({ ...c, composition: doc.compositions.find((x) => x.id === c.composition.id) ?? c.composition })) });
function withTau(scene: PinScene, of: (t: Tau) => Tau): PinScene {
  const { timeline } = scene;
  return { ...scene, timeline: { ...timeline, superTau: { ...timeline.superTau, taus: timeline.superTau.taus.map(of) } } };
}
const withAudio = (scene: PinScene, of: (a: NonNullable<Tau["audioSegment"]>) => NonNullable<Tau["audioSegment"]>): PinScene =>
  withTau(scene, (t) => (t.audioSegment ? { ...t, audioSegment: of(t.audioSegment) } : t));

function levelled(doc: DescriptDocument, bed: MusicBed, by: number): DescriptDocument {
  if (!(by > 0) || !Number.isFinite(by)) throw new Refused("a level is a number above 0");
  const mine = new Set(bed.layers.map((l) => l.id));
  return withScenes(doc, (s) => (mine.has(s.id) ? withAudio(s, (a) => ({ ...a, gain: round6(Math.min(GAIN_MAX, Math.max(GAIN_MIN, (a.gain ?? 1) * by))) })) : s));
}

function without(doc: DescriptDocument, comp: Composition, ids: ReadonlySet<string>): DescriptDocument {
  const pins = must(comp.timeline.pins, "pins of a composition with music");
  const left: Composition = { ...comp, timeline: { ...comp.timeline, pins: { ...pins, components: pins.components.filter((c) => !(isPin(c) && ids.has(c.sceneId))) } } };
  return { ...withComp(doc, left), pinScenes: (doc.pinScenes ?? []).filter((s) => !ids.has(s.id)) };
}

/** The volume line taken up or down over a stretch. The points there are stay, each with its own share of it. */
function swelled(doc: DescriptDocument, bed: MusicBed, { from, until, ramp, as }: Extract<MusicChange, { do: "swell" }>): DescriptDocument {
  if (!(until > from)) throw new Refused("that stretch ends before it begins");
  if (!(ramp >= 0)) throw new Refused("a ramp is 0 seconds or more");
  const [level] = Object.values(as);
  if (!(level >= 0) || !Number.isFinite(level)) throw new Refused("a level is a number, 0 or above");
  // a step has to have a length too, or its two points are one
  const over = Math.max(ramp, 0.001), lo = plus(from, -over), hi = plus(until, over);
  if (bed.end <= from || bed.start >= until) throw new Refused(`the bed does not play between ${formatTimeHundredths(from)} and ${formatTimeHundredths(until)}`);
  const share = (t: CompT): number => Math.max(0, Math.min(1, (t - lo) / over, (hi - t) / over));
  const taken = idsInUse(doc), layers = new Map(bed.layers.map((l) => [l.id, l]));
  return withScenes(doc, (scene) => {
    const l = layers.get(scene.id);
    if (!l || l.end <= lo || l.start >= hi) return scene;
    if (!(l.gain > 0)) throw new Refused(`"${l.name}" is muted`);
    const on = (t: CompT): RefT => plus(l.offset, (t - l.start) * l.speed), when = (p: RefT): CompT => plus(l.start, (p - l.offset) / l.speed);
    const now = (at: RefT): number => {
      const had = lineAt(l.line, at), s = share(when(at)), value = "by" in as ? had * (1 + (as.by - 1) * s) : had + (as.to / l.gain - had) * s;
      if (value > GAIN_MAX + 1e-6 && s > 0) throw new Refused(`that is louder than the volume line goes (${GAIN_MAX} times the recording): turn the bed up as a whole`);
      return round6(value);
    };
    const mine = l.line.map((p): VolumePoint => ({ offset: p.offset, value: now(p.offset) }));
    const bends = [l.start, lo, from, until, hi, l.end].filter((t) => t >= l.start && t <= l.end).map((t) => at6(on(t))).filter((o, i, all) => all.findIndex((x) => Math.abs(x - o) < 1e-4) === i && !mine.some((p) => Math.abs(p.offset - o) < 1e-4));
    const line = [...mine, ...bends.map((offset): VolumePoint => ({ offset, value: now(offset) }))].sort((a, b) => a.offset - b.offset);
    return withAudio(scene, (a) => ({ ...a, effects: lined(a.effects, line, uniqueId(`${scene.id}|volume`, taken)) }));
  });
}

/** The same bed on another composition of the project too, from `start` on. */
export function buildMusicCopy(project: ResolvedProject, { from, bed: ids, into, start }: { from: string; bed: string[]; into: string; start: CompT }): Edit[] {
  const source = requireComposition(project.compositions, from), rc = requireComposition(project.compositions, into), { doc } = project, bed = bedOf(doc, source, ids);
  const taken = idsInUse(doc), scenes = new Map((doc.pinScenes ?? []).map((s) => [s.id, s])), pins = new Map(pinsOf(source.composition).map((c) => [c.sceneId, c]));
  const made = bed.layers.map((l) => {
    const seed = `${l.id}|copy|${rc.composition.id}`, scene = copyOf(mustGet(scenes, l.id, "layer of a bed"), seed, taken);
    return { scene, pin: { ...structuredClone(mustGet(pins, l.id, "pin of a layer")), id: uniqueId(`${seed}|component`, taken), sceneId: scene.id } };
  });
  const comp = rc.composition, track = comp.timeline.pins ?? makeTrack("pinsTrack", [], uniqueId(`${comp.id}|music-pins`, taken));
  const on = withDoc(project, withComp({ ...doc, pinScenes: [...(doc.pinScenes ?? []), ...made.map((m) => m.scene)] }, { ...comp, timeline: { ...comp.timeline, pins: track } }));
  const next = placed(on, requireComposition(on.compositions, into), { layers: made.map((m) => ({ id: m.scene.id })) }, bed.layers.map((l) => plus(start, l.start - bed.start)), made.map((m) => m.pin));
  return [{ type: "swapParts", parts: partsBetween(doc, next) }];
}

// ─── Where a bed is ─────────────────────────────────────────────────────────

/** The word a bed that starts at `t` hangs on. In a space it is the word after it, which the space was opened
 *  for; anywhere else the last word that has begun. */
function caretFor(project: ResolvedProject, rc: ResolvedComposition, t: CompT): { tauId: string; location: number } {
  const points = compAnchorPoints(project, rc), in_ = compPlaces(rc.taus).find((p) => isSpacer(p.tau.audioSegment) && p.start - 1e-6 <= t && t < p.end - 1e-6);
  const after = in_ && points.find((p) => p.time >= in_.end - 1e-6);
  if (after && after.time - in_.end < 1) return { tauId: after.tauId, location: after.location };
  const { tauId, location } = compTimeToAnchor(project, rc, t, points);
  return { tauId, location };
}

/** The composition with the layers of a bed starting at `starts`, all hung on one word, so that no later cut
 *  pulls them apart. `more`: components not on it yet, each for the layer at its place; `less`: ones to take off. */
function placed(project: ResolvedProject, rc: ResolvedComposition, bed: { layers: readonly { id: string }[] }, starts: readonly CompT[], more: readonly PinComponent[] = [], less: ReadonlySet<string> = new Set()): DescriptDocument {
  const { doc } = project, { composition: comp } = rc, first = starts[0];
  if (first < -1e-6) throw new Refused("a bed cannot start before the composition does");
  if (first > rc.duration - 0.05) throw new Refused("a bed cannot start after the last word");
  const caret = caretFor(project, rc, first), refOf = refLookup(doc);
  const clip = clipsOf(comp as unknown as RawScene, refOf).find((c) => c.tau.id === caret.tauId);
  if (!clip) throw new Refused("there is no word there to hang the music on");
  const base = componentTime(clip, { tauAnchor: caret, offsetFromBaseTime: 0 }), speed = clip.tau.audioSegment?.speed;
  const at = new Map(bed.layers.map((l, i) => [l.id, round6(recordedLen(starts[i] - base, speed))]));
  const hang = (c: PinComponent): PinComponent => ({ ...c, tauAnchor: { ...c.tauAnchor, ...caret }, offsetFromBaseTime: at.get(c.sceneId) });
  const pins = must(comp.timeline.pins, "pins of a composition with music");
  const components = [
    ...pins.components.filter((c) => !(isPin(c) && less.has(c.sceneId))).map((c) => (isPin(c) && at.has(c.sceneId) ? hang(c) : { ...c })),
    ...more.map(hang),
  ];
  const moved: Composition = { ...comp, timeline: { ...comp.timeline, pins: { ...pins, components } } };
  restoreComponentOrder(moved, refOf, ["pins"]);
  return withComp(doc, moved);
}

// ─── How long a bed is ──────────────────────────────────────────────────────

/** A layer of the loop: where in the recording it starts, and how much of it is played before the next one. */
interface Piece { offset: RefT; plays: RecDur }

/** The loop `by` longer, or shorter, at one side: the piece at that side takes in more of the recording or
 *  less, and goes round again where the stretch that repeats runs out. */
export function relaid(pieces: readonly Piece[], by: RecDur, edge: "start" | "end", { restart, limit }: Pick<LoopRun, "restart" | "limit">): Piece[] {
  const out = pieces.map((p) => ({ ...p })), round = limit - restart, end = edge === "end", TINY = 1e-3;
  const side = (): Piece => out[end ? out.length - 1 : 0];
  let left = Math.abs(by);
  while (left > TINY) {
    const p = side();
    if (by < 0) {
      const off = Math.min(left, p.plays);
      p.plays -= off;
      if (!end) p.offset = plus(p.offset, off);
      left -= off;
      if (p.plays <= TINY) out.splice(end ? -1 : 0, 1);
      if (!out.length) return [];
      continue;
    }
    const room = end ? limit - (p.offset + p.plays) : p.offset - restart;
    if (room > TINY) {
      const on = Math.min(left, room);
      p.plays += on;
      if (!end) p.offset = plus(p.offset, -on);
      left -= on;
    } else if (end) out.push({ offset: restart, plays: 0 });
    else out.unshift({ offset: limit, plays: 0 });
    if (!(round > TINY)) throw new Refused("nothing in this bed repeats");
  }
  return out.filter((p) => p.plays > TINY).map((p) => ({ offset: at6(p.offset), plays: round6(p.plays) }));
}

const piecesOf = (bed: MusicBed): Piece[] => {
  const { from, to } = bed.loop;
  return bed.layers.slice(from, to + 1).map((l, i) => {
    const next = bed.layers[from + i + 1];
    return { offset: l.offset, plays: next ? Math.min(l.duration, (next.start - l.start) * l.speed) : l.duration };
  });
};

/** How far a bed can be made shorter and longer (composition seconds), and the lengths between that it goes in:
 *  `step` null where any will do. */
export function lengthRange(bed: MusicBed): { least: PlayDur; most: PlayDur; step: PlayDur | null } {
  if (bed.line < bed.layers.length) return { least: 0, most: 0, step: null };
  const { loop, layers } = bed, { speed } = layers[loop.from], plays = piecesOf(bed).reduce((s, p) => s + p.plays, 0), last = layers[loop.to];
  const step = loop.step && loop.step.seconds / speed, least = -(plays / speed - (step ?? LEAST_LOOP));
  if (step !== null) return { least: Math.min(0, Math.ceil((least - 1e-3) / step) * step), most: 600, step };
  return { least: Math.min(0, least), most: Math.max(0, last.media - last.offset - last.duration) / speed, step };
}

/** Points from the volume line at `at`, a time since the bed began, for a piece `from`..`to`. */
function lineFor(line: readonly { t: number; value: number }[], from: number, to: number, valueAt: (t: number) => number): { t: number; value: number }[] {
  return [{ t: from, value: valueAt(from) }, ...line.filter((p) => p.t > from + 1e-4 && p.t < to - 1e-4), { t: to, value: valueAt(to) }];
}

function lengthened(project: ResolvedProject, rc: ResolvedComposition, bed: MusicBed, wanted: PlayDur, edge: "start" | "end"): DescriptDocument {
  const { from, to } = bed.loop, run = bed.layers.slice(from, to + 1), before = bed.layers.slice(0, from), after = bed.layers.slice(to + 1), { speed } = run[0];
  if (bed.line < bed.layers.length) throw new Refused("something plays over this bed, on a bar of its own: change its score and build it again (descript music add)");
  const { least, most, step } = lengthRange(bed), by = step === null ? wanted : Math.round(wanted / step) * step;
  if (by < least - 1e-3) throw new Refused(`the bed cannot be made shorter than ${step === null ? "that" : "one " + (bed.loop.step?.of ?? "bar")}`);
  if (by > most + 1e-3) throw new Refused("the recording has no more, and nothing says how long its bars are, so it cannot go round again");
  if (step !== null && Math.abs(by - wanted) > 0.02) throw new Refused(`that is not a whole number of ${bed.loop.step?.of ?? "bar"}s`);
  const was = piecesOf(bed), pieces = relaid(was, by * speed, edge, bed.loop);
  // A layer runs on past where the next one starts by the length of the join; a new join is made like the ones there are.
  const lap = (l: MusicLayer, next: MusicLayer | undefined): RecDur => (next ? Math.max(0, (l.end - next.start) * speed) : 0);
  const joins = run.slice(1).map((l, i) => ({ lap: lap(run[i], l), out: run[i].fadeOut, in: l.fadeIn }));
  const own = { lap: lap(run[run.length - 1], after[0]), out: run[run.length - 1].fadeOut };
  const JOIN = joins[0] ?? { lap: after[0] ? own.lap : 0, out: after[0] ? own.out : 0.005, in: after[0]?.fadeIn ?? 0.005 };

  const total = by, runStart = plus(run[0].start, edge === "start" ? -total : 0);
  let t = runStart;
  const laid = pieces.map((p, i) => {
    const last = i === pieces.length - 1, start = t;
    t = plus(t, p.plays / speed);
    const media = run[0].media - p.offset, duration = round6(Math.min(media, p.plays + (last ? own.lap : JOIN.lap)));
    return { start, offset: p.offset, duration, fadeIn: i === 0 ? run[0].fadeIn : JOIN.in, fadeOut: last ? own.out : JOIN.out };
  });

  // The volume belongs to the words over the music: what is put in or taken out has the level there was at that side.
  const has = run.some((l) => l.line.length > 0), seam = edge === "end" ? run[run.length - 1].end - own.lap / speed : run[0].start;
  const old = run.flatMap((l) => l.line.map((p) => ({ t: l.start + (p.offset - l.offset) / speed, value: p.value })));
  const valueOld = (at: number): number => { const l = [...run].reverse().find((x) => x.start <= at + 1e-6) ?? run[0]; return lineAt(l.line, plus(l.offset, (at - l.start) * speed)); };
  // The words stay where they are, so a point stays with its words, unless it is in what is taken out.
  const held = edge === "end" ? seam + Math.min(0, by) : seam - Math.min(0, by);
  const valueAt = (at: number): number => valueOld(edge === "end" ? Math.min(at, held) : Math.max(at, held));
  const points = old.filter((p) => (edge === "end" ? p.t <= held : p.t >= held)).sort((a, b) => a.t - b.t);

  // The layers there are take the new pieces in turn; what is over is made like the first, or goes.
  const scenes = new Map((project.doc.pinScenes ?? []).map((s) => [s.id, s])), taken = idsInUse(project.doc);
  const pinOf = new Map((rc.composition.timeline.pins?.components ?? []).filter(isPin).map((c) => [c.sceneId, c]));
  const sceneOf = (id: string): PinScene => mustGet(scenes, id, "layer of a bed"), model = sceneOf(run[0].id), modelPin = mustGet(pinOf, run[0].id, "pin of a layer");
  const changed = new Map<string, PinScene>(), added: PinScene[] = [], more: PinComponent[] = [];
  const ids = laid.map((piece, i) => {
    const isNew = i >= run.length, seed = `${run[0].id}|music-pass|${i}`;
    const base = isNew ? copyOf(model, seed, taken) : sceneOf(run[i].id);
    const line = has ? lineFor(points, piece.start, piece.start + piece.duration / speed, valueAt).map((p): VolumePoint => ({ offset: at6(plus(piece.offset, (p.t - piece.start) * speed)), value: round6(p.value) })) : [];
    const scene = withAudio(base, (a) => ({ ...a, offset: piece.offset, duration: piece.duration, ...faded(a, piece.fadeIn * speed, piece.fadeOut * speed), ...(line.length ? { effects: lined(a.effects, line, uniqueId(`${base.id}|volume`, taken)) } : {}) }));
    if (isNew) { added.push(scene); more.push({ ...structuredClone(modelPin), id: uniqueId(`${seed}|component`, taken), sceneId: scene.id }); } else changed.set(scene.id, scene);
    return scene.id;
  });
  const gone = new Set(run.slice(laid.length).map((l) => l.id));
  const layers = [...before.map((l) => l.id), ...ids, ...after.map((l) => l.id)].map((id) => ({ id }));
  const shift = edge === "end" ? total : 0, lead = edge === "start" ? -total : 0;
  const starts = [...before.map((l) => plus(l.start, lead)), ...laid.map((l) => l.start), ...after.map((l) => plus(l.start, shift))];
  const doc = placed(project, rc, { layers }, starts, more, gone);
  return { ...doc, pinScenes: [...(doc.pinScenes ?? []).filter((s) => !gone.has(s.id)).map((s) => changed.get(s.id) ?? s), ...added] };
}

/** Fades as the app writes them today: seconds above 0, left out where there are none. */
function faded(a: NonNullable<Tau["audioSegment"]>, fadeIn: RecDur, fadeOut: RecDur): { audioFades?: Record<string, unknown> } {
  if (!a.audioFades && fadeIn <= 0 && fadeOut <= 0) return {};
  return { audioFades: { ...a.audioFades, fadeInDuration: round6(fadeIn), fadeOutDuration: round6(fadeOut) } };
}
function lined(effects: readonly Effect[] | undefined, line: readonly VolumePoint[], id: string): Effect[] {
  const list = effects ?? [], i = list.findIndex(isVolume), keyframes = line as unknown as Effect["keyframes"];
  if (i < 0) return [...list, { id, type: "volume", keyframes, isDisabled: false }];
  return list.map((e, k) => (k === i ? { ...e, keyframes } : e));
}

/** The same scene with ids of its own. The one id the app writes alike in every scene stays. */
function copyOf(scene: PinScene, seed: string, taken: Set<string>): PinScene {
  const walk = (x: unknown, at: string): unknown => {
    if (Array.isArray(x)) return x.map((v, i) => walk(v, `${at}.${i}`));
    if (typeof x !== "object" || x === null) return x;
    return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, k === "id" && typeof v === "string" && !v.startsWith("temp:") ? uniqueId(`${seed}|${at}`, taken) : walk(v, `${at}.${k}`)]));
  };
  if (!layerTau(scene)) throw new Refused("a layer of this bed plays more than one clip");
  return walk(scene, "scene") as PinScene;
}

/** What History and the page say was done. */
export function musicSays(change: MusicChange): string {
  switch (change.do) {
    case "move": { const t = Math.max(0, change.to), m = Math.floor(t / 60), s = t - m * 60; return `moved to ${m}:${s < 9.95 ? "0" : ""}${s.toFixed(1)}`; }
    case "level": { const db = 20 * Math.log10(change.by); return `${Math.abs(db).toFixed(1)} dB ${db < 0 ? "quieter" : "louder"}`; }
    case "space": return `speech ${Math.abs(change.by).toFixed(2)} s ${change.by < 0 ? "sooner" : "later"}`;
    case "remove": return "taken off";
    case "swell": return `another level for ${(change.until - change.from).toFixed(1)} s`;
    case "length": return `${Math.abs(change.by).toFixed(2)} s ${change.by < 0 ? "shorter" : "longer"} at its ${change.edge}`;
  }
}
