/**
 * lib/episode/takes.ts — which place on the tape a draft's line means, and saying so.
 *
 * A line's words can be on the tape several times: a script is read with retakes, and people
 * say a thing twice. What a line means is what the build does with it (lib/build/place-lines.ts).
 * This asks the build's own matcher, so there is one rule, for every source. The tape asked is the
 * whole recording. A build also leaves out what some composition has struck, but a new line has to be
 * found whether or not anything plays it.
 *
 * Going out of a composition, a line whose clip plays another place than that gets a `{@t}`, and
 * only such a line does.
 */

import type { RefT } from "../clock-types.js";
import { draftModel, type DraftModel, type DraftModelLine } from "../build/draft-model.js";
import type { Outcomes } from "../build/line-outcome.js";
import { MAX_INTRA_MATCH_GAP_SECONDS } from "../build/match-quote.js";
import { guessOf, type Guess } from "../build/repeats.js";
import { resolveOverlaps } from "../build/overlap.js";
import { placeLines } from "../build/place-lines.js";
import { routeWords, type RouteWords } from "../build/route-words.js";
import type { Unplaced } from "../build/unplaced.js";
import { UNLABELLED, type ScriptSegment } from "../script.js";
import { asSpeakerId, matchEnd, type AlignmentWord, type SpeakerRoute } from "../types.js";
import { alignDraft } from "./comp-to-draft.js";
import type { LineReader } from "./sources.js";
import { getOrMake, mustGet, pushTo } from "../maps.js";
import { placeDraft, type Piece } from "./sync-text.js";
import { wordKeys } from "../word-key.js";
import { leavesLine, wordsIn, type Tape, type TapeSource } from "./tape.js";

/** Tape tokens, first and last. */
export type Take = readonly [number, number];

/** Where a piece is in a draft: its line (index into the file's lines) and its number on it. */
export const pieceKey = (line: number, k: number): string => `${line}|${k}`;

/** The recordings of a tape as the build's matcher takes them. */
interface Voices {
  /** by speaker, as a line is read (`LineReader`): one for each source they talk in */
  routes: Map<string, SpeakerRoute[]>;
  sourceOf: Map<SpeakerRoute, TapeSource>;
  words: RouteWords;
}

const voicesOf = new WeakMap<Tape, Voices>();

/** Who talks on the tape, each in their recordings. */
function voices(tape: Tape): Voices {
  return getOrMake(voicesOf, tape, () => {
    const routes = new Map<string, SpeakerRoute[]>();
    const sourceOf = new Map<SpeakerRoute, TapeSource>();
    for (const source of tape.sources) {
      const { seq, from } = source;
      if (!seq) continue;
      // (as many as the tape has: its words are the text's, not the timed ones beside it)
      // each speaker's words, by the voice id the sequence has on them: the most used is theirs
      const ids = new Map<string, Map<string, number>>();
      seq.formattedWords.flatMap((w) => wordKeys(w.formatted).map(() => w.speaker?.speakerId)).forEach((id, i) => {
        const of = getOrMake(ids, tape.toks[from + i].spk, () => new Map<string, number>());
        if (id) of.set(id, (of.get(id) ?? 0) + 1);
      });
      for (const [spk, count] of ids) {
        const voice = [...count].sort((a, b) => b[1] - a[1])[0]?.[0];
        const route: SpeakerRoute = { sequenceName: seq.transcript.name ?? "sequence", mediaRefId: seq.mediaRef.id, alignment: seq.alignment as AlignmentWord<RefT>[], chunks: [], confidence: 1, ...(voice ? { speakerId: asSpeakerId(voice) } : {}), ...(spk === UNLABELLED ? { oneVoice: true } : {}) };
        sourceOf.set(route, source);
        pushTo(routes, spk, route);
      }
    }
    return { routes, sourceOf, words: routeWords(sourceOf.keys(), tape.sources.flatMap((s) => s.seq ?? [])) };
  });
}

/** What the pieces of a draft's tape lines (`pieceKey`) mean. */
export interface Meant {
  takes: Map<string, Take>;
  /** a piece the matcher cannot place, and why */
  why: Map<string, Unplaced>;
  /** a piece that went to the nearest of its places, with no line around it that says which */
  guessed: Map<string, Guess>;
  /** a piece whose audio, from its start, plays in a line near it as well: a build plays that once */
  playsOnce: Set<string>;
}

