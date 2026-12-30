/**
 * bar-score-plan.ts — a score in bars and words, made into a bed under a composition.
 *
 *   in      a project, a composition, the beds of a score (lib/bar-score.ts), its recordings, and an ear: the
 *           speech of a stretch of the composition as samples
 *   out     the project with the talk moved onto its bars and the music laid under it, a row per bed, and the table
 *           of what happened when; or a refusal that says by how much something does not fit
 *   owns    where a pause is opened or closed so that a line's first sound is on its bar, how the pieces join, how
 *           their takes are brought to one loudness, and the volume line
 *   not     reading the sound (lib/audio/quiets.ts), where it comes from, saving (cli/music-add.ts)
 *
 * Nothing is taken from the words but which sound is meant: they are up to 0.35 s off it. Of a recording only quiet
 * is ever left out, and of the talk nothing.
 */
import { lowShare } from "./audio/low-share.js";
import { hearingOf, levelFrom, quietestIn, quietsIn, voiceLevel, type Hearing, type Quiet } from "./audio/quiets.js";
import { barSeconds, lastBar, type BarBed, type BarLine, type BarOver, type BarPiece } from "./bar-score.js";
import { pieceOf } from "./clip-piece.js";
import { earlier, later, plus, zero, type CompT, type RefT } from "./clock-types.js";
import { clipOut, clipSrc, compPlaces, type PlacedClip } from "./coordinate-clock.js";
import { buildMusicEdits, GAIN_MAX } from "./fst/music-edits.js";
import { kindOf, MUSIC_LEVELS, PHRASE_MOST, type MusicKind } from "./fst/music-limits.js";
import { placeNamed, wordNamed } from "./fst/music-ops.js";
import { musicBeds, OVER, type MusicBed } from "./fst/music-view.js";
import { spaceOfLength } from "./fst/space-edits.js";
import { ROOM_MAX_S } from "./fst/voice-lane.js";
import { mustGet } from "./maps.js";
import { applyBedsPlan, compWords, sliceKeyframes, type BedAsset, type CompWord, type Keyframe, type PlannedLayer } from "./music-beds.js";
import { cname, requireComposition } from "./pick-comp.js";
import { Refused } from "./refused.js";
import { spacerSpec } from "./spacer.js";
import { applyEdits } from "./store/apply-edits.js";
import type { Edit, TauSpec } from "./store/types.js";
import type { ResolvedComposition, ResolvedProject, Tau } from "./types.js";
import { formatTimeHundredths } from "./utils.js";

/** One recording of the score, in the project (or about to be). */
export interface BarTake extends BedAsset {
  pcm: Float32Array;
  /** the media refs of the same recording under other names */
  also?: string[];
}
/** The speech alone of a stretch of a composition. */
export type Listen = (project: ResolvedProject, comp: string, from: CompT, to: CompT) => Promise<Float32Array>;
export interface Ear {
  sr: number;
  listen: Listen;
  /** by the path the score gives */
  takes: ReadonlyMap<string, BarTake>;
}

/** What happens at an instant of a bed. */
export interface BarRow {
  at: CompT;
  bar: number;
  what: "music" | "over" | "line" | "lands" | "stops" | "gone" | "next";
  /** the first words of a line */
  text: string;
  /** s — the quiet before it, now and as it was */
  pause?: number;
  was?: number;
  /** dB beside the loud voice, just before and just after the cut the pause was changed at */
  cut?: [number, number];
  /** dB of the music beside the voice, there */
  music?: number;
}
export interface BarBedMade {
  comp: string;
  pre: ResolvedProject;
  after: ResolvedProject;
  start: CompT;
  bars: number;
  rows: BarRow[];
  /** dB: the voice, and the gain that puts the music where it was asked for beside it */
  levels: { voice: number; music: number; gain: number };
  /** s from the last word before the music's end to the next voice */
  toNext?: number;
  notes: string[];
  /** the scenes of its layers */
  layers: string[];
}

/** how many words of a line name it in the table */
const WORDS_SAID = 5;
const at = formatTimeHundredths;
const round = (x: number, by: number): number => Math.round(x * by) / by;
const ratio = (db: number): number => 10 ** (db / 20);

/** s — two pieces cross in this long. The app's fades are straight lines, which dip 3 dB where they meet in their
 *  middle. Laid so that they meet at 0.707 of each, the two are as loud together as one, within 0.7 dB, and the piece
 *  that comes in still starts on its bar. */
const FADE_S = 0.01;
const LAP_S = FADE_S * Math.SQRT2;
/** s — a stop on a bar line, and the end of a recording that rings on to it */
const STOP_FADE_S = 0.02;
const END_FADE_S = 0.3;

// ─── The talk ───────────────────────────────────────────────────────────────

/** s — what a closed pause keeps of the quiet beside each sound */
const KEEP_S = 0.05;
/** s — a clip is not cut shorter than this */
const LEAST_CLIP_S = 0.05;
/** s — closer than this to where it should be is there */
const THERE_S = 0.005;
/** s — how far from its word a sound can be */
const EARLY_S = 0.4, LATE_S = 0.5;

interface Beside { quiet: { from: CompT; to: CompT }; pcm: Float32Array; origin: CompT }

