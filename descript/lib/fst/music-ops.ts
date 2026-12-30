/**
 * music-ops.ts — the music under a composition by command: what is there, and a list of operations on it, each
 * said in words a person or a script can type.
 *
 *   in      a project, a composition, and operations as JSON (`descript music run`) or as flags of one verb
 *   out     the beds as a listing; per operation the project before and after it, what it did, and what it could not
 *   owns    how a bed, a place and a level are named, and matching the words music hangs on between compositions
 *   not     how a bed is changed (music-edits.ts), a space made (space-edits.ts), or anything saved (cli/music.ts)
 */
import { plus, type CompT, asComp } from "../clock-types.js";
import { clipOut } from "../coordinate-clock.js";
import { compWords, findWord, type AnchorPoint, type CompWord } from "../music-beds.js";
import { cname, requireComposition } from "../pick-comp.js";
import { orRefused, Refused } from "../refused.js";
import { applyEdits } from "../store/apply-edits.js";
import { normalizeWord } from "../text/formatted-word.js";
import type { ResolvedComposition, ResolvedProject } from "../types.js";
import { formatTimeHundredths, parseTime } from "../utils.js";
import { buildMusicCopy, buildMusicEdits, type MusicChange } from "./music-edits.js";
import { landingBy, landsLater, bedAlong, lineEnds, ON_LINE_S } from "./music-landing.js";
import { barOf, bedLine, decibels, landingOf, mainLevel, musicBeds, pinsOf, stepsOf, type MusicBed } from "./music-view.js";
import { levelKey, levelLines, type BedLevels, type MusicLevels, type Unmeasured } from "./music-levels.js";
import { varietyLines, varietyOf, type MusicSounds, type Unheard, type Variety } from "./music-variety.js";
import { buildSplitEdits, splitSpot } from "./space-edits.js";
import { heardWords, ROOM_MAX_S, voiceClips, type VoiceClip } from "./voice-lane.js";

/** A bed by the start of its handle, or its number in the list. */
type BedName = string | number;
/** Seconds, "1:17.2", "word:so#2" (where the word starts) or "end:so#2" (where it ends). */
type PlaceName = string | number;

export type MusicOp =
  | { do: "move"; bed: BedName; to?: PlaceName; by?: number; land?: PlaceName }
  | { do: "length"; bed: BedName; bars?: number; by?: number; edge?: "start" | "end" }
  | { do: "level"; bed: BedName; to?: number; by?: number; from?: PlaceName; until?: PlaceName; ramp?: number }
  | { do: "remove"; bed: BedName; spaces?: boolean }
  | { do: "space"; at: PlaceName; seconds: number }
  | { do: "copy"; into: string; bed?: BedName };

export interface OpDone {
  op: MusicOp["do"];
  /** the composition it changed */
  comp: string;
  pre: ResolvedProject;
  after: ResolvedProject;
  did: string[];
  /** asked for and not done, each with the reason */
  notDone: string[];
}

// ─── Reading operations ─────────────────────────────────────────────────────

type Kind = "place" | "bed" | "number" | "string" | "boolean" | "edge";
/** The fields of each, `!` for one that has to be there, and which of several there has to be just one of. */
const FIELDS: Record<MusicOp["do"], { fields: Record<string, Kind>; needs: string[]; oneOf?: string[] }> = {
  move: { fields: { bed: "bed", to: "place", by: "number", land: "place" }, needs: ["bed"], oneOf: ["to", "by", "land"] },
  length: { fields: { bed: "bed", bars: "number", by: "number", edge: "edge" }, needs: ["bed"], oneOf: ["bars", "by"] },
  level: { fields: { bed: "bed", to: "number", by: "number", from: "place", until: "place", ramp: "number" }, needs: ["bed"], oneOf: ["to", "by"] },
  remove: { fields: { bed: "bed", spaces: "boolean" }, needs: ["bed"] },
  space: { fields: { at: "place", seconds: "number" }, needs: ["at", "seconds"] },
  copy: { fields: { into: "string", bed: "bed" }, needs: ["into"] },
};
export const isMusicVerb = (s: unknown): s is MusicOp["do"] => typeof s === "string" && Object.hasOwn(FIELDS, s);
const finite = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v);
const READS: Record<Kind, { ok: (v: unknown) => boolean; wants: string }> = {
  place: { ok: (v) => finite(v) || (typeof v === "string" && v !== "" && (NAMED.test(v) || readable(v))), wants: 'a time ("1:17.2"), "word:<w>#<n>" or "end:<w>#<n>"' },
  bed: { ok: (v) => finite(v) || (typeof v === "string" && v !== ""), wants: 'a bed: its handle, its number, or "all" where that is taken' },
  number: { ok: finite, wants: "a number" },
  string: { ok: (v) => typeof v === "string" && v !== "", wants: "a name" },
  boolean: { ok: (v) => typeof v === "boolean", wants: "true or false" },
  edge: { ok: (v) => v === "start" || v === "end", wants: '"start" or "end"' },
};
const NAMED = /^(word|end):(.+)$/;
const readable = (s: string): boolean => { try { parseTime(s); return true; } catch { return false; } };

