/**
 * lib/episode/takes.ts — which place on the tape a draft's line means, and saying so.
 *
 * A line's words can be on the tape several times: a narration is recorded with retakes, and people
 * say a thing twice. What a line means is what the build does with it (lib/build/place-lines.ts and
 * settle-lines.ts: on from its speaker's last line, else the only place, `{@t}` when it is given).
 * This asks the build's own matcher, so there is one rule, for every source. The tape asked is the
 * whole recording. A build also leaves out what some composition has struck, but a new line has to be
 * found whether or not anything plays it.
 *
 * Going out of a composition, a line whose clip plays another place than that gets a `{@t}`, and
 * only such a line does.
 */

import type { RefT } from "../clock-types.js";
import { draftModel, type DraftModelLine } from "../build/draft-model.js";
import { locateOne, TODAY_CASCADE, type MatchContext } from "../build/match-cascade.js";
import { placeLines } from "../build/place-lines.js";
import { rawWordsBySpeaker, routeWords, type RouteWords } from "../build/route-words.js";
import { settleLines } from "../build/settle-lines.js";
import type { Unplaced } from "../build/unplaced.js";
import { asSpeakerId, matchEnd, type AlignmentWord, type SpeakerRoute } from "../types.js";
import { alignDraft } from "./comp-to-draft.js";
import type { LineReader } from "./sources.js";
import { getOrMake } from "../maps.js";
import { placeDraft, type Piece } from "./sync-text.js";
import { wordKeys } from "../word-key.js";
import { runsBack, wordsIn, type Tape, type TapeSource } from "./tape.js";

/** Tape tokens, first and last. */
export type Take = readonly [number, number];

/** Where a piece is in a draft: its line (index into the file's lines) and its number on it. */
export const pieceKey = (line: number, k: number): string => `${line}|${k}`;

/** The recordings of a tape as the build's matcher takes them. */
interface Voices {
  /** by speaker, as a line is read (`LineReader`) */
  routes: Map<string, SpeakerRoute>;
  sourceOf: Map<string, TapeSource>;
  words: RouteWords;
  raw: ReturnType<typeof rawWordsBySpeaker>;
  /** `locateOne`, its answers kept: a pin changes what a line or two after it is asked, no more */
  locate: typeof locateOne;
}

function keptAnswers(): typeof locateOne {
  const kept = new Map<MatchContext["alignment"], Map<string, ReturnType<typeof locateOne>>>();
  return (query, ctx, cascade) =>
    getOrMake(getOrMake(kept, ctx.alignment, () => new Map<string, ReturnType<typeof locateOne>>()), JSON.stringify([query.text, query.preferredTime, query.anchor]), () => locateOne(query, ctx, cascade));
}

const voicesOf = new WeakMap<Tape, Voices>();

/** Who talks on the tape, each in their recording. Someone in two of them has no route here: a build
 *  looks in one only, and which one is the project's to say. */
function voices(tape: Tape): Voices {
  return getOrMake(voicesOf, tape, () => {
    const routes = new Map<string, SpeakerRoute>();
    const sourceOf = new Map<string, TapeSource>();
    const inTwo = new Set<string>();
    for (const source of tape.sources) {
      const { seq, from } = source;
      if (!seq) continue;
      // each speaker's words, by the voice id the sequence has on them: the most used is theirs
      const ids = new Map<string, Map<string, number>>();
      seq.formattedWords.flatMap((w) => wordKeys(w.bare).map(() => w.speaker?.speakerId)).forEach((id, i) => {
        const of = getOrMake(ids, tape.toks[from + i].spk, () => new Map<string, number>());
        if (id) of.set(id, (of.get(id) ?? 0) + 1);
      });
      for (const [spk, count] of ids) {
        if (sourceOf.has(spk)) inTwo.add(spk);
        const voice = [...count].sort((a, b) => b[1] - a[1])[0]?.[0];
        sourceOf.set(spk, source);
        routes.set(spk, { sequenceName: seq.transcript.name ?? source.role, mediaRefId: seq.mediaRef.id, alignment: seq.alignment as AlignmentWord<RefT>[], chunks: [], confidence: 1, ...(voice ? { speakerId: asSpeakerId(voice) } : {}) });
      }
    }
    for (const spk of inTwo) for (const m of [routes, sourceOf]) m.delete(spk);
    return { routes, sourceOf, words: routeWords(routes.values()), raw: rawWordsBySpeaker(tape.sources.flatMap((s) => s.seq?.tracks ?? [])), locate: keptAnswers() };
  });
}

/** What the pieces of a draft's tape lines (`pieceKey`) mean. */
export interface Meant {
  takes: Map<string, Take>;
  /** a piece the matcher cannot place, and why */
  why: Map<string, Unplaced>;
}

