/**
 * lib/episode/sources.ts — an episode's sources, and which of them says a line.
 *
 * A source is a recording with words (a Descript sequence) and its transcript. An episode has one
 * or more interviews, whose lines are labelled (`> Sam: …`), and at most one narration, recorded
 * on its own and written bare. Three things follow, and everything that reads an episode's files
 * takes them from here (docs/episode-sources.md):
 *
 *   a draft line       is a cut of ONE source: a labelled line of the interviews, a bare paragraph
 *                      of the narration, once there is a narration recording. Until there is, a
 *                      bare paragraph is text to be recorded, and no tape is asked for it.
 *   a composition      plays a stream of (source, word).
 *   in step            the draft says that stream, word for word and take for take.
 *
 * This file is the types and the reading of a line. What `data.toml` says is pointers.ts's; the
 * words are tape.ts's.
 */

import { NARRATOR } from "../script.js";
import type { DraftModelLine } from "../build/draft-model.js";

export type SourceRole = "interview" | "narration";

/** `T` is the transcript: a path as data.toml names it, or its text. */
export interface Source<T = string> {
  role: SourceRole;
  /** the sequence's name; undefined = the project's multi-track sequence */
  sequence?: string;
  transcript: T;
}

export interface Sources<T = string> {
  interviews: Source<T>[];
  /** the narration's own recording; undefined while it is not recorded (or there is none) */
  narration?: Source<T>;
}

/** Every source, the interviews first. */
export const allSources = <T>(s: Sources<T>): Source<T>[] => [...s.interviews, ...(s.narration ? [s.narration] : [])];

/** One interview and nothing else: what a single `[descript.sequence]` table means. */
export const interviewOnly = <T>(transcript: T, sequence?: string): Sources<T> => ({ interviews: [{ role: "interview", ...(sequence !== undefined ? { sequence } : {}), transcript }] });

/** The same sources with each transcript turned into something else (a path into its text). */
export function mapTranscripts<A, B>(s: Sources<A>, to: (transcript: A, source: Source<A>) => B): Sources<B> {
  const one = (x: Source<A>): Source<B> => ({ ...x, transcript: to(x.transcript, x) });
  return { interviews: s.interviews.map(one), ...(s.narration ? { narration: one(s.narration) } : {}) };
}

// ─── reading a line ──────────────────────────────────────────────────────────

/** Who says a line on tape: a speaker's key, `NARRATOR`, or undefined for a line that is only text. */
export type LineReader = (line: DraftModelLine) => string | undefined;

/** The labelled lines, each under its speaker. */
export const labelledLines: LineReader = (l) => (l.kind === "quote" ? l.speaker.toLowerCase() : undefined);

/** A source's own transcript. The narration's is written bare, as the draft writes it, and has one
 *  voice, so a label left on a line of it says nothing: every line is the narrator's. */
export const transcriptReader = (role: SourceRole): LineReader => (role === "narration" ? () => NARRATOR : labelledLines);

/** The bare lines, as the narrator's. */
export const bareLines: LineReader = (l) => (labelledLines(l) === undefined ? NARRATOR : undefined);

/** A draft: labelled lines are the interviews', and a bare paragraph is the narration's once the
 *  narration is recorded. */
export const draftReader = (sources: Pick<Sources<unknown>, "narration">): LineReader => (sources.narration ? (l) => labelledLines(l) ?? NARRATOR : labelledLines);

/** The lines of a draft one kind of source says. */
export const linesOf = (role: SourceRole): LineReader => (role === "narration" ? bareLines : labelledLines);
