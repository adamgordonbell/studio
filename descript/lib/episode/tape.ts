/**
 * lib/episode/tape.ts — an episode's tape: the words of every source, in one list.
 *
 * A draft's words and a composition's words are both read as places in this list, so the two can be
 * compared whatever recordings they came from. Each word knows its source, where it is said on that
 * source's own clock, and where it is written in the transcript.
 *
 * A clip can also play something that is no source's (an AI voice's patch, a recording dropped in by
 * hand, a source's recording cited past its sequence) or be text with no audio. Their words are not
 * tape; `plays.ts` reads them.
 */

import { advice, EPISODE } from "../command-line.js";
import type { ResolvedProject, ResolvedSequence } from "../types.js";
import { wordKeys } from "../word-key.js";
import { UNLABELLED } from "../script.js";
import { readingOf, type Source, type Sources } from "./sources.js";
import { pickSequence } from "./sequence-markdown.js";
import { parse, type Parsed, type Tok } from "./sync-text.js";

export interface SeqWord {
  /** the word as the sequence's text has it, which is what `sync` writes in the transcript: the timed word beside it may
   *  have lost a hyphen, and be one word where the text has two (any punctuation is ignored) */
  text: string;
  /** sequence clock, seconds */
  t0: number;
  t1: number;
}

/** One source as the tape holds it: its tokens are [from, to). */
export interface TapeSource {
  from: number;
  to: number;
  /** the sequence it is, when it was read from a project */
  seq?: ResolvedSequence;
}

export interface TapeTok extends Tok {
  t0: number;
  t1: number;
}

export interface Tape extends Parsed {
  toks: TapeTok[];
  sources: TapeSource[];
}

/** Does a word played after another stand before it on the tape, is it the same one again, or is it in
 *  another recording? A draft line runs forward in one recording, so whatever writes one starts a new
 *  line there. */
export const leavesLine = ({ sources }: Pick<Tape, "sources">, tok: number, after: number): boolean => tok <= after || sources.some((s) => after < s.from && tok >= s.from);

/** Add a file's words after the tape's: its lines and turns are numbered on from the ones there. */
export function append(tape: Tape, file: Parsed, at: (i: number) => { t0: number; t1: number }): { from: number; to: number } {
  const from = tape.toks.length, line = tape.lines.length;
  const to = from + file.toks.length;
  for (const l of file.lines) tape.lines.push(l);
  file.toks.forEach((t, i) => tape.toks.push({ ...t, line: t.line + line, turn: t.turn + line, ...at(i) }));
  for (const [of, into] of [[file.span, tape.span], [file.turns, tape.turns]] as const) for (const [k, [a, z]] of of) into.set(k + line, [a + from, z + from]);
  for (const [k, v] of file.labels) tape.labels.set(k + line, v);
  return { from, to };
}

export const emptyTape = (): Tape => ({ lines: [], toks: [], span: new Map(), turns: new Map(), labels: new Map(), sources: [] });

/** The tape of these sources. Throws when a transcript is not its sequence's text, word for word:
 *  its words then have no known place on the clock. */
export function tapeOf(sources: readonly { source: Source; words: readonly SeqWord[]; seq?: ResolvedSequence }[]): Tape {
  const tape = emptyTape();
  for (const { source, words, seq } of sources) {
    const file = parse(source.transcript, readingOf(source));
    // one entry per word key: a hyphenated sequence word is two words here, as in the transcript
    const said = words.flatMap((w) => wordKeys(w.text).map((norm) => ({ ...w, norm })));
    if (said.length !== file.toks.length || said.some((w, i) => w.norm !== file.toks[i].norm)) {
      throw new Error(`the transcript${sources.length > 1 && source.sequence ? ` of "${source.sequence}"` : ""} is not the sequence's text, word for word: run ${advice("sync", EPISODE)} first`);
    }
    tape.sources.push({ ...append(tape, file, (i) => said[i]), ...(seq ? { seq } : {}) });
  }
  return tape;
}

/** The tape of an episode: its transcripts, each on its sequence's clock. */
export function readTape(project: ResolvedProject, sources: Sources<string>): Tape {
  return tapeOf(sources.map((source) => {
    const seq = pickSequence(project, source.sequence);
    const { voice } = readingOf(source);
    // the draft's label is looked for under the voice's name, so a bare transcript's one name has to be it
    const [said] = seq.formattedWords.flatMap((w) => project.voiceMap.byId.get(w.speaker?.speakerId ?? "") ?? []);
    if (voice && voice.key !== UNLABELLED && said && said.toLowerCase() !== voice.key) throw new Error(`data.toml says ${source.speakers?.[0]} talks in ${source.sequence ? `"${source.sequence}"` : "the sequence"}, and its voice there is "${said}"`);
    return { source, seq, words: seq.formattedWords.map((w) => ({ text: w.formatted, t0: w.startTime, t1: w.endTime })) };
  }));
}

/** The words a stretch of a source's clock plays: those whose middle is in it. */
export function wordsIn(tape: Tape, source: Pick<TapeSource, "from" | "to">, s0: number, s1: number): number[] {
  const first = (t: number) => {
    let lo = source.from, hi = source.to; // ascending: a sequence's words are in time order
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if ((tape.toks[m].t0 + tape.toks[m].t1) / 2 < t) lo = m + 1;
      else hi = m;
    }
    return lo;
  };
  const a = first(s0), z = first(s1);
  return Array.from({ length: Math.max(0, z - a) }, (_, i) => a + i);
}