const quiet = () => {};

/** A draft's lines where the build would place them on the tape, before overlaps are settled. */
export async function placeOnTape(tape: Tape, draft: string): Promise<{ model: DraftModel; speech: ScriptSegment[]; outcomes: Outcomes }> {
  const { routes, words } = voices(tape);
  const model = draftModel(draft);
  const speech = model.segments.filter((s) => s.type === "speech");
  return { model, speech, outcomes: await placeLines(model.segments, routes, words, { say: quiet }) };
}

export async function meantTakes(tape: Tape, draft: string, read: LineReader): Promise<Meant> {
  const out: Meant = { takes: new Map(), why: new Map(), guessed: new Map(), playsOnce: new Set() };
  const { routes, sourceOf } = voices(tape);
  const { model: { lines, segments }, outcomes } = await placeOnTape(tape, draft);
  const { outcomes: built } = resolveOverlaps(outcomes, quiet);
  for (const l of lines) {
    const spk = read(l);
    if (spk === undefined || !routes.has(spk)) continue;
    l.pieces.forEach((p, k) => {
      const o = outcomes.get(segments[p.seg]);
      if (o?.kind === "unplaced") out.why.set(pieceKey(l.first - 1, k), o.why);
      if (o?.kind !== "placed") return;
      const guess = guessOf(o);
      if (guess) out.guessed.set(pieceKey(l.first - 1, k), guess);
      const b = built.get(segments[p.seg]);
      if (b?.kind !== "placed" || b.match.startTime !== o.match.startTime) out.playsOnce.add(pieceKey(l.first - 1, k));
      const toks = wordsIn(tape, mustGet(sourceOf, o.route, "source"), o.match.startTime, matchEnd(o.match)).filter((t) => tape.toks[t].spk === spk);
      if (toks.length) out.takes.set(pieceKey(l.first - 1, k), [toks[0], toks[toks.length - 1]]);
    });
  }
  return out;
}

export interface TakeDiff {
  line: DraftModelLine;
  k: number;
  /** its first played word, counted among the draft's words: a pin or a split changes no word, so this stays */
  first: number;
  /** the tape words the composition plays for the piece, in order */
  plays: number[];
  /** which of the piece's words each of them is (a filler that was cut is in neither) */
  word: number[];
  /** what the draft means by it; undefined when it is found nowhere */
  means?: Take;
  /** the matcher finds it nowhere: it runs over a break in the tape with no ` ... ` there */
  nowhere?: true;
}

/** What the draft's pieces mean, and the ones the composition plays from another place than that, or that
 *  mean none. Only pieces whose words it does play: missing words are a difference of words, not of takes. */
export async function takeDiffs(tape: Tape, draft: string, played: readonly number[], read: LineReader): Promise<{ meant: Meant; diffs: TakeDiff[] }> {
  const placed = placeDraft(tape, draft, read);
  const { said } = alignDraft(tape, placed, played);
  const of = new Map<Piece, { first: number; plays: number[]; word: number[] }>();
  let n = 0;
  said.forEach((d, i) => {
    n = i > 0 && said[i - 1].piece === d.piece ? n + 1 : 0;
    if (d.tok < 0) return;
    const p = getOrMake(of, d.piece, () => ({ first: i, plays: [], word: [] }));
    p.plays.push(d.tok);
    p.word.push(n);
  });
  const { routes } = voices(tape);
  const meant = await meantTakes(tape, draft, read), { takes: means, why } = meant;
  const diffs = [...placed.perLine.values()].flatMap(({ model: line, pieces }) =>
    pieces.flatMap((piece, k): TakeDiff[] => {
      const { first, plays, word } = of.get(piece) ?? { first: 0, plays: [], word: [] };
      const spk = read(line);
      // a word outside their sources is a clip apart from the tape that says the line: no take of it
      if (spk === undefined || !routes.has(spk) || !plays.length || plays.some((t) => !tape.sources.some((s) => t >= s.from && t < s.to))) return [];
      const key = pieceKey(line.first - 1, k);
      const m = means.get(key);
      const nowhere = why.has(key);
      return m && plays.every((t, i) => t >= m[0] && t <= m[1] && (i === 0 || t > plays[i - 1])) ? [] : [{ line, k, first, plays, word, ...(m ? { means: m } : {}), ...(nowhere ? { nowhere } : {}) }];
    }),
  );
  return { meant, diffs };
}