/** A list of operations, checked. Throws naming the operation and the field. */
export function parseMusicOps(raw: unknown): MusicOp[] {
  if (!Array.isArray(raw) || !raw.length) throw new Error('want a list of operations: [{"do": "move", "bed": 1, "by": 2}]');
  return raw.map((one: unknown, i) => {
    const at = `operation ${i + 1}`;
    if (typeof one !== "object" || one === null || !("do" in one) || !isMusicVerb(one.do)) throw new Error(`${at}: "do" wants one of ${Object.keys(FIELDS).join(", ")}`);
    const { fields, needs, oneOf } = FIELDS[one.do], given = Object.entries(one).filter(([k]) => k !== "do");
    for (const [k, v] of given) {
      if (!Object.hasOwn(fields, k)) throw new Error(`${at} (${one.do}): there is no "${k}"; it takes ${Object.keys(fields).join(", ")}`);
      const { ok, wants } = READS[fields[k]];
      if (!ok(v)) throw new Error(`${at} (${one.do}): ${k} wants ${wants}, got ${JSON.stringify(v)}`);
    }
    const has = (k: string): boolean => given.some(([g]) => g === k);
    const missing = needs.filter((k) => !has(k));
    if (missing.length) throw new Error(`${at} (${one.do}): needs ${missing.join(" and ")}`);
    if (oneOf && oneOf.filter(has).length !== 1) throw new Error(`${at} (${one.do}): needs one of ${oneOf.join(", ")}, and only one`);
    if (one.do === "level" && has("from") !== has("until")) throw new Error(`${at} (level): from and until go together`);
    if (one.do === "level" && has("ramp") && !has("from")) throw new Error(`${at} (level): a ramp is for a stretch, from and until`);
    return one as MusicOp;
  });
}

// ─── What is there ──────────────────────────────────────────────────────────

export interface SpaceSaid { at: CompT; seconds: number; before: string }
export interface BedSaid {
  n: number;
  /** its handle: any longer start of it names the bed too */
  bed: string;
  start: CompT;
  end: CompT;
  /** of the part that repeats */
  bars: number | null;
  bpm: number | null;
  level: number;
  /** where the volume line bends, in dB */
  line: { at: CompT; level: number }[];
  /** the last note; `off`: seconds after the end of the line nearest to it */
  lands: { at: CompT; off: number | null; line: string } | null;
  /** those it plays over */
  spaces: SpaceSaid[];
  /** how much it repeats itself, or why that is not known */
  variety: Variety | Unheard;
  /** how loud it is beside the voice, or why that is not known */
  heard: BedLevels | Unmeasured;
  layers: { file: string; start: CompT; end: CompT; offset: number; gain: number; fadeIn: number; fadeOut: number }[];
}

const HANDLE = 8;
const handle = (bed: MusicBed): string => bed.id.slice(0, HANDLE);
/** null for silence: JSON has no −∞ */
const dB = (level: number): number => (level <= 0 ? -120 : Math.round(200 * Math.log10(level)) / 10);
const ratio = (db: number): number => 10 ** (db / 20);
const at = formatTimeHundredths;
const said = (w: { word: { bare: string } } | undefined): string => (w ? `“${w.word.bare}”` : "the end");