const mid = (rc: ResolvedComposition, w: CompWord): CompT => {
  const a = rc.taus[w.tauIndex].audioSegment;
  return a ? clipOut(a, compPlaces(rc.taus)[w.tauIndex].start, plus(w.word.startTime, (w.word.endTime - w.word.startTime) / 2)) : w.time;
};
const endOfComp = (rc: ResolvedComposition): CompT => plus(zero<CompT>(), rc.duration);
const quoted = (w: CompWord): string => `“${w.word.bare}”`;

class Talk {
  constructor(readonly comp: string, public project: ResolvedProject, private readonly ear: Ear, readonly hearing: Hearing) {}
  rc(): ResolvedComposition { return requireComposition(this.project.compositions, this.comp); }
  private end(): CompT { return endOfComp(this.rc()); }
  words(): CompWord[] { return compWords(this.project, this.rc()); }
  word(name: string): CompWord { return wordNamed(this.project, this.rc(), this.words(), name.replace(/^(word|end):/, "")); }

  /** The sound of a stretch, and its quiets on the composition's clock. */
  private async around(from: CompT, to: CompT): Promise<{ pcm: Float32Array; origin: CompT; quiets: Beside["quiet"][] }> {
    const origin = later(zero<CompT>(), from), end = earlier(this.end(), to);
    const pcm = await this.ear.listen(this.project, this.comp, origin, end);
    return { pcm, origin, quiets: quietsIn(pcm, this.ear.sr, this.hearing).map((q: Quiet) => ({ from: plus(origin, q.from), to: plus(origin, q.to) })) };
  }
  /** The quiet before a word: it ends where the word is first heard. */
  async before(w: CompWord): Promise<Beside> {
    const words = this.words(), i = words.findIndex((x) => x.time === w.time && x.word.startTime === w.word.startTime), prev = words[i - 1];
    const { quiets, ...sound } = await this.around(plus(prev?.time ?? zero<CompT>(), -1), plus(w.time, 2));
    const quiet = nearest(quiets.filter((q) => q.to - w.time > -EARLY_S && q.to - w.time < LATE_S), (q) => q.to - w.time);
    if (!quiet) throw new Refused(`there is no quiet before ${quoted(w)} at ${at(w.time)}: the words run into each other there, so no line can be moved and no music can start on it`);
    return { quiet, ...sound };
  }
  /** Where a word is last heard. */
  async endOf(w: CompWord, spoken: CompT): Promise<CompT> {
    const { quiets } = await this.around(plus(w.time, -1), plus(spoken, 3));
    const quiet = nearest(quiets.filter((q) => q.from - spoken > -EARLY_S && q.from - spoken < LATE_S), (q) => q.from - spoken);
    if (!quiet) throw new Refused(`there is no quiet after ${quoted(w)} at ${at(spoken)}: the talk goes straight on, so music cannot come in there`);
    return quiet.from;
  }

  /** The quiet before `w` made `by` seconds longer or shorter. Returns where it was cut. */
  move(w: CompWord, sound: Beside, by: number): CompT {
    const { quiet } = sound;
    const rc = this.rc(), words = this.words(), i = words.findIndex((x) => x.time === w.time && x.word.startTime === w.word.startTime), prev = words[i - 1];
    // a clip has the words most of which it plays, so a cut past the middle of one would put it on the wrong side
    const lo = later(plus(quiet.from, KEEP_S / 2), prev ? mid(rc, prev) : zero<CompT>()), hi = earlier(plus(quiet.to, -KEEP_S / 2), mid(rc, w));
    if (hi < lo) throw new Refused(`the words around ${quoted(w)} at ${at(w.time)} are timed too far from their sound to cut between them`);
    const within = compPlaces(rc.taus).filter((p) => p.end > p.start && p.start < quiet.to - 1e-6 && p.end > quiet.from + 1e-6);
    const space = within.find((p) => !p.tau.audioSegment?.mediaRefId);
    if (by > 0) {
      const long = by + (space ? space.end - space.start : 0);
      if (long > ROOM_MAX_S) throw new Refused(`${quoted(w)} would need a pause of ${long.toFixed(1)} s before it, and ${ROOM_MAX_S} is the most`);
      if (space) { this.edit(spaceOfLength(space.tau, long)); return space.start; }
      const cut = plus(sound.origin, quietestIn(sound.pcm, this.ear.sr, lo - sound.origin, hi - sound.origin));
      return this.open(within, cut, by);
    }
    return this.close(within, w, -by, later(lo, plus(quiet.from, KEEP_S)), earlier(hi, plus(quiet.to, -KEEP_S)), sound);
  }
  /** The composition made to last until the music is gone: Descript plays nothing past its last clip. A pause at its end
   *  that a bed taken off had (`mine`) is made to fit; another is only made longer. Says what it did. */
  until(end: CompT, mine: boolean): string | null {
    const last = compPlaces(this.rc().taus).filter((p) => p.end > p.start).at(-1);
    if (!last || (end <= last.end + THERE_S && (last.tau.audioSegment?.mediaRefId || !mine))) return null;
    if (last.tau.audioSegment?.mediaRefId) this.edit([{ type: "replaceTau", tauId: last.tau.id, newTaus: [pieceOf(last.tau.audioSegment, last.tau.audioSegment.offset, last.tau.audioSegment.duration, last.tau), spacerSpec(end - last.end)] }]);
    else if (Math.abs(end - last.end) <= THERE_S) return null;
    else this.edit(spaceOfLength(last.tau, Math.max(0, end - last.start)));
    return `the composition ends at ${at(end)}, when the music is gone: it ended at ${at(last.end)}`;
  }
  private edit(edits: Edit[]): void { this.project = applyEdits(this.project, edits, { share: true }); }

