/**
 * lib/episode/sources.ts — an episode's sequences, who talks in each, and which of them say a line.
 *
 * A source is a recording with words (a Descript sequence) and its transcript file. Three things
 * follow, and everything that reads an episode's files takes them from here (docs/episode-sources.md):
 *
 *   a draft line       is a cut of its speaker's words, in a sequence that speaker is in. The label
 *                      says who (`> Sam: …`); a bare paragraph is the unlabelled speaker's, whose
 *                      sequence data.toml marks. With none marked, a bare paragraph is only text.
 *   a composition      plays a stream of (source, word).
 *   in step            the draft says that stream, word for word and take for take.
 *
 * A transcript file is labelled, or written bare when one voice says all of it; the file shows which.
 *
 * This file is the types and the reading of a line. What `data.toml` says is pointers.ts's; the
 * words are tape.ts's.
 */

import { UNLABELLED } from "../script.js";
import { draftModel, type DraftModelLine } from "../build/draft-model.js";

/** `T` is the transcript: a path as data.toml names it, or its text. */
export interface Source<T = string> {
  /** the sequence's name; undefined = the project's multi-track sequence */
  sequence?: string;
  transcript: T;
  /** who is in it, when data.toml says; else the labels of its transcript do */
  speakers?: string[];
  /** a draft's bare paragraphs are cut from this one. One voice: a label left in its transcript is read past */
  unlabelled?: true;
}

/** One entry per sequence, in data.toml's order; at most one is `unlabelled`. */
export type Sources<T = string> = readonly Source<T>[];

/** One sequence, its speakers labelled: what a single `[descript.sequence]` table means. */
export const oneSource = <T>(transcript: T, sequence?: string): Sources<T> => [{ ...(sequence !== undefined ? { sequence } : {}), transcript }];

/** The sequence a draft's bare paragraphs are cut from. */
export const unlabelledSource = <T>(sources: Sources<T>): Source<T> | undefined => sources.find((s) => s.unlabelled);

/** The same sources with each transcript turned into something else (a path into its text). */
export const mapTranscripts = <A, B>(sources: Sources<A>, to: (transcript: A, source: Source<A>) => B): Sources<B> =>
  sources.map((s) => ({ ...s, transcript: to(s.transcript, s) }));

// ─── reading a line ──────────────────────────────────────────────────────────

/** Who says a line on tape: a speaker's key, `UNLABELLED`, or undefined for a line that is only text. */
export type LineReader = (line: DraftModelLine) => string | undefined;

/** The labelled lines, each under its speaker. */
export const labelledLines: LineReader = (l) => (l.kind === "quote" ? l.speaker.toLowerCase() : undefined);

/** A draft: a labelled line is its speaker's, a bare paragraph the unlabelled speaker's, when a sequence has one. */
export const draftReader = (sources: Sources<unknown>): LineReader => (unlabelledSource(sources) ? (l) => labelledLines(l) ?? UNLABELLED : labelledLines);

/** How a transcript is read. */
export interface Reading {
  who: LineReader;
  /** One voice says all of it: who, and the label a draft's line of theirs has ("" = none). */
  voice?: { key: string; label: string };
}

export const LABELLED: Reading = { who: labelledLines };

const oneVoice = (key: string, label: string): Reading => ({ who: () => key, voice: { key, label } });

/** How a source's transcript is read: bare, or by its labels. Throws when a bare one does not say whose words it has. */
export function readingOf({ sequence, transcript, speakers, unlabelled }: Source): Reading {
  if (unlabelled) return oneVoice(UNLABELLED, "");
  const lines = draftModel(transcript).lines.filter((l) => l.pieces.length > 0);
  const name = sequence ? `"${sequence}"` : "the sequence";
  if (lines.length && lines.every((l) => labelledLines(l) === undefined)) {
    if (speakers?.length === 1) return oneVoice(speakers[0].toLowerCase(), `> ${speakers[0]}: `);
    throw new Error(`the transcript of ${name} has no labels, so it does not say who talks. In data.toml, under that sequence: speakers = ["Name"], or unlabelled = true if the draft's bare paragraphs are cut from it`);
  }
  if (speakers) {
    const known = new Set(speakers.map((s) => s.toLowerCase()));
    const other = lines.find((l) => l.speaker !== undefined && !known.has(l.speaker.toLowerCase()));
    if (other) throw new Error(`the transcript of ${name} has a line of ${other.speaker} (line ${other.first}), who is not among its speakers in data.toml (${speakers.join(", ")})`);
  }
  return LABELLED;
}