/** The clips whose space a bed plays over. */
const spacesUnder = (rc: ResolvedComposition, bed: Pick<MusicBed, "start" | "end">): VoiceClip[] =>
  voiceClips(rc).filter((c) => c.gap !== null && Math.min(c.start, bed.end) - Math.max(c.start - c.space, bed.start) > 0.02);
const firstWord = (words: readonly CompWord[], rc: ResolvedComposition, clip: VoiceClip): CompWord | undefined => words.find((w) => rc.taus[w.tauIndex].id === clip.tauId);

/** `sounds`: the notes in its recordings (lib/audio/music-sounds.ts), without which its variety is not known. */
export function musicListing(project: ResolvedProject, comp: string, sounds: MusicSounds = new Map(), levels: MusicLevels = new Map()): BedSaid[] {
  const rc = requireComposition(project.compositions, comp), words = compWords(project, rc), ends = lineEnds(heardWords(project, rc));
  return musicBeds(project.doc, rc).map((bed, i): BedSaid => {
    const land = landingBy(bed, ends), bar = barOf(bed.layers[bed.loop.from].file);
    return {
      n: i + 1, bed: handle(bed), start: bed.start, end: bed.end,
      bars: bar === null ? null : stepsOf(bed), bpm: bar === null ? null : Math.round(2400 / bar) / 10,
      level: dB(mainLevel(bed)), line: bedLine(bed).map((p) => ({ at: p.t, level: dB(p.level) })),
      lands: land && { at: land.t, off: land.off, line: land.line },
      spaces: spacesUnder(rc, bed).map((c) => ({ at: plus(c.start, -c.space), seconds: c.space, before: firstWord(words, rc, c)?.word.bare ?? "" })),
      variety: varietyOf(bed, sounds),
      heard: levels.get(levelKey(rc.composition.id, bed)) ?? { not: "its sound is not at hand" },
      layers: bed.layers.map((l) => ({ file: l.file, start: l.start, end: l.end, offset: l.offset, gain: l.gain, fadeIn: l.fadeIn, fadeOut: l.fadeOut })),
    };
  });
}

/** The bars up to the last note where that is known, else those of the part that repeats. */
function barsSaid({ bars, bpm, lands, start }: BedSaid): string {
  if (bars === null || bpm === null) return "bars not known";
  const n = lands ? Math.round(((lands.at - start) * bpm) / 2.4) / 100 : bars;
  return `${n} bar${n === 1 ? "" : "s"}${lands ? " to its last note," : ""} at ${bpm} bpm`;
}
/** The listing as lines. */
export function musicLines(beds: readonly BedSaid[]): string[] {
  const db = (level: number): string => decibels(ratio(level)), tail = (line: string): string => { const w = line.split(" "); return `${w.length > 6 ? "… " : ""}${w.slice(-6).join(" ")}`; };
  return beds.flatMap((b) => {
    const bends = b.line.filter((p, i) => i === 0 || i === b.line.length - 1 || p.level !== b.line[i - 1].level || p.level !== b.line[i + 1].level);
    return [
      `${b.n}  ${b.bed}  ${at(b.start)}–${at(b.end)}  ${barsSaid(b)}  ${db(b.level)}`,
      ...b.layers.map((l) => `     layer   ${at(l.start)}–${at(l.end)}  ${l.file}`),
      ...(new Set(b.line.map((p) => p.level)).size > 1 ? [`     volume  ${bends.map((p) => `${at(p.at)} ${db(p.level)}`).join(", ")}`] : []),
      ...(b.lands ? [`     lands   ${at(b.lands.at)}, ${b.lands.off === null ? "with nobody stopping near it" : `${Math.abs(b.lands.off).toFixed(2)} s ${b.lands.off < 0 ? "before" : "after"} the end of “${tail(b.lands.line)}”`}`] : ["     lands   not known: neither a tempo nor a landing in the ending's file name"]),
      ...levelLines(b.heard).map((l) => `     ${l}`),
      ...varietyLines(b.variety).map((l) => `     ${l}`),
      ...b.spaces.map((s) => `     space   ${at(s.at)}, ${s.seconds.toFixed(2)} s before “${s.before}”`),
    ];
  });
}