  private open(within: readonly PlacedClip<CompT, Tau>[], cut: CompT, seconds: number): CompT {
    const p = within.find((x) => x.start <= cut && x.end >= cut) ?? within[0], a = p.tau.audioSegment;
    if (!a) throw new Refused(`nothing plays at ${at(cut)}`);
    const src = clipSrc(a, p.start, cut), end = plus(a.offset, a.duration), room = spacerSpec(seconds), whole = pieceOf(a, a.offset, a.duration, p.tau);
    const near = LEAST_CLIP_S * (a.speed || 1), pieces: TauSpec[] = src - a.offset < near ? [room, whole] : end - src < near ? [whole, room] : [pieceOf(a, a.offset, src - a.offset, p.tau), room, pieceOf(a, src, end - src, p.tau)];
    this.edit([{ type: "replaceTau", tauId: p.tau.id, newTaus: pieces }]);
    return pieces[0] === room ? p.start : pieces[1] === room && pieces.length === 2 ? p.end : cut;
  }

  /** Shorter: first the pauses that were put in, then quiet of the recording. */
  private close(within: readonly PlacedClip<CompT, Tau>[], w: CompWord, by: number, lo: CompT, hi: CompT, sound: Beside): CompT {
    const spaces = within.filter((p) => !p.tau.audioSegment?.mediaRefId), had = spaces.reduce((s, p) => s + p.end - p.start, 0);
    const parts = within.filter((p) => p.tau.audioSegment?.mediaRefId).map((p) => ({ p, from: later(lo, p.start), to: earlier(hi, p.end) })).filter((x) => x.to > x.from);
    const [best] = [...parts].sort((a, b) => b.to - b.from - (a.to - a.from)), most = had + (best ? best.to - best.from : 0);
    if (by > most + THERE_S) throw new Refused(`${quoted(w)} comes ${by.toFixed(2)} s too late, and the pause before it can only give ${most.toFixed(2)} s: ${(by - most).toFixed(2)} s too much is said before it`);
    let left = by, cut = spaces[0]?.start ?? best?.from ?? lo;
    // the recording first, while its times still hold
    const tape = Math.max(0, by - had);
    if (tape > THERE_S && best) {
      const { p } = best, a = p.tau.audioSegment, level = (t: number) => levelFrom(sound.pcm, this.ear.sr, t - sound.origin - 0.01, 0.02);
      if (a) {
        let from = best.from, score = Infinity;
        for (let t = best.from; t + tape <= best.to + 1e-6; t = plus(t, 0.01)) { const s = Math.max(level(t), level(t + tape)); if (s < score - 0.5) { score = s; from = t; } }
        const src = clipSrc(a, p.start, from), on = plus(src, tape * (a.speed || 1)), end = plus(a.offset, a.duration), least = 1e-3;
        this.edit([{ type: "replaceTau", tauId: p.tau.id, newTaus: [...(src - a.offset > least ? [pieceOf(a, a.offset, src - a.offset, p.tau)] : []), ...(end - on > least ? [pieceOf(a, on, end - on, p.tau)] : [])] }]);
        cut = from;
      }
      left -= tape;
    }
    for (const s of spaces) {
      const long = s.end - s.start, off = Math.min(long, left);
      if (off <= 0) continue;
      this.edit(spaceOfLength(s.tau, long - off < THERE_S ? 0 : long - off));
      left -= off;
    }
    return cut;
  }
}
const nearest = <T>(all: readonly T[], off: (x: T) => number): T | undefined => [...all].sort((a, b) => Math.abs(off(a)) - Math.abs(off(b)))[0];

// ─── The music ──────────────────────────────────────────────────────────────

/** s into its recording where a piece starts. */
const pieceFrom = (p: BarPiece | BarOver, bar: number): RefT => plus(zero<RefT>(), p.firstBeat + p.bar * bar);
/** Does `q` go straight on from `p`? */
const meets = (p: BarPiece, q: BarPiece | undefined): boolean => q !== undefined && Math.abs(p.on + p.bars - q.on) < 1e-6;

