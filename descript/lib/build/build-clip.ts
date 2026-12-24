/**
 * build-clip.ts — one clip of the composition while the build works on it, with everything that is
 * its own: what it plays, the draft lines it came from, the headings that open at it, and the words
 * at its edges.
 *
 * Each pass takes clips and gives clips back; nothing about a clip is kept beside the list, so
 * nothing has to follow it when the list changes. `writeClips` turns the finished list into what the
 * `addComposition` edit holds, where a heading is an index.
 */

import type { RefT } from "../clock-types.js";
import type { ScriptSegment } from "../script.js";
import type { CardBoundarySpec, MarkerSpec, RecordingSpec, TextSpec } from "../store/types.js";

/** The first word a clip was made to play, in the transcript's times. */
export interface StartWord {
  speaker?: string;
  onset: number;
  end: number;
  /** End of the word before it in the recording: a start placed earlier than this would play that word. */
  prevEnd: number | null;
}

/** The last word a clip was made to play. */
export interface EndWord {
  speaker?: string;
  onset: number;
  end: number;
  /** Start of the word after it in the recording, whoever says it. */
  nextOnset: number | null;
}

interface DraftPart {
  /** The draft lines it plays: more than one when lines said straight on became one clip. */
  lines: readonly ScriptSegment[];
  /** The headings that open at its start, in draft order: each a card and a marker. */
  headings: readonly string[];
}

/** A clip of a recording. */
export interface AudioClip extends DraftPart {
  kind: "audio";
  mediaRefId: string;
  offset: RefT;
  duration: number;
  first: StartWord;
  last: EndWord;
  /** What happens at its end: a cut, or the next clip starts at that very moment of the recording
   *  (`playOn`). Only a cut is an edge to place. */
  end: "cut" | "plays-on";
  /** Goes before the text its words give: the "... " of an ellipsis line's later pieces. */
  prependText?: string;
  /** The next clip is in the same paragraph. */
  continuesAsParagraph?: boolean;
}

/** A line with no audio. */
export interface TextClip extends DraftPart {
  kind: "text";
  text: string;
  speakerId?: string;
}

export type BuildClip = AudioClip | TextClip;

/** A clip that may become the rest of the one before it: nothing in the draft marks its start, so
 *  nothing is lost with it. */
export type Unmarked = AudioClip & { headings: readonly []; prependText?: undefined };

export const isUnmarked = (c: AudioClip): c is Unmarked => c.headings.length === 0 && !c.prependText;

/** Two clips as one that plays from the start of `a` to the end of `b`, for the lines of both. */
export function joinClips(a: AudioClip, b: Unmarked): AudioClip {
  return {
    ...a,
    lines: [...new Set([...a.lines, ...b.lines])],
    duration: Math.max(a.offset + a.duration, b.offset + b.duration) - a.offset,
    last: b.last,
    end: b.end,
    continuesAsParagraph: b.continuesAsParagraph,
  };
}

/** `a` up to the very start of `b`: two clips, no cut between them. */
export const playOn = (a: AudioClip, b: AudioClip): AudioClip => ({ ...a, duration: b.offset - a.offset, end: "plays-on" });

/** The clips of a draft, in order. */
export interface DraftClips {
  clips: BuildClip[];
  /** Headings with nothing after them in the draft: the composition has them at its last clip. */
  trailing: readonly string[];
}

/** The clip as an edit writes it. An audio clip has no text: applying the edit takes that from its words. */
export function clipSpec(c: AudioClip): RecordingSpec;
export function clipSpec(c: BuildClip): RecordingSpec | TextSpec;
export function clipSpec(c: BuildClip): RecordingSpec | TextSpec {
  if (c.kind === "text") return { text: c.text, isScriptClip: false, defaultSpeakerId: c.speakerId };
  return {
    mediaRefId: c.mediaRefId,
    offset: c.offset,
    duration: c.duration,
    suppressAutoMerge: true,
    ...(c.prependText && { prependText: c.prependText }),
    ...(c.continuesAsParagraph && { continuesAsParagraph: true }),
  };
}

/** The list as the `addComposition` edit holds it: clips, and each heading as the index of its clip. */
export function writeClips({ clips, trailing }: DraftClips): { specs: (RecordingSpec | TextSpec)[]; markers: MarkerSpec[]; cardBoundaries: CardBoundarySpec[] } {
  const markers: MarkerSpec[] = [];
  const mark = (headings: readonly string[], tauIndex: number) => {
    for (const text of headings) markers.push({ text, tauIndex });
  };
  clips.forEach((c, i) => mark(c.headings, i));
  mark(trailing, clips.length);
  return { specs: clips.map(clipSpec), markers, cardBoundaries: markers.map(({ tauIndex }) => ({ tauIndex })) };
}