// ─── Names ──────────────────────────────────────────────────────────────────

function bedNamed(beds: readonly MusicBed[], name: BedName): MusicBed {
  const text = String(name);
  const found = /^\d{1,3}$/.test(text) ? beds.slice(Number(text) - 1, Number(text)) : text.length < 4 ? [] : beds.filter((b) => b.layers.some((l) => l.id.startsWith(text)));
  if (found.length === 1 && Number(text) !== 0) return found[0];
  const there = beds.map((b, i) => `${i + 1} ${handle(b)} at ${at(b.start)}`).join(", ") || "none";
  throw new Refused(`${found.length > 1 ? `"${text}" is the start of ${found.length} beds` : `there is no bed "${text}"`}. The beds: ${there}`);
}

const wordPoints = (words: readonly CompWord[]): AnchorPoint[] => words.flatMap((w) => w.point ?? w.clipStartPoint ?? []);
/** The word a name says. The words are counted as `beds` counts them for one with a gap. */
export function wordNamed(project: ResolvedProject, rc: ResolvedComposition, words: readonly CompWord[], name: string): CompWord {
  const p = orRefused(() => findWord(project, rc, name, wordPoints(words))), w = words.find((x) => x.point === p || x.clipStartPoint === p);
  if (!w) throw new Refused(`"${name}" is not in "${cname(rc)}"`);
  return w;
}
export const endOf = (rc: ResolvedComposition, w: CompWord): CompT => {
  const a = rc.taus[w.tauIndex].audioSegment;
  return a ? plus(w.time, clipOut(a, asComp(0), w.word.endTime) - clipOut(a, asComp(0), w.word.startTime)) : w.time;
};
export function placeNamed(project: ResolvedProject, rc: ResolvedComposition, name: PlaceName): CompT {
  const m = typeof name === "string" ? NAMED.exec(name) : null;
  if (m) { const w = wordNamed(project, rc, compWords(project, rc), m[2]); return m[1] === "end" ? endOf(rc, w) : w.time; }
  return orRefused(() => parseTime(String(name), asComp));
}

// ─── Doing them ─────────────────────────────────────────────────────────────

type Made = Pick<OpDone, "after" | "did" | "notDone">;

/** Every operation in turn, each on what the one before it left. One that cannot be done refuses the whole list. */
export function runMusicOps(project: ResolvedProject, comp: string, ops: readonly MusicOp[]): OpDone[] {
  let cur = project;
  return ops.map((op, i) => {
    const pre = cur;
    try {
      const made = doOp(pre, comp, op);
      cur = made.after;
      return { op: op.do, comp: op.do === "copy" ? op.into : comp, pre, ...made };
    } catch (e) {
      throw e instanceof Refused && ops.length > 1 ? new Refused(`operation ${i + 1} (${op.do}): ${e.message}`) : e;
    }
  });
}

const changed = (project: ResolvedProject, comp: string, bed: MusicBed | null, change: MusicChange): ResolvedProject =>
  applyEdits(project, buildMusicEdits(project, { op: "music", comp, bed: bed?.layers.map((l) => l.id) ?? [], change }), { share: true });

function doOp(project: ResolvedProject, comp: string, op: MusicOp): Made {
  const rc = requireComposition(project.compositions, comp), beds = musicBeds(project.doc, rc);
  switch (op.do) {
    case "space": { const { after, did } = spaceSet(project, comp, spacePlace(project, rc, op.at), op.seconds, true); return { after, did, notDone: [] }; }
    case "copy": return copied(project, comp, op.into, op.bed === undefined || op.bed === "all" ? beds : [bedNamed(beds, op.bed)]);
    case "remove": return removed(project, comp, op.bed === "all" ? beds : [bedNamed(beds, op.bed)], op.spaces === true);
    case "move": case "length": case "level": return bedOp(project, rc, bedNamed(beds, op.bed), op);
  }
}