/** The pieces as layers, `at` in seconds from the start of the bed, each at its own gain times `gain`. */
export function layPieces(bed: BarBed, takes: ReadonlyMap<string, Pick<BarTake, "mediaRefId" | "duration" | "label">>, gain = 1): PlannedLayer[] {
  const bar = barSeconds(bed), { pieces, ring } = bed;
  return pieces.map((p, i) => {
    const take = mustGet(takes, p.file, "recording"), from = pieceFrom(p, bar), long = p.bars * bar;
    mustReach(p, take, bed, `piece ${i + 1}`);
    const on = meets(p, pieces.at(i + 1));
    const plays = p.toEnd ? Math.min(take.duration - from, ring ? long + ring.goneBy : Infinity) : Math.min(take.duration - from, long + (on ? LAP_S : 0));
    const fadeOut = p.toEnd ? Math.min(END_FADE_S, (plays - long) / 2) : on ? FADE_S : STOP_FADE_S;
    return {
      asset: p.file, mediaRefId: take.mediaRefId, label: take.label, name: `${take.label.replace(/\.\w+$/, "")}, bar ${round(p.bar, 100)}`,
      at: p.on * bar, offset: from, duration: plays, gain: gain * ratio(p.gain), fadeIn: i > 0 && meets(pieces[i - 1], p) ? FADE_S : 0.005, fadeOut, keyframes: [],
    };
  });
}

/** Refuses a piece that plays past the end of its recording. */
function mustReach(p: BarPiece | BarOver, take: Pick<BarTake, "duration" | "label">, bed: BarBed, what: string): void {
  const bar = barSeconds(bed), need = pieceFrom(p, bar) + p.bars * bar + (p.toEnd ? 0.05 : 0);
  if (need > take.duration + 0.02) throw new Refused(`${what}: bar ${p.bar + p.bars} of ${take.label} is ${(need - take.duration).toFixed(2)} s past its end (${take.duration.toFixed(2)} s, ${((take.duration - p.firstBeat) / bar).toFixed(1)} bars at ${bed.bpm} bpm)`);
}

/** The layers on top, `at` from the start of the bed. `gain` is what the pieces have, whose level is `music` dB. */
function layOver(bed: BarBed, { sr, takes }: Sounds, gain: number, music: number): PlannedLayer[] {
  const bar = barSeconds(bed), land = lastBar(bed) * bar;
  return bed.over.map((o, i) => {
    const take = mustGet(takes, o.file, "recording"), from = pieceFrom(o, bar), long = o.bars * bar, at = o.on * bar;
    mustReach(o, take, bed, `over ${i + 1}`);
    // it dies with the last note, where that dies
    const most = Math.min(take.duration - from, bed.ring ? Math.max(0, land + bed.ring.goneBy - at) : Infinity);
    if (most < 0.05) throw new Refused(`over ${i + 1}: comes in on bar ${o.on}, when the last note is gone`);
    const plays = o.toEnd ? most : Math.min(most, long), own = levelFrom(take.pcm, sr, from, plays);
    const fadeIn = Math.min(o.fadeIn, plays / 2), fadeOut = Math.min(o.fadeOut ?? (o.toEnd ? END_FADE_S : STOP_FADE_S), plays / 2);
    return { asset: o.file, mediaRefId: take.mediaRefId, label: take.label, name: `${OVER}${take.label.replace(/\.\w+$/, "")}, bar ${round(o.bar, 100)}`, at, offset: from, duration: plays, gain: gain * ratio(music + o.level - own), fadeIn, fadeOut, keyframes: [] };
  });
}

type Sounds = Pick<Ear, "sr" | "takes">;
/** Pieces of bars, by the recording: one that is there under two paths is one take. */
function byTake(bed: BarBed, { takes }: Sounds): { take: BarTake; pieces: BarPiece[] }[] {
  const by = new Map<string, { take: BarTake; pieces: BarPiece[] }>();
  for (const p of bed.pieces) {
    const take = mustGet(takes, p.file, "recording"), had = by.get(take.mediaRefId);
    if (had) had.pieces.push(p);
    else by.set(take.mediaRefId, { take, pieces: [p] });
  }
  return [...by.values()];
}
/** dB — several stretches together, by how long each is. */
const together = (parts: readonly { db: number; bars: number }[]): number => 10 * Math.log10(parts.reduce((s, x) => s + x.bars * 10 ** (x.db / 10), 0) / parts.reduce((s, x) => s + x.bars, 0));
const signed = (db: number): string => `${db < 0 ? "−" : "+"}${Math.abs(db).toFixed(1)}`;
const said = (n: number): string => String(round(n, 100));

/** dB — a take evened out by this much, whose own gain goes the same way by as much, was likely evened out by hand. */
const TWICE_DB = 1.5;

/** dB — the least of the gains a score gives the bars of a take. */
const handGain = (pieces: readonly BarPiece[]): number => pieces.filter((p) => p.bars > 0).map((p) => p.gain).reduce((a, b) => (Math.abs(b) < Math.abs(a) ? b : a));

/** The bed with its takes brought to the loudness of the first, each by the bars of it that play; `gain` stays on top.
 *  A last note alone says nothing of its take. */
