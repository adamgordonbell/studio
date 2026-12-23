/**
 * lib/episode/takes.ts — which take of the narration a draft's line means, and saying so.
 *
 * A narration is recorded with retakes, so a line's words can be on the tape several times. What a
 * line means is what the build does with it (lib/build/place-lines.ts: on from the last line, the
 * later of two said back to back, `{@t}` when it is given): this asks the build's own matcher, so
 * there is one rule. The tape asked is the whole narration. A build also leaves out what some
 * composition has struck, but new narration has to be found whether or not anything plays it.
 *
 * Going out of a composition, a line whose clip plays another take than that gets a `{@t}`, and
 * only such a line does.
 */

import type { RefT } from "../clock-types.js";
import { draftModel, type DraftModelLine } from "../build/draft-model.js";
import { TODAY_CASCADE } from "../build/match-cascade.js";
import { placeLines } from "../build/place-lines.js";
import { routeWords } from "../build/route-words.js";
import { whyUnplaced } from "../build/unplaced.js";
import { NARRATOR } from "../script.js";
import { asSpeakerId, matchEnd, type AlignmentWord, type SpeakerRoute } from "../types.js";
import { alignDraft } from "./comp-to-draft.js";
import type { LineReader } from "./sources.js";
import { getOrMake } from "../maps.js";
import { placeDraft, type Piece } from "./sync-text.js";
import { wordsIn, type Tape, type TapeSource } from "./tape.js";

/** Tape tokens, first and last. */
export type Take = readonly [number, number];

/** Where a piece is in a draft: its line (index into the file's lines) and its number on it. */
export const pieceKey = (line: number, k: number): string => `${line}|${k}`;

/** The narration's words as the build's matcher takes them. */
function narrationRoute(tape: Tape, source: TapeSource): SpeakerRoute | null {
  const { seq } = source;
  if (!seq) return null;
  const count = new Map<string, number>();
  for (const w of seq.alignment) if (w.speaker?.speakerId) count.set(w.speaker.speakerId, (count.get(w.speaker.speakerId) ?? 0) + 1);
  const voice = [...count].sort((a, b) => b[1] - a[1])[0]?.[0];
  return { sequenceName: seq.transcript.name ?? "narration", mediaRefId: seq.mediaRef.id, alignment: seq.alignment as AlignmentWord<RefT>[], chunks: [], confidence: 1, ...(voice ? { speakerId: asSpeakerId(voice) } : {}) };
}

/** What the narration pieces of a draft (`pieceKey`) mean. */
export interface Meant {
  takes: Map<string, Take>;
  /** a piece the matcher cannot place, and why, in the build's words */
  why: Map<string, string>;
}

export async function meantTakes(tape: Tape, draft: string, read: LineReader): Promise<Meant> {
  const out: Meant = { takes: new Map(), why: new Map() };
  const source = tape.sources.find((s) => s.role === "narration");
  const route = source && narrationRoute(tape, source);
  if (!source || !route) return out;
  const model = draftModel(draft);
  const lines = model.lines.filter((l) => read(l) === NARRATOR);
  const segs = lines.flatMap((l) => l.pieces.map((p) => model.segments[p.seg]));
  const outcomes = await placeLines(segs, new Map([[NARRATOR, route]]), routeWords([route]), TODAY_CASCADE, { say: () => {} });
  for (const l of lines) {
    l.pieces.forEach((p, k) => {
      const o = outcomes.get(model.segments[p.seg]);
      if (o?.kind === "unplaced") out.why.set(pieceKey(l.first - 1, k), whyUnplaced(o.why));
      if (o?.kind !== "placed") return;
      const toks = wordsIn(tape, source, o.match.startTime, matchEnd(o.match));
      if (toks.length) out.takes.set(pieceKey(l.first - 1, k), [toks[0], toks[toks.length - 1]]);
    });
  }
  return out;
}

export interface TakeDiff {
  line: DraftModelLine;
  k: number;
  /** the tape words the composition plays for the piece, in order */
  plays: number[];
  /** which of the piece's words each of them is (a filler that was cut is in neither) */
  word: number[];
  /** what the draft means by it; undefined when the matcher cannot place it */
  means?: Take;
}

/** The narration pieces the composition plays from another take than the draft means. Only pieces
 *  whose words it does play: missing words are a difference of words, not of takes. */