/** One bed changed, and how it stands after. */
function bedOp(project: ResolvedProject, rc: ResolvedComposition, bed: MusicBed, op: Extract<MusicOp, { do: "move" | "length" | "level" }>): Made {
  const comp = cname(rc), change = changeOf(project, rc, bed, op), after = changed(project, comp, bed, change);
  const ids = new Set(bed.layers.map((l) => l.id)), is = musicBeds(after.doc, requireComposition(after.compositions, comp)).find((b) => b.layers.some((l) => ids.has(l.id)));
  if (!is) throw new Refused("nothing would be left of the bed");
  const name = `bed ${handle(bed)}`, notDone: string[] = [];
  const landing = (): string => { const l = landingBy(is, lineEnds(heardWords(after, requireComposition(after.compositions, comp)))); return !l ? "" : `; lands at ${at(l.t)}${l.off === null ? "" : `, ${Math.abs(l.off).toFixed(2)} s ${l.off < 0 ? "before" : "after"} a line ends`}`; };
  if (change.do === "swell") return { after, notDone, did: [`${name}: ${"by" in change.as ? `${signedDb(change.as.by)}` : decibels(change.as.to)} from ${at(change.from)} to ${at(change.until)}, over ${change.ramp} s each side`] };
  if (change.do === "level") {
    const [was, now] = [mainLevel(bed), mainLevel(is)], want = was * change.by;
    if (Math.abs(dB(now) - dB(want)) > 0.05) notDone.push(`${name}: ${decibels(want)} was asked for, and its recording goes to ${decibels(now)}`);
    return { after, notDone, did: [`${name}: ${decibels(was)} → ${decibels(now)}`] };
  }
  const bars = is.loop.step?.of === "bar" ? `, ${stepsOf(is)} bars` : "";
  return { after, notDone, did: [`${name}: ${at(bed.start)}–${at(bed.end)} → ${at(is.start)}–${at(is.end)}${bars}${landing()}`] };
}
const signedDb = (by: number): string => (by <= 0 ? "to silence" : `${decibels(by)}`);

function changeOf(project: ResolvedProject, rc: ResolvedComposition, bed: MusicBed, op: Extract<MusicOp, { do: "move" | "length" | "level" }>): MusicChange {
  if (op.do === "move") {
    if (op.by !== undefined) return { do: "move", to: plus(bed.start, op.by) };
    if (op.to !== undefined) return { do: "move", to: placeNamed(project, rc, op.to) };
    const note = landingOf(bed);
    if (note === null) throw new Refused("nothing says where that bed lands: neither a tempo nor a landing is in its ending's file name. Move it by its start");
    return { do: "move", to: plus(bed.start, placeNamed(project, rc, op.land ?? 0) - note) };
  }
  if (op.do === "length") {
    const { edge = "end", bars } = op, { step, from } = bed.loop;
    if (bars === undefined) return { do: "length", by: op.by ?? 0, edge };
    if (!Number.isInteger(bars)) throw new Refused("bars are whole ones");
    if (step?.of !== "bar") throw new Refused("nothing says how long a bar of that bed is: its file name has no tempo. Give seconds");
    return { do: "length", by: (bars * step.seconds) / bed.layers[from].speed, edge };
  }
  if (op.from !== undefined && op.until !== undefined)
    return { do: "swell", from: placeNamed(project, rc, op.from), until: placeNamed(project, rc, op.until), ramp: op.ramp ?? RAMP_S, as: op.by !== undefined ? { by: ratio(op.by) } : { to: ratio(op.to ?? 0) } };
  const now = mainLevel(bed);
  if (!(now > 0)) throw new Refused("the bed is muted");
  return { do: "level", by: op.by !== undefined ? ratio(op.by) : ratio(op.to ?? 0) / now };
}
/** s — how long a change of level takes where nothing else is asked for. */
export const RAMP_S = 0.3;