export function matchTakes(bed: BarBed, ear: Sounds): { bed: BarBed; notes: string[] } {
  if (!bed.match) return { bed, notes: [] };
  const bar = barSeconds(bed), notes: string[] = [], by = new Map<BarPiece, number>();
  const heard = byTake(bed, ear).map(({ take, pieces }) => {
    const parts = pieces.filter((p) => p.bars > 0).map((p) => ({ bars: p.bars, db: levelFrom(take.pcm, ear.sr, pieceFrom(p, bar), p.bars * bar) }));
    return { take, pieces, db: parts.length ? together(parts) : null };
  });
  const first = heard.find((t) => t.db !== null);
  if (!first || first.db === null || heard.length < 2) return { bed, notes };
  for (const t of heard) {
    if (t === first) continue;
    if (t.db === null) { notes.push(`${t.take.label}: only its last note plays, which is not matched to ${first.take.label}; "gain" sets it`); continue; }
    const even = round(first.db - t.db, 10);
    if (!even) continue;
    for (const p of t.pieces) by.set(p, even);
    notes.push(`${t.take.label} is ${Math.abs(even).toFixed(1)} dB ${even < 0 ? "louder" : "quieter"} than ${first.take.label} over the bars that play, so it gets ${signed(even)} dB`);
    const hand = round(handGain(t.pieces) - handGain(first.pieces), 10);
    if (Math.abs(even) >= TWICE_DB && Math.abs(hand) >= TWICE_DB && Math.sign(hand) === Math.sign(even)) notes.push(`the score's own gain of ${signed(hand)} dB beside ${first.take.label} comes on top of that. If it was there to even the takes out, take it out, or say "match": false`);
  }
  return { bed: { ...bed, pieces: bed.pieces.map((p) => ({ ...p, gain: p.gain + (by.get(p) ?? 0) })) }, notes };
}

/** bars — a take is looked at in phrases of this many, and a rest shorter than the least goes with the one before it */
const PHRASE_BARS = 4, PHRASE_LEAST = 2;
/** Bars that are much louder or quieter than the rest of what plays of their take, where no gain says that somebody knows. */
export function unevenBars(bed: BarBed, ear: Sounds): string[] {
  const bar = barSeconds(bed);
  return byTake(bed, ear).flatMap(({ take, pieces }) => {
    const phrases = pieces.filter((p) => p.bars >= PHRASE_LEAST).flatMap((p) => {
      const n = Math.max(1, Math.floor(p.bars / PHRASE_BARS) + (p.bars % PHRASE_BARS >= PHRASE_LEAST ? 1 : 0));
      return Array.from({ length: n }, (_, i) => {
        const from = p.bar + i * PHRASE_BARS, bars = i === n - 1 ? p.bar + p.bars - from : PHRASE_BARS;
        return { p, from, bars, db: levelFrom(take.pcm, ear.sr, plus(zero<RefT>(), p.firstBeat + from * bar), bars * bar) + p.gain };
      });
    });
    const usual = middle(phrases), seen = new Set<string>();
    return phrases.flatMap(({ p, from, bars, db }) => {
      const off = db - usual, name = `bars ${said(from)}–${said(from + bars)}`;
      if (p.gain !== 0 || Math.abs(off) <= PHRASE_MOST || seen.has(name)) return [];
      seen.add(name);
      return [`${name} of ${take.label} are ${Math.abs(off).toFixed(1)} dB ${off > 0 ? "louder" : "quieter"} than most of what plays of it. If that is not meant, "gain": ${(-off).toFixed(1)} on a piece of just those bars evens it out`];
    });
  });
}
/** The level half of the bars are under. */
function middle(phrases: readonly { db: number; bars: number }[]): number {
  const all = [...phrases].sort((a, b) => a.db - b.db), half = all.reduce((s, x) => s + x.bars, 0) / 2;
  let n = 0;
  for (const x of all) if ((n += x.bars) >= half) return x.db;
  return 0;
}

/** Whether what plays is mostly bass. */
function kindOfBed(bed: BarBed, { sr, takes }: Sounds): MusicKind {
  const bar = barSeconds(bed);
  return kindOf(lowShare(bed.pieces.map((p) => { const from = pieceFrom(p, bar) * sr; return mustGet(takes, p.file, "recording").pcm.subarray(Math.round(from), Math.round(from + Math.max(1, p.bars * bar) * sr)); }), sr));
}
/** The levels of a bed: the score's, and what music of its kind is given where that says nothing. */
export type Levels = Required<BarBed["level"]>;
export const levelsFor = ({ level }: Pick<BarBed, "level">, kind: MusicKind): Levels => ({ ...MUSIC_LEVELS[kind].aim, ...level });

/** How loud the pieces are over their bars, each at its own gain. */
function musicLevel(bed: BarBed, { sr, takes }: Sounds): number {
  const bar = barSeconds(bed);
  let sum = 0, long = 0;
  for (const p of bed.pieces) {
    // of a last note with no bars before it, its first second
    const seconds = p.bars * bar || Math.min(1, mustGet(takes, p.file, "recording").duration - pieceFrom(p, bar));
    if (!p.bars && bed.pieces.length > 1) continue;
    sum += seconds * 10 ** ((levelFrom(mustGet(takes, p.file, "recording").pcm, sr, pieceFrom(p, bar), seconds) + p.gain) / 10);
    long += seconds;
  }
  return 10 * Math.log10(sum / long);
}

/** The volume line, in seconds from the start of the bed: 1 while nobody speaks for `quiet` s or more, `under` beneath
 *  the talk, over in `ramp` s and down again as the voice starts; and the last note dying. `talk`: its sounds. */