export async function meantTakes(tape: Tape, draft: string, read: LineReader): Promise<Meant> {
  const out: Meant = { takes: new Map(), why: new Map() };
  const { routes, sourceOf, words, raw, locate } = voices(tape);
  const { lines, segments } = draftModel(draft);
  const quiet = () => {};
  const placed = await placeLines(segments, routes, words, TODAY_CASCADE, { say: quiet, locate });
  const { outcomes } = settleLines(segments.filter((s) => s.type === "speech"), placed, words, raw, quiet);
  for (const l of lines) {
    const spk = read(l);
    const source = spk === undefined ? undefined : sourceOf.get(spk);
    if (!source) continue;
    l.pieces.forEach((p, k) => {
      const o = outcomes.get(segments[p.seg]);
      if (o?.kind === "unplaced") out.why.set(pieceKey(l.first - 1, k), o.why);
      if (o?.kind !== "placed") return;
      const toks = wordsIn(tape, source, o.match.startTime, matchEnd(o.match)).filter((t) => tape.toks[t].spk === spk);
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
  /** what the draft means by it; undefined when it could be either of two */
  means?: Take;
}

/** The pieces the composition plays from another place than the draft means. Only pieces
 *  whose words it does play: missing words are a difference of words, not of takes. And only pieces
 *  that have a place, or two: one the matcher finds nowhere (words cut out of it with no ` ... `) does
 *  not mean another place, and no pin would give it one. */
export async function takeDiffs(tape: Tape, draft: string, played: readonly number[], read: LineReader): Promise<TakeDiff[]> {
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
  const { sourceOf } = voices(tape);
  const { takes: means, why } = await meantTakes(tape, draft, read);
  return [...placed.perLine.values()].flatMap(({ model: line, pieces }) =>
    pieces.flatMap((piece, k): TakeDiff[] => {
      const { first, plays, word } = of.get(piece) ?? { first: 0, plays: [], word: [] };
      const source = sourceOf.get(read(line) ?? "");
      // a word outside the source is a clip apart from the tape that says the line: no take of it
      if (!source || !plays.length || plays.some((t) => t < source.from || t >= source.to)) return [];
      const key = pieceKey(line.first - 1, k);
      const m = means.get(key);
      if ((why.get(key)?.kind ?? "ambiguous") !== "ambiguous") return [];
      return m && plays.every((t, i) => t >= m[0] && t <= m[1] && (i === 0 || t > plays[i - 1])) ? [] : [{ line, k, first, plays, word, ...(m ? { means: m } : {}) }];
    }),
  );
}

export interface Pinned {
  draft: string;
  /** the lines (1-based, of the draft given) that got a pin or were split to take one, the time the
   *  composition plays each from, and what the line is now */
  pins: { line: number; at: number; after: string[] }[];
  /** lines whose take no pin could name: the matcher reads them otherwise whatever is written */
  unpinned: { line: number; text: string }[];
}

const pin = (t: number): string => `{@${t.toFixed(2)}}`;

/** The draft with a `{@t}` on each line that would otherwise mean another place. */
export async function pinTakes(tape: Tape, given: string, played: readonly number[], read: LineReader): Promise<Pinned> {
  let draft = given;
  const pins = new Map<number, number>(); // line of the draft given → where it plays
  const from = given.split("\n").map((_, i) => i + 1); // each line of `draft` → the line given it was
  const tried = new Set<string>();
  const unpinned = new Map<string, Pinned["unpinned"][number]>();
  // a pin moves what the lines after it mean, so one at a time, from the top
  for (;;) {
    const next = (await takeDiffs(tape, draft, played, read)).find((d) => !unpinned.has(keyOf(d)));
    if (!next) break;
    const { line, k, plays, word } = next;
    const jump = plays.findIndex((t, i) => i > 0 && (runsBack(t, plays[i - 1]) || t > plays[i - 1] + JOINED));
    // a split leaves a piece with the same words and plays, now a paragraph of its own: another state
    const key = `${keyOf(next)}|${jump}|${k}|${line.anchor ? "pinned" : ""}`;
    if (tried.has(key)) {
      unpinned.set(keyOf(next), { line: from[line.first - 1], text: line.pieces[k].text });
      continue;
    }
    tried.add(key);
    const written = pinLine(draft, line, k, jump > 0 ? { word: word[jump], back: runsBack(plays[jump], plays[jump - 1]) } : undefined, tape.toks[plays[0]].t0);
    const was = from[line.first - 1];
    if (!pins.has(was)) pins.set(was, tape.toks[plays[0]].t0);
    from.splice(line.first, 0, ...Array.from({ length: written.split("\n").length - from.length }, () => was));
    draft = written;
  }
  const now = draftModel(draft).lines;
  const after = (line: number) => now.filter((l) => from[l.first - 1] === line).map((l) => draft.slice(l.range.start, l.range.end));
  return { draft, pins: [...pins].sort(([a], [b]) => a - b).map(([line, at]) => ({ line, at, after: after(line) })), unpinned: [...unpinned.values()] };
  function keyOf(d: TakeDiff): string {
    return `${d.first}|${d.plays.length}`; // not its words: a clip may be there twice
  }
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