export interface Pinned {
  draft: string;
  /** the lines (1-based, of the draft given) that got a pin or were split to take one, the time the
   *  composition plays each from, and what the line is now */
  pins: { line: number; at: number; after: string[] }[];
  /** lines whose take no pin could name: the matcher reads them otherwise whatever is written, or
   *  (`nowhere`) finds them in no one place */
  unpinned: { line: number; text: string; nowhere?: true }[];
  /** lines of the draft made whose place is a guess (`Meant`) */
  guessed: GuessedLine[];
  /** lines the composition plays in full, whose audio another line near them plays too (`Meant`) */
  playsOnce: { line: number; text: string }[];
}

export interface GuessedLine extends Guess {
  /** 1-based, of the draft asked about */
  line: number;
  text: string;
}
/** The lines whose place is a guess, in the draft's order. */
export const guessedIn = (lines: readonly DraftModelLine[], { guessed }: Meant): GuessedLine[] =>
  lines.flatMap((l) => l.pieces.flatMap((p, k) => {
    const g = guessed.get(pieceKey(l.first - 1, k));
    return g ? [{ line: l.first, text: p.text, ...g }] : [];
  }));

const pin = (t: number): string => `{@${t.toFixed(2)}}`;

/** The draft with a `{@t}` on each line that would otherwise mean another place. */
export async function pinTakes(tape: Tape, given: string, played: readonly number[], read: LineReader): Promise<Pinned> {
  let draft = given;
  const pins = new Map<number, number>(); // line of the draft given → where it plays
  const from = given.split("\n").map((_, i) => i + 1); // each line of `draft` → the line given it was
  const tried = new Set<string>();
  const unpinned = new Map<string, Pinned["unpinned"][number]>();
  // a pin moves what the lines after it mean, so one at a time, from the top
  let meant: Meant;
  for (;;) {
    const now = await takeDiffs(tape, draft, played, read), next = now.diffs.find((d) => !unpinned.has(keyOf(d)));
    ({ meant } = now);
    if (!next) break;
    const { line, k, plays, word } = next;
    const apart = (i: number) => leavesLine(tape, plays[i], plays[i - 1]);
    const twoPlaces = plays.findIndex((t, i) => i > 0 && (apart(i) || t > plays[i - 1] + JOINED));
    const jump = twoPlaces < 0 && next.nowhere ? widestBreak(tape, plays) : twoPlaces;
    // a split leaves a piece with the same words and plays, now a paragraph of its own: another state
    const key = `${keyOf(next)}|${jump}|${k}|${line.anchor ? "pinned" : ""}`;
    if (tried.has(key) || (next.nowhere && jump < 0)) {
      unpinned.set(keyOf(next), { line: from[line.first - 1], text: line.pieces[k].text, ...(next.nowhere ? { nowhere: true } : {}) });
      continue;
    }
    tried.add(key);
    const written = pinLine(draft, line, k, jump > 0 ? { word: word[jump], back: apart(jump) } : undefined, tape.toks[plays[0]].t0);
    const was = from[line.first - 1];
    if (!pins.has(was)) pins.set(was, tape.toks[plays[0]].t0);
    from.splice(line.first, 0, ...Array.from({ length: written.split("\n").length - from.length }, () => was));
    draft = written;
  }
  const now = draftModel(draft).lines;
  const after = (line: number) => now.filter((l) => from[l.first - 1] === line).map((l) => draft.slice(l.range.start, l.range.end));
  const playsOnce = now.flatMap((l) => l.pieces.flatMap((p, k) => (meant.playsOnce.has(pieceKey(l.first - 1, k)) ? [{ line: from[l.first - 1], text: p.text }] : [])));
  return { draft, playsOnce, guessed: guessedIn(now, meant), pins: [...pins].sort(([a], [b]) => a - b).map(([line, at]) => ({ line, at, after: after(line) })), unpinned: [...unpinned.values()] };
  function keyOf(d: TakeDiff): string {
    return `${d.first}|${d.plays.length}`; // not its words: a clip may be there twice
  }
}