/** Beds taken off, and with `spaces` the pauses only they played over. Of the speech nothing goes. */
function removed(project: ResolvedProject, comp: string, beds: readonly MusicBed[], spaces: boolean): Made {
  if (!beds.length) return { after: project, did: ["there is no music on it"], notDone: [] };
  const rc = requireComposition(project.compositions, comp), under = beds.flatMap((b) => spacesUnder(rc, b));
  let after = project;
  const did = beds.map((b) => { after = changed(after, comp, b, { do: "remove" }); return `bed ${handle(b)}: ${at(b.start)}–${at(b.end)} taken off, ${b.layers.length} layer${b.layers.length === 1 ? "" : "s"}`; });
  const left = musicBeds(after.doc, requireComposition(after.compositions, comp)), words = compWords(project, rc);
  for (const c of new Map(under.map((u) => [u.tauId, u])).values()) {
    const where = `the space of ${c.space.toFixed(2)} s at ${at(plus(c.start, -c.space))} before ${said(firstWord(words, rc, c))}`;
    if (left.some((b) => spacesUnder(rc, b).some((u) => u.tauId === c.tauId))) did.push(`${where} stays: another bed plays over it`);
    else if (spaces) { after = changed(after, comp, null, { do: "space", clip: c.tauId, by: -c.space }); did.push(`${where} closed`); }
    else did.push(`${where} stays (spaces: true closes it)`);
  }
  return { after, did, notDone: [] };
}

// ─── Spaces ─────────────────────────────────────────────────────────────────

/** Where a space is asked for: the word it is before. A time in a space there is means that one; any other the word that
 *  starts nearest to it. */
function spacePlace(project: ResolvedProject, rc: ResolvedComposition, name: PlaceName): CompWord {
  const words = compWords(project, rc), m = typeof name === "string" ? NAMED.exec(name) : null;
  if (!words.length) throw new Refused(`nobody speaks in "${cname(rc)}"`);
  if (m) {
    const w = wordNamed(project, rc, words, m[2]), next = m[1] === "end" ? words[words.indexOf(w) + 1] : w;
    if (!next) throw new Refused("nothing is said after that, so there is nothing to push along");
    return next;
  }
  const t = placeNamed(project, rc, name);
  if (t > rc.duration + 0.05) throw new Refused(`${at(t)} is past the end, ${at(rc.duration)}`);
  const inside = voiceClips(rc).find((c) => c.gap !== null && t >= c.start - c.space - 0.02 && t < c.start - 0.02), first = inside && firstWord(words, rc, inside);
  return first ?? words.reduce((best, w) => (Math.abs(w.time - t) < Math.abs(best.time - t) ? w : best));
}

const sameWord = (a: CompWord, b: CompWord): boolean => a.word.startTime === b.word.startTime && a.word.bare === b.word.bare;
/** The space before a word set to `seconds`, with the clip split there when the word is inside one. `along`: a bed over
 *  it that would no longer land on its line gets longer with it, where that is whole bars. */