export async function takeDiffs(tape: Tape, draft: string, played: readonly number[], read: LineReader): Promise<TakeDiff[]> {
  const placed = placeDraft(tape, draft, read);
  const { said } = alignDraft(tape, placed, played);
  const of = new Map<Piece, { plays: number[]; word: number[] }>();
  let n = 0;
  said.forEach((d, i) => {
    n = i > 0 && said[i - 1].piece === d.piece ? n + 1 : 0;
    if (d.tok < 0) return;
    const p = getOrMake(of, d.piece, () => ({ plays: [], word: [] }));
    p.plays.push(d.tok);
    p.word.push(n);
  });
  const source = tape.sources.find((s) => s.role === "narration");
  if (!source) return [];
  const { takes: means } = await meantTakes(tape, draft, read);
  return [...placed.perLine.values()].flatMap(({ model: line, pieces }) =>
    pieces.flatMap((piece, k): TakeDiff[] => {
      const { plays, word } = of.get(piece) ?? { plays: [], word: [] };
      // a word outside the source is a clip apart from the tape that says the line: no take of it
      if (read(line) !== NARRATOR || !plays.length || plays.some((t) => t < source.from || t >= source.to)) return [];
      const m = means.get(pieceKey(line.first - 1, k));
      return m && plays.every((t, i) => t >= m[0] && t <= m[1] && (i === 0 || t > plays[i - 1])) ? [] : [{ line, k, plays, word, ...(m ? { means: m } : {}) }];
    }),
  );
}

export interface Pinned {
  draft: string;
  /** the lines (1-based, of the draft given) that got a pin or were split to take one */
  pins: { line: number; at: number }[];
  /** lines whose take no pin could name: the matcher reads them otherwise whatever is written */
  unpinned: { line: number; text: string }[];
}

const pin = (t: number): string => `{@${t.toFixed(2)}}`;

/** The draft with a `{@t}` on each narration line that would otherwise mean another take. */
export async function pinTakes(tape: Tape, given: string, played: readonly number[], read: LineReader): Promise<Pinned> {
  let draft = given;
  const pins: Pinned["pins"] = [];
  const tried = new Set<string>();
  const unpinned = new Map<string, Pinned["unpinned"][number]>();
  // a pin moves what the lines after it mean, so one at a time, from the top
  for (;;) {
    const next = (await takeDiffs(tape, draft, played, read)).find((d) => !unpinned.has(keyOf(d)));
    if (!next) return { draft, pins, unpinned: [...unpinned.values()] };
    const { line, k, plays, word } = next;
    const jump = plays.findIndex((t, i) => i > 0 && (t < plays[i - 1] || t > plays[i - 1] + JOINED));
    // a split leaves a piece with the same words and plays, now a paragraph of its own: another state
    const key = `${keyOf(next)}|${jump}|${k}|${line.anchor ? "pinned" : ""}`;
    if (tried.has(key)) {
      unpinned.set(keyOf(next), { line: line.first, text: line.pieces[k].text });
      continue;
    }
    tried.add(key);
    const written = pinLine(draft, line, k, jump > 0 ? word[jump] : 0, tape.toks[plays[0]].t0);
    pins.push({ line: line.first, at: tape.toks[plays[0]].t0 });
    draft = written;
  }
  function keyOf(d: TakeDiff): string {
    return `${d.plays[0]}|${d.plays[d.plays.length - 1]}|${d.line.pieces[d.k].text}`;
  }
}

/** Tape words skipped inside one take (a stumble cut out of it); more is another take. */
const JOINED = 4;

/** One step towards a line that means what is played. The words of a piece from two takes: a new
 *  paragraph at the word the second starts with (`jump`). A later piece of a line: a paragraph of its own (only a line's first piece
 *  takes a pin). A first piece: the pin. */
function pinLine(md: string, l: DraftModelLine, k: number, jump: number, at: number): string {
  const p = l.pieces[k];
  if (jump > 0) {
    const cut = p.words[jump].range.start;
    return `${md.slice(0, cut).trimEnd()}\n\n${md.slice(cut)}`;
  }
  if (k > 0) {
    // the join before it (` ... `, a trim, a comment) goes: the two are paragraphs now
    const before = l.pieces[k - 1].range.end;
    const own = l.anchor ? md.slice(l.anchor.range.start, l.anchor.range.end) : "";
    const tail = l.anchor ? md.slice(p.range.start, l.anchor.range.start).trimEnd() + md.slice(l.anchor.range.end) : md.slice(p.range.start);
    return `${md.slice(0, before)}${own && ` ${own.trim()}`}\n\n${tail}`;
  }
  if (l.anchor) return md.slice(0, l.anchor.range.start).trimEnd() + ` ${pin(at)}` + md.slice(l.anchor.range.end);
  return `${md.slice(0, l.range.end).trimEnd()} ${pin(at)}${md.slice(l.range.end)}`;
}