/**
 * The draft with a space for each ` ... ` a pull made where no word of the tape is left out (`PullResult.joins`), and
 * each one's text before and after. Done last, when every line is made, so it never changes what is on a line. One
 * the matcher needs stays: without it the two pieces would be found nowhere, in another place, or by a guess.
 */
export async function closeJoins(tape: Tape, draft: string, played: readonly number[], read: LineReader, joins: readonly number[]): Promise<{ draft: string; closed: { before: string; after: string }[] }> {
  const { perLine } = placeDraft(tape, draft, read), made = new Set(joins);
  const marks: { start: number; end: number; before: string; after: string }[] = [];
  let words = 0;
  for (const { model, pieces } of joins.length ? perLine.values() : []) {
    pieces.forEach((p, k) => {
      const [prev, own] = [model.pieces[k - 1], model.pieces[k]];
      if (k > 0 && made.has(words) && draft.slice(prev.range.end, own.range.start) === " ... ") {
        marks.push({ start: prev.range.end, end: own.range.start, before: `${prev.text} ... ${own.text}`, after: `${prev.text} ${own.text}` });
      }
      words += p.norms.length;
    });
  }
  if (!marks.length) return { draft, closed: [] };
  const without = (ms: typeof marks) => ms.reduceRight((d, m) => `${d.slice(0, m.start)} ${d.slice(m.end)}`, draft);
  const doubts = async (d: string) => {
    const { meant, diffs } = await takeDiffs(tape, d, played, read);
    return [diffs.length, meant.why.size, meant.guessed.size, meant.playsOnce.size];
  };
  const was = await doubts(draft);
  const holds = async (ms: typeof marks) => (await doubts(without(ms))).every((n, i) => n <= was[i]);
  let closed = marks;
  if (!(await holds(marks))) {
    closed = [];
    for (const m of marks) if (await holds([...closed, m])) closed.push(m);
  }
  return { draft: without(closed), closed };
}

/** Which played word the tape breaks off before for longest; -1 when it runs on through all of them. */
function widestBreak({ toks }: Tape, plays: readonly number[]): number {
  const gap = (i: number) => toks[plays[i]].t0 - toks[plays[i - 1]].t1;
  const [at] = plays.map((_, i) => i).filter((i) => i > 0 && (gap(i) > MAX_INTRA_MATCH_GAP_SECONDS || plays[i] > plays[i - 1] + 1)).sort((a, b) => gap(b) - gap(a));
  return at ?? -1;
}

/** Tape words skipped inside one take (a stumble cut out of it); more is another take. */
const JOINED = 4;

/** One step towards a line that means what is played. The words of a piece from two places:
 *  cut with ` ... ` at the word the second starts with (`jump`), or a line of its own there when it is
 *  from earlier on the tape, which no legal line runs back to. A later piece of a line: a line of its own (only
 *  a line's first piece takes a pin), under the same label. A first piece: the pin. A pin the line has
 *  stays with its start. */
function pinLine(md: string, l: DraftModelLine, k: number, jump: { word: number; back: boolean } | undefined, at: number): string {
  const p = l.pieces[k];
  const apart = `\n\n${l.label ? `${l.label.text} ` : ""}`;
  if (jump && !jump.back) {
    const cut = p.words[jump.word].range.start;
    return `${md.slice(0, cut).trimEnd()} ... ${md.slice(cut)}`;
  }
  if (jump || k > 0) {
    // between two pieces, what joined them (` ... `, a trim, a comment) goes: the two are lines now
    const [end, start] = jump ? [p.words[jump.word].range.start, p.words[jump.word].range.start] : [l.pieces[k - 1].range.end, p.range.start];
    const own = l.anchor ? md.slice(l.anchor.range.start, l.anchor.range.end) : "";
    const tail = l.anchor ? md.slice(start, l.anchor.range.start).trimEnd() + md.slice(l.anchor.range.end) : md.slice(start);
    return `${md.slice(0, end).trimEnd()}${own && ` ${own.trim()}`}${apart}${tail}`;
  }
  if (l.anchor) return md.slice(0, l.anchor.range.start).trimEnd() + ` ${pin(at)}` + md.slice(l.anchor.range.end);
  return `${md.slice(0, l.range.end).trimEnd()} ${pin(at)}${md.slice(l.range.end)}`;
}