export function volumeLine(bed: BarBed, levels: Levels, talk: readonly { from: number; to: number }[], length: number): Keyframe[] {
  const { alone, under, quiet, ramp } = levels, low = ratio(under - alone), points: Keyframe[] = [];
  const lines: { from: number; to: number }[] = [];
  for (const s of talk) {
    const last = lines[lines.length - 1];
    if (last && s.from - last.to < quiet) last.to = Math.max(last.to, s.to);
    else lines.push({ ...s });
  }
  lines.forEach((l, i) => {
    if (l.to <= 0) return; // over before the music starts, which then starts at its level
    const before = i ? l.from - lines[i - 1].to : Infinity, after = i < lines.length - 1 ? lines[i + 1].from - l.to : Infinity;
    points.push({ offset: l.from - Math.min(ramp, before / 2), value: 1 }, { offset: l.from, value: low }, { offset: l.to, value: low }, { offset: l.to + Math.min(ramp, after / 2), value: 1 });
  });
  const land = lastBar(bed) * barSeconds(bed), { ring } = bed;
  const dying = (t: number): number => (ring ? Math.max(0, Math.min(1, 1 - (t - land - ring.dieFrom) / (ring.goneBy - ring.dieFrom))) : 1);
  const times = [0, length, ...points.map((p) => p.offset), ...(ring ? [land + ring.dieFrom, land + ring.goneBy] : [])];
  // two lines multiplied are a curve: a point between
  if (ring) for (let i = 1; i < 4; i++) times.push(land + ring.dieFrom + ((ring.goneBy - ring.dieFrom) * i) / 4);
  const all = [...new Set(times.filter((t) => t >= 0 && t <= length + 1e-9).map((t) => round(Math.min(t, length), 1e4)))].sort((a, b) => a - b);
  const line = all.map((t) => ({ offset: t, value: round(lineAt(points, t) * dying(t), 1e4) }));
  return line.filter((p, i) => i === 0 || i === line.length - 1 || !between(line[i - 1], p, line[i + 1]));
}
const lineAt = (points: readonly Keyframe[], t: number): number => {
  const i = points.findIndex((p) => p.offset >= t);
  if (!points.length || i === 0) return points[0]?.value ?? 1;
  if (i < 0) return points[points.length - 1].value;
  const a = points[i - 1], b = points[i];
  return b.offset === a.offset ? b.value : a.value + ((t - a.offset) / (b.offset - a.offset)) * (b.value - a.value);
};
const between = (a: Keyframe, p: Keyframe, b: Keyframe): boolean => Math.abs(p.value - (a.value + ((p.offset - a.offset) / (b.offset - a.offset)) * (b.value - a.value))) < 1e-4;

// ─── One bed ────────────────────────────────────────────────────────────────

/** Every word and place the score names is there: known before any sound is fetched. */
export function checkNames(project: ResolvedProject, comp: string, beds: readonly BarBed[]): void {
  const rc = requireComposition(project.compositions, comp), words = compWords(project, rc);
  for (const [i, bed] of beds.entries()) {
    const where = beds.length > 1 ? `bed ${i + 1}: ` : "", said = [...bed.talk, ...(bed.next ? [bed.next] : [])];
    const times = said.map((l) => wordNamed(project, rc, words, l.word.slice(5)).time);
    placeNamed(project, rc, bed.in);
    times.forEach((t, k) => { if (k && t <= times[k - 1]) throw new Refused(`${where}${said[k].word} is said at ${at(t)}, before ${said[k - 1].word} at ${at(times[k - 1])}: lines go in the order they are said. Another one of that word may be meant: word:<w>#<n>`); });
    const bars = said.flatMap((l) => (l.bar === undefined ? [] : [l]));
    bars.forEach((l, k) => { const prev = bars[k - 1]; if (prev && (l.bar ?? 0) <= (prev.bar ?? 0)) throw new Refused(`${where}${l.word} is on bar ${l.bar}, and ${prev.word}, which is said before it, on bar ${prev.bar}`); });
  }
}

/** s — how much of the talk on each side of a bed says how loud the voice is */
const VOICE_REACH_S = 20;

const span = (bed: MusicBed, from: CompT, to: CompT): boolean => bed.start < to - 0.05 && bed.end > from + 0.05;
const without = (project: ResolvedProject, comp: string, bed: MusicBed): ResolvedProject =>
  applyEdits(project, buildMusicEdits(project, { op: "music", comp, bed: bed.layers.map((l) => l.id), change: { do: "remove" } }), { share: true });
const bedsOn = (project: ResolvedProject, comp: string): MusicBed[] => musicBeds(project.doc, requireComposition(project.compositions, comp));

/** The beds of a score, one after the other, each on what the one before it left. */
export async function planBarScore(project: ResolvedProject, comp: string, beds: readonly BarBed[], ear: Ear, opts: { replace?: boolean } = {}): Promise<BarBedMade[]> {
  const made: BarBedMade[] = [];
  let cur = project;
  for (const [i, bed] of beds.entries()) {
    try {
      const one = await planBed(cur, comp, bed, i, ear, { ...opts, mine: new Set(made.flatMap((m) => m.layers)) });
      made.push(one);
      cur = one.after;
    } catch (e) {
      throw e instanceof Refused && beds.length > 1 ? new Refused(`bed ${i + 1}: ${e.message}`) : e;
    }
  }
  return made;
}