function spaceSet(project: ResolvedProject, comp: string, word: CompWord, seconds: number, along: boolean): { after: ResolvedProject; did: string[] } {
  if (seconds !== 0 && (seconds < 0.1 || seconds > ROOM_MAX_S)) throw new Refused(`a space is 0.1 to ${ROOM_MAX_S} s, or 0 to close it`);
  let cur = project, rc = requireComposition(cur.compositions, comp), words = compWords(cur, rc);
  const tau = rc.taus[word.tauIndex], where = `${at(word.time)} before ${said(word)}`;
  const prev = wordBefore(words, word);
  if (prev) {
    if (seconds === 0) return { after: project, did: [`${where}: there is no space`] };
    const near = word.word.startTime, spot = splitSpot(cur, comp, tau.id, near);
    if (typeof spot !== "number") throw new Refused(`${where}: ${spot.why}`);
    if (spot > near + 0.005 || spot <= prev.word.startTime) throw new Refused(`${where}: the words run into each other there, so it cannot be split without cutting one`);
    cur = applyEdits(cur, buildSplitEdits(cur, { op: "split", comp, tauId: tau.id, toSrcTime: spot }), { share: true });
    rc = requireComposition(cur.compositions, comp);
    words = compWords(cur, rc);
  }
  const now = words.find((w) => sameWord(w, word) && Math.abs(w.time - word.time) < 0.02), clip = now && voiceClips(rc).find((c) => c.tauId === rc.taus[now.tauIndex].id);
  if (!clip) throw new Refused(`${where}: the split did not leave the word at the start of a clip`);
  const by = seconds - clip.space;
  if (Math.abs(by) < 0.005) return { after: project, did: [`${where}: the space is ${seconds.toFixed(2)} s already`] };
  const beds = musicBeds(cur.doc, rc), heard = heardWords(cur, rc), goes = along ? bedAlong(beds, heard, clip, by) : null, on = along ? landsLater(beds, heard, clip) : null;
  const after = changed(cur, comp, goes, { do: "space", clip: clip.tauId, by });
  const did = [`${where}: ${clip.space > 0 ? `the space of ${clip.space.toFixed(2)} s` : "no space"} → ${seconds > 0 ? `${seconds.toFixed(2)} s` : "none"}`];
  if (goes && on) did.push(`bed ${handle(goes)} is ${Math.abs(Math.round(by / on.bar))} bar(s) ${by > 0 ? "longer" : "shorter"} with it, and still lands on its line`);
  else if (on) did.push(`bed ${handle(on.bed)} landed on a line after this, and now does not: whole bars of ${on.bar.toFixed(2)} s keep it there`);
  return { after, did };
}
/** The word before it in its own clip; undefined where the clip starts with it. */
function wordBefore(words: readonly CompWord[], word: CompWord): CompWord | undefined {
  const i = words.findIndex((w) => w.tauIndex === word.tauIndex && sameWord(w, word)), prev = words[i - 1];
  return prev?.tauIndex === word.tauIndex ? prev : undefined;
}

// ─── From one composition to another ────────────────────────────────────────

/** How many words have to be the same for another take of a line to be known for it. */
const SAME_WORDS = 5;

/** The words of two compositions, to find one's in the other: by the recording, the very same word; failing that by what is
 *  said from there on, when that is said once in each. */
function matcher(a: { project: ResolvedProject; rc: ResolvedComposition }, b: { project: ResolvedProject; rc: ResolvedComposition }) {
  const refOf = ({ rc }: typeof a, w: CompWord): string | undefined => rc.taus[w.tauIndex].audioSegment?.mediaRefId;
  const here = compWords(a.project, a.rc), there = compWords(b.project, b.rc);
  const line = (words: readonly CompWord[], i: number): string => words.slice(i, i + SAME_WORDS).map((w) => normalizeWord(w.word.bare)).join(" ");
  const saying = (words: readonly CompWord[], text: string): CompWord[] => words.filter((_, i) => i + SAME_WORDS <= words.length && line(words, i) === text);
  return (w: CompWord): { to: CompWord; take: boolean } | { why: string } => {
    const same = there.filter((x) => refOf(b, x) === refOf(a, w) && sameWord(x, w));
    if (same.length === 1) return { to: same[0], take: false };
    if (same.length > 1) return { why: `“${w.word.bare}” is played ${same.length} times in "${cname(b.rc)}"` };
    const i = here.indexOf(w), text = line(here, i), found = i + SAME_WORDS <= here.length && saying(here, text).length === 1 ? saying(there, text) : [];
    if (found.length === 1) return { to: found[0], take: true };
    return { why: `“${here.slice(i, i + SAME_WORDS).map((x) => x.word.bare).join(" ")}” ${found.length ? `is said ${found.length} times` : "is not"} in "${cname(b.rc)}"` };
  };
}