async function planBed(project: ResolvedProject, comp: string, asked: BarBed, index: number, ear: Ear, { replace = false, mine }: { replace?: boolean; mine: ReadonlySet<string> }): Promise<BarBedMade> {
  const { bed, notes } = matchTakes(asked, ear), levels = levelsFor(bed, kindOfBed(bed, ear));
  notes.push(...unevenBars(asked, ear));
  const bar = barSeconds(bed), refs = new Set(bed.pieces.flatMap((p) => { const t = mustGet(ear.takes, p.file, "recording"); return [t.mediaRefId, ...(t.also ?? [])]; }));
  const rc0 = requireComposition(project.compositions, comp), spoken = placeNamed(project, rc0, bed.in);
  const music = musicLevel(bed, ear), length = Math.max(...[...layPieces(bed, ear.takes), ...layOver(bed, ear, 1, music)].map((l) => l.at + l.duration));

  // the bed this score laid before, and with `replace` any other there
  const lastClip = (): PlacedClip<CompT, Tau> | undefined => compPlaces(rc0.taus).filter((p) => p.end > p.start).at(-1);
  let cur = project, tail = false;
  const isMine = (b: MusicBed): boolean => b.layers.some((l) => mine.has(l.id));
  for (const old of bedsOn(project, comp)) {
    if (isMine(old) || !span(old, plus(spoken, bed.inGap), plus(spoken, bed.inGap + length))) continue;
    if (!replace && !old.layers.slice(0, old.line).some((l) => refs.has(l.ref))) continue;
    cur = without(cur, comp, old);
    tail ||= old.end > (lastClip()?.start ?? Infinity);
    notes.push(`takes the place of the bed at ${at(old.start)}–${at(old.end)}`);
  }

  const wide = await ear.listen(cur, comp, later(zero<CompT>(), plus(spoken, -VOICE_REACH_S)), earlier(endOfComp(rc0), plus(spoken, length + VOICE_REACH_S)));
  const hearing = hearingOf(wide, ear.sr);
  if (!hearing) throw new Refused(`nobody is heard around ${at(spoken)}`);
  const talk = new Talk(comp, cur, ear, hearing);
  const named = typeof bed.in === "string" ? /^(word|end):/.exec(bed.in)?.[1] : undefined;
  const heard = named === undefined ? spoken : named === "end" ? await talk.endOf(talk.word(String(bed.in)), spoken) : (await talk.before(talk.word(String(bed.in)))).quiet.to;
  const start = plus(heard, bed.inGap);
  if (start < 0) throw new Refused(`the music would start ${(-start).toFixed(2)} s before the composition does`);

  const rows: BarRow[] = [], touched = new Set<string>();
  const place = async (line: BarLine, what: "line" | "next"): Promise<void> => {
    const w = talk.word(line.word), sound = await talk.before(w), { quiet } = sound, was = quiet.to - quiet.from;
    const to = line.bar === undefined ? plus(quiet.from, line.after ?? 0) : plus(start, line.bar * bar), by = to - quiet.to;
    const row: BarRow = { at: to, bar: round((to - start) / bar, 100), what, text: "", pause: was + by, was };
    if (Math.abs(by) > THERE_S) {
      if (to < quiet.from && line.bar !== undefined) throw new Refused(`${quoted(w)} cannot start on bar ${line.bar}: the talk before it is not over until bar ${((quiet.from - start) / bar).toFixed(2)}, ${(quiet.from - to).toFixed(2)} s later`);
      const cut = talk.move(w, sound, by), level = (t: number) => Math.round(levelFrom(sound.pcm, ear.sr, t - sound.origin, 0.02) - hearing.voice);
      row.cut = [level(cut - 0.02), level(cut)];
    }
    const words = talk.words(), i = words.findIndex((x) => x.word.startTime === w.word.startTime && x.time > to - 1 && x.time < to + 1);
    row.text = words.slice(i, i + WORDS_SAID).map((x) => x.word.formatted).join(" ");
    touched.add(talk.rc().taus[words[i]?.tauIndex]?.id ?? "");
    rows.push(row);
  };
  for (const line of bed.talk) await place(line, "line");
  if (bed.next) await place(bed.next, "next");

  // what is heard now, not what was meant to be
  const end = plus(start, length);
  const longer = talk.until(end, tail);
  if (longer) notes.push(longer);
  const rc = talk.rc(), from = later(zero<CompT>(), plus(start, -VOICE_REACH_S)), pcm = await ear.listen(talk.project, comp, from, earlier(endOfComp(rc), plus(end, VOICE_REACH_S)));
  const voice = voiceLevel(pcm, ear.sr, hearing), quiets = quietsIn(pcm, ear.sr, hearing).map((q) => ({ from: from + q.from - start, to: from + q.to - start }));
  if (voice === null) throw new Refused(`nobody is heard around ${at(start)}`);
  for (const r of rows) {
    const heardAt = nearest(quiets, (q) => q.to - (r.at - start))?.to ?? Infinity, off = heardAt - (r.at - start);
    if (Math.abs(off) > 0.03) notes.push(`“${r.text}” is heard ${Math.abs(off).toFixed(2)} s ${off > 0 ? "after" : "before"} where it was put, ${at(r.at)}`);
  }
  const over = from - start + pcm.length / ear.sr;
  const sounds = [from - start, ...quiets.map((q) => q.to)].map((t, i) => ({ from: t, to: quiets[i]?.from ?? over })).filter((x) => x.to - x.from > 0.02);

  const gain = ratio(voice + levels.alone - music), flat = [...layPieces(bed, ear.takes, gain), ...layOver(bed, ear, gain, music)];
  const loudest = Math.max(...flat.map((l) => l.gain)), quietest = flat.find((l) => l.gain === loudest);
  if (loudest > GAIN_MAX) throw new Refused(`${quietest?.label ?? "a recording"} is too quiet: it would need ${(20 * Math.log10(loudest)).toFixed(1)} dB more to be as loud as the score has it, and ${(20 * Math.log10(GAIN_MAX)).toFixed(0)} is the most. Make the file louder`);
  const line = volumeLine(bed, levels, sounds, length), layers = flat.map((l) => ({ ...l, keyframes: sliceKeyframes(line, l.at, l.duration) }));
  const others = bedsOn(talk.project, comp).filter((b) => span(b, start, end));
  if (others.length) throw new Refused(`there is music there already, at ${others.map((b) => `${at(b.start)}–${at(b.end)}`).join(" and ")}: \`descript music remove\` it first, or pass --replace`);
  const planned = { comp: cname(rc), compositionId: rc.composition.id, beds: [{ index, spec: { at: start, clips: [] }, atTime: start, gap: 0, anchorMode: "bed" as const, layers, length, warnings: [] }] };
  const after = applyBedsPlan(talk.project, planned, { share: true }).project;

  const levelAt = (t: number): number => round(levels.alone + 20 * Math.log10(Math.max(1e-6, lineAt(line, t))), 10);
  for (const r of rows) if (r.at < end) r.music = levelAt(r.at - start);
  const land = lastBar(bed), rings = bed.pieces[bed.pieces.length - 1].toEnd, t = plus(start, land * bar);
  const all: BarRow[] = [
    { at: start, bar: 0, what: "music", text: "", music: levelAt(0) }, ...rows,
    ...flat.flatMap((l): BarRow[] => (l.name.startsWith(OVER) ? [{ at: plus(start, l.at), bar: round(l.at / bar, 100), what: "over", text: l.name.slice(OVER.length) }] : [])),
    { at: t, bar: land, what: rings ? "lands" : "stops", text: "", ...(rings ? { music: levelAt(land * bar) } : {}) },
    ...(rings ? [{ at: end, bar: round((end - start) / bar, 100), what: "gone" as const, text: "" }] : []),
  ];
  for (const p of compPlaces(rc.taus)) {
    const i = rc.taus.findIndex((x) => x.id === p.tau.id), next = rc.taus.slice(i + 1).find((x) => x.audioSegment);
    if (p.end > p.start && !p.tau.audioSegment?.mediaRefId && p.start > start && p.start < end && next && !touched.has(next.id)) notes.push(`a pause of ${(p.end - p.start).toFixed(2)} s at ${at(p.start)} was there already, and no line of the score is after it: it stays`);
  }
  const had = new Set((talk.project.doc.pinScenes ?? []).map((s) => s.id)), lastRow = rows.find((r) => r.what === "next");
  return {
    comp: cname(rc), pre: project, after, start, bars: land, rows: all.sort((a, b) => a.at - b.at), notes, layers: (after.doc.pinScenes ?? []).flatMap((s) => (had.has(s.id) ? [] : [s.id])),
    levels: { voice: round(voice, 10), music: round(music, 10), gain: round(20 * Math.log10(gain), 10) }, ...(lastRow?.pause === undefined ? {} : { toNext: lastRow.pause }),
  };
}