function copied(project: ResolvedProject, comp: string, into: string, beds: readonly MusicBed[]): Made {
  if (into === comp) throw new Refused("that is the composition it is copied from");
  const rc = requireComposition(project.compositions, comp), words = compWords(project, rc), had = musicBeds(project.doc, requireComposition(project.compositions, into));
  const pins = new Map(pinsOf(rc.composition).map((c) => [c.sceneId, c.tauAnchor])), ends = lineEnds(heardWords(project, rc));
  const did: string[] = [], notDone: string[] = [];
  const opened = new Set<string>();
  let after = project;
  for (const bed of beds) {
    const name = `bed ${handle(bed)} at ${at(bed.start)}`, now = (p: ResolvedProject) => ({ project: p, rc: requireComposition(p.compositions, into) });
    const caret = pins.get(bed.layers[0].id), word = words.find((w) => { const p = w.point ?? w.clipStartPoint; return p !== undefined && p.tauId === caret?.tauId && p.location === caret.location; });
    if (!word) { notDone.push(`${name}: the word it hangs on is not one`); continue; }
    const match = matcher({ project, rc }, now(after))(word);
    if ("why" in match) { notDone.push(`${name}: ${match.why}`); continue; }
    // on a copy, so that a bed that cannot go there leaves no space behind
    let trial = after;
    const says: string[] = [], not: string[] = [], made: string[] = [];
    for (const c of spacesUnder(rc, bed)) {
      if (opened.has(c.tauId)) continue;
      const w = firstWord(words, rc, c), what = `the space of ${c.space.toFixed(2)} s before ${said(w)}`, to = w ? matcher({ project, rc }, now(trial))(w) : { why: "nothing is said after it" };
      if ("why" in to) { not.push(`${name}: ${what}: ${to.why}`); continue; }
      try {
        const long = spaceBefore(now(trial).rc, compWords(trial, now(trial).rc), to.to);
        if (long > c.space + 0.005) { says.push(`${what}: there are ${long.toFixed(2)} s there already, and they stay`); continue; }
        const set = spaceSet(trial, into, to.to, Math.round(c.space * 100) / 100, false);
        trial = set.after;
        made.push(c.tauId);
        says.push(...set.did.map((d) => `space at ${d}`));
      } catch (e) {
        if (!(e instanceof Refused)) throw e;
        not.push(`${name}: ${what}: ${e.message}`);
      }
    }
    try {
      const target = now(trial), spot = matcher({ project, rc }, target)(word);
      if ("why" in spot) throw new Refused(spot.why);
      const start = plus(spot.to.time, bed.start - word.time), end = plus(start, bed.end - bed.start);
      const old = new Set(had.map((b) => b.id)), there = musicBeds(trial.doc, target.rc).find((b) => old.has(b.id) && b.start < end - 0.05 && b.end > start + 0.05);
      if (there) throw new Refused(`there is music there already, bed ${handle(there)} at ${at(there.start)}`);
      trial = applyEdits(trial, buildMusicCopy(trial, { from: comp, bed: bed.layers.map((l) => l.id), into, start }), { share: true });
      const done = now(trial), copy = musicBeds(trial.doc, done.rc).find((b) => Math.abs(b.start - start) < 2e-3 && !old.has(b.id));
      says.unshift(`${name} → ${copy ? handle(copy) : "bed"} at ${at(start)}, on ${said(word)}${match.take ? ` (another take: matched by the ${SAME_WORDS} words from there)` : ""}`);
      const [was, is] = [landingBy(bed, ends), copy && landingBy(copy, lineEnds(heardWords(trial, done.rc)))];
      if (was?.off != null && Math.abs(was.off) <= ON_LINE_S && is && (is.off === null || Math.abs(is.off) > ON_LINE_S)) says.push(`it does not land on a line there${is.off === null ? "" : `: ${Math.abs(is.off).toFixed(2)} s ${is.off < 0 ? "before" : "after"} one ends`}`);
      after = trial;
      did.push(...says);
      notDone.push(...not);
      for (const id of made) opened.add(id);
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      notDone.push(`${name}: ${e.message}`);
    }
  }
  if (!beds.length) did.push(`there is no music on "${comp}"`);
  return { after, did, notDone };
}
/** How long the space before a word is; 0 where its clip does not start with it. */
function spaceBefore(rc: ResolvedComposition, words: readonly CompWord[], word: CompWord): number {
  return wordBefore(words, word) ? 0 : voiceClips(rc).find((c) => c.tauId === rc.taus[word.tauIndex].id)?.space ?? 0;
}