/** The table a dry run prints. */
export function barTable(made: BarBedMade): string[] {
  const said: Record<BarRow["what"], (r: BarRow) => string> = {
    music: () => "music in", over: (r) => `over it: ${r.text}`, line: (r) => `“${r.text} …”`, next: (r) => `“${r.text} …” (next voice)`, lands: () => "last note lands", stops: () => "music stops", gone: () => "music gone",
  };
  const db = (x: number | undefined): string => (x === undefined ? "" : x < -60 ? "off" : x.toFixed(1).replace("-", "−"));
  const cells = made.rows.map((r) => [at(r.at), r.bar.toFixed(2), r.pause === undefined ? "" : `${r.pause.toFixed(2)} (was ${(r.was ?? 0).toFixed(2)})`, db(r.music), r.cut ? r.cut.map((c) => String(c).replace("-", "−")).join("/") : "", said[r.what](r)]);
  const table = [["time", "bar", "pause before", "music dB", "cut dB", ""], ...cells], wide = table[0].map((_, i) => Math.max(...table.map((row) => row[i].length)));
  return [
    ...table.map((row) => row.map((c, i) => (i === row.length - 1 ? c : c.padEnd(wide[i]))).join("  ").trimEnd()),
    ...(made.toNext === undefined ? [] : [`last word to the next voice: ${made.toNext.toFixed(2)} s`]),
    `voice ${db(made.levels.voice)} dB, the recording ${db(made.levels.music)} dB, so it plays at ${db(made.levels.gain)} dB; music and cuts are given beside the voice`,
    ...made.notes.map((n) => `note: ${n}`),
  ];
}
