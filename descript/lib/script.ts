/**
 * script.ts — Script type and markdown parser/serializer.
 *
 * A Script is the canonical markdown representation of a composition's content.
 * It's what LLMs see and edit. Pure content — no timestamps, no tau IDs, no
 * Descript-specific edit state.
 *
 * Markdown format (the episode draft format; the grammar and fixtures in `episode-format/` at
 * the repository root are its specification, and `test/episode-format-conformance.test.ts` holds
 * this parser to them):
 *   # Heading           → heading segment (level from # count)
 *   > Speaker: text     → speech segment with speaker
 *   > **Speaker:** text → the same (the label as a published transcript writes it)
 *   > Speaker: more     → directly under a line of the same speaker (no blank line between): the
 *                         next paragraph of that turn, appended to its segment after a `\n`
 *                         (a build draft is read with `labelStartsSegment`: every label a segment)
 *   > continuation      → appended the same way (not part of the draft format: `validateDraft`
 *                         reports a `> text` line with no label, and `scriptToMarkdown` never
 *                         writes one)
 *   Plain text          → narration (speech with no speaker); wrapped lines are one paragraph
 *   (blank line)        → segment boundary
 */

import { concat, EMPTY, offsetAt, replace, slice, split, synth, track, trim, trimEnd, type Tracked } from "./tracked-text.js";
import { asSpeakerKey, type SpeakerKey } from "./id-types.js";

// ─── Types ──────────────────────────────────────────────────────────────────

export interface ScriptSegment {
  type: "heading" | "speech";
  text: string;
  speaker?: string;   // resolved speaker name (speech segments only)
  /**
   * How much of a draft line's text was inside `~~` strikeout: absent when none was. Set by
   * `parseDraft`, which removes the markers and keeps the words, and by `buildSegments`, which
   * cuts the words.
   */
  struck?: "part" | "all";
  level?: number;      // heading level 1-6 (heading segments only)
  /**
   * If true, this speech segment continues into the next as one rendered
   * paragraph in Descript UI — i.e. the emitted tau should NOT carry a
   * trailing `\n`. Set by `splitOnEllipsis` for all but the last piece of
   * a `... `-split quote so the multi-tau result reads as one paragraph.
   */
  continuesAsParagraph?: boolean;
  /**
   * Source-time anchor from a trailing `{@t}` on a draft line (seconds, the
   * matcher's alignment clock). Says WHICH take this line is: the matcher tries
   * the nearest occurrence around it first. Written by take-pickers; optional.
   */
  anchor?: number;
}

/** The key of the unlabelled speaker: whoever says a draft's bare paragraphs. `--speakers "narrator:<voice>"` names them. */
export const UNLABELLED = asSpeakerKey("narrator");

/** A line somebody named says: speech with a speaker. */
export const isQuote = (s: ScriptSegment): s is ScriptSegment & { type: "speech"; speaker: string } => s.type === "speech" && !!s.speaker;

/** Speech with no speaker. */
export const isUnlabelled = (s: ScriptSegment): boolean => s.type === "speech" && !s.speaker;

/** The key a segment's recording is looked up by: the speaker's name in lower case, or `UNLABELLED`. */
export const speakerKey = (s: ScriptSegment): SpeakerKey => (isQuote(s) ? asSpeakerKey(s.speaker.toLowerCase()) : UNLABELLED);

export interface Script {
  segments: ScriptSegment[];
}

// ─── Parser: markdown → Script ──────────────────────────────────────────────

/** One word of a name: a capital or digit, then letters and digits, hyphens allowed inside. */
const NAME_WORD = String.raw`[A-Z0-9][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*`;

/**
 * A speaker's name in a label. One to three words, each starting with a capital or a digit
 * (`Sam`, `Jean-Luc`, `Mary Jo`, `Agent 47`), with `and` allowed between two of them (`Sam and
 * Lee`, two people on one track); or one word in any case (`sam`, `user42`). So `> so he said:` is
 * not a label, and neither is a name of four words. The same rule as `SPEAKER` in the
 * episode-format grammar.
 */
const SPEAKER_NAME = String.raw`${NAME_WORD}(?:[ \t]+(?:and[ \t]+)?${NAME_WORD}){1,2}|[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*`;

/**
 * Source of the pattern for a blockquote line's speaker label, up to and including its colon:
 * `> Name:` or `> **Name:**` (bold, the colon inside it); a nested `>> Name:` reads the same. No
 * space is needed after the `>` or the
 * colon (`>Name:text`); the colon of `https://` does not end a label, and neither does that of a
 * half-bolded `Name:**`. Two capture groups: the bold
 * name, the plain name. The one definition of a label for everything that reads a draft: this
 * parser, `parseDraft` and `draftLines`.
 */
export const SPEAKER_LABEL = String.raw`>[> \t]*(?:\*\*(${SPEAKER_NAME})[ \t]*:\*\*|(${SPEAKER_NAME})[ \t]*:(?!//|\*\*))`;

const WHOLE_NAME = new RegExp(String.raw`^(?:${SPEAKER_NAME})$`);

/**
 * A voice's name as a label has to be written so that it reads back as one: a voice can be called
 * anything ("Adam narration"), a label cannot. One that is a label already stays as it is; any other
 * gets a capital on each word, words past the third joined on with hyphens. Who a line is said by is
 * compared without case, so the label still finds the voice.
 */
export function speakerLabelFor(name: string): string {
  if (WHOLE_NAME.test(name)) return name;
  const words = (name.match(/[A-Za-z0-9]+/g) ?? []).map((w) => w[0].toUpperCase() + w.slice(1));
  return [...words.slice(0, 2), ...(words.length > 2 ? [words.slice(2).join("-")] : [])].join(" ") || "Unknown";
}

/** A trimmed line that opens a speaker's turn: the label, then the text (group 3). */
export const SPEAKER_LINE_RE = new RegExp(String.raw`^${SPEAKER_LABEL}\s*(.*)`);

/**
 * Parse a markdown string into a typed Script.
 *
 * Line-based parser. Accumulates continuation lines into the current segment.
 * Blank lines flush the current segment. Malformed input degrades gracefully
 * (unrecognized lines become narration).
 *
 * `labelStartsSegment`: every `> Speaker:` line starts a segment, also directly under a line of the
 * same speaker. That is how a draft is read for the build (each labelled line is matched, pinned
 * and swapped on its own) and how the episode-format grammar reads one. Without it, the default,
 * such a line is the turn's next paragraph, which is what `scriptToMarkdown` writes.
 */
export function markdownToScript(text: string, opts: { labelStartsSegment?: boolean } = {}): Script {
  return { segments: scanScript(track(text), opts).map((s) => s.segment) };
}

/**
 * A segment as `scanScript` reads it: the segment `markdownToScript` returns, its text as a
 * `Tracked` (so each character's place in the source is known), the trimmed source lines it was
 * read from, and on a labelled quote its label (`> Name:`, `> **Name:**`) as written.
 */
export interface ScannedSegment {
  segment: ScriptSegment;
  text: Tracked;
  lines: Tracked[];
  label?: Tracked;
}

const HEADING_LINE_RE = /^(#{1,6})\s+(.*)/d;
const SPEAKER_LINE_D_RE = new RegExp(SPEAKER_LINE_RE.source, "d");
const QUOTE_LINE_RE = /^>\s*(.*)/d;

/** The text of a match group, sliced out of `src` so it keeps its source offsets. */
function group(src: Tracked, m: RegExpExecArray, i: number): Tracked {
  const [start, end] = groupAt(m, i);
  return slice(src, start, end);
}
/** Where a match group of a `d` pattern is. */
function groupAt(m: RegExpExecArray, i: number): [start: number, end: number] {
  const at = m.indices?.[i];
  if (!at) throw new Error(`the pattern gave no place for group ${i}: it needs the d flag`);
  return at;
}

/**
 * The line reader behind `markdownToScript`, over a `Tracked` source: the same segments, each with
 * where it came from. The one place the line rules of the draft format live (see the file header).
 */
export function scanScript(source: Tracked, opts: { labelStartsSegment?: boolean } = {}): ScannedSegment[] {
  const out: ScannedSegment[] = [];
  // the text of `current` in parts, joined at flush (joining as it grows is quadratic)
  let current: ScannedSegment | null = null;
  let parts: Tracked[] = [];
  const nl = synth("\n");

  function flush() {
    if (current) {
      current.text = trim(concat(...parts));
      current.segment.text = current.text.text;
      if (current.text.text || current.segment.type === "heading") {
        out.push(current);
      }
      current = null;
    }
  }

  for (const line of split(source, /\n/)) {
    const trimmed = trim(line);

    // Blank line → segment boundary
    if (!trimmed.text) {
      flush();
      continue;
    }

    // Heading: # text, ## text, etc.
    const headingMatch = HEADING_LINE_RE.exec(trimmed.text);
    if (headingMatch) {
      flush();
      // runs of spaces are one, as in the grammar
      const text = trim(replace(group(trimmed, headingMatch, 2), /\s+/g, (m, src) => synth(" ", offsetAt(src, m.index))));
      out.push({
        segment: { type: "heading", level: headingMatch[1].length, text: text.text },
        text,
        lines: [trimmed],
      });
      continue;
    }

    // Blockquote with speaker: > Speaker: text, or > **Speaker:** text
    const quoteWithSpeaker = SPEAKER_LINE_D_RE.exec(trimmed.text);
    if (quoteWithSpeaker) {
      const speaker = (quoteWithSpeaker[1] ?? quoteWithSpeaker[2]).replace(/\s+/g, " ").trim();
      const body = group(trimmed, quoteWithSpeaker, 3);
      if (!opts.labelStartsSegment && current?.segment.type === "speech" && current.segment.speaker === speaker) {
        // The same speaker's label again with no blank line between: the turn's next paragraph
        parts.push(nl, body);
        current.lines.push(trimmed);
        continue;
      }
      flush();
      const label = trimEnd(slice(trimmed, 0, groupAt(quoteWithSpeaker, 3)[0]));
      current = { segment: { type: "speech", speaker, text: "" }, text: EMPTY, lines: [trimmed], label };
      parts = [body];
      continue;
    }

    // Blockquote continuation: > text (no speaker label)
    const quoteContinuation = QUOTE_LINE_RE.exec(trimmed.text);
    if (quoteContinuation) {
      const contText = group(trimmed, quoteContinuation, 1);
      if (current?.segment.type === "speech" && current.segment.speaker) {
        // Continuation of current speech segment
        // Empty continuation (bare ">") becomes blank line within text
        parts.push(nl, contText);
        current.lines.push(trimmed);
      } else {
        // Orphan blockquote — start new speech segment without speaker
        flush();
        current = { segment: { type: "speech", text: "" }, text: EMPTY, lines: [trimmed] };
        parts = [contText];
      }
      continue;
    }

    // Plain text — narration (speech without speaker)
    if (current?.segment.type === "speech" && !current.segment.speaker) {
      // Continue narration
      parts.push(nl, trimmed);
      current.lines.push(trimmed);
    } else {
      flush();
      current = { segment: { type: "speech", text: "" }, text: EMPTY, lines: [trimmed] };
      parts = [trimmed];
    }
  }

  flush();
  return out;
}

// ─── Serializer: Script → markdown ──────────────────────────────────────────

/**
 * Serialize a Script back to markdown string.
 *
 * Round-trip contract: markdownToScript(scriptToMarkdown(script)) ≡ script
 *
 * Writes only the tape format: every quote line carries its `> Speaker:` label, so a turn of
 * several paragraphs (`\n` in its text) is that many labelled lines with no blank line between,
 * which the parser reads back as one segment.
 *
 * Only normalizations:
 *   - Single blank line between segments
 *   - Trailing whitespace stripped from lines
 *   - Trailing newline at end of file
 */
export function scriptToMarkdown(script: Script): string {
  const blocks: string[] = [];

  for (const seg of script.segments) {
    if (seg.type === "heading") {
      const hashes = "#".repeat(seg.level ?? 1);
      blocks.push(`${hashes} ${seg.text}`);
    } else if (seg.speaker) {
      // Speech with speaker: every paragraph of the turn gets "> Speaker: ", on adjacent lines.
      // An empty paragraph is a bare ">".
      const lines = seg.text.split("\n");
      const label = speakerLabelFor(seg.speaker);
      const formatted = lines.map((line, i) => (i === 0 || line.trim() ? `> ${label}: ${line}` : ">"));
      blocks.push(formatted.join("\n"));
    } else {
      // Narration (no speaker, no blockquote prefix)
      blocks.push(seg.text);
    }
  }

  return blocks.join("\n\n") + "\n";
}

/**
 * Render a Script as website-publish markdown — the podcast episode-page /
 * `transcript_with_times.md` format for pair-debug episodes:
 *
 *   ## Heading                 (all headings forced to H2)
 *   **Host:** text…            (bold capitalized label, NO blockquote)
 *   plain prose…               (narration: speech with no speaker)
 *
 * This is the format `transcript_to_website.py` copies verbatim into the
 * episode page (see writing/<ep>/transcript_with_times.md and
 * website/content/episodes/<ep>.md). It deliberately differs from
 * `scriptToMarkdown` (the `> speaker:` draft format used for editing):
 * publishing wants bold labels and H2s, not blockquotes.
 *
 * Speaker ids are mapped to display names via `speakerNames` (keyed by
 * lowercased id, e.g. {host: "Host"}); the default title-cases each word.
 * No timestamps are emitted — the heading TOC derives those from a separate
 * alignment file, and the website strips inline times regardless.
 */
export function scriptToPublishMarkdown(
  script: Script,
  opts: { speakerNames?: Record<string, string> } = {},
): string {
  const names = opts.speakerNames ?? {};
  const display = (s: string): string =>
    names[s.toLowerCase()] ?? s.replace(/\b\w/g, (c) => c.toUpperCase());

  const blocks: string[] = [];
  for (const seg of script.segments) {
    if (seg.type === "heading") {
      blocks.push(`## ${seg.text}`);
    } else if (seg.speaker) {
      // Bold label, no blockquote. Internal \n already flattened upstream;
      // collapse any stragglers so each turn is one paragraph.
      blocks.push(`**${display(seg.speaker)}:** ${seg.text.replace(/\s*\n\s*/g, " ").trim()}`);
    } else {
      blocks.push(seg.text.replace(/\s*\n\s*/g, " ").trim());
    }
  }

  return blocks.join("\n\n") + "\n";
}

/**
 * Split speech segments whose text contains \n into multiple segments —
 * one per paragraph — preserving the speaker on each.
 *
 * Used to render existing in-tau paragraph breaks as blank-line markdown
 * paragraphs instead of adjacent labelled lines, so an external transcript
 * cleaner sees the existing structure plainly and doesn't try to "break"
 * positions that are already broken. The diff layer walks the ORIGINAL
 * mapped segments per source tau and joins paragraphed segments with \n,
 * so flattening only affects markdown rendering — never pass the flattened
 * script back to the diff.
 *
 * Word count and order preserved. Headings pass through unchanged.
 */
export function flattenInternalParagraphs(script: Script): Script {
  const segments: ScriptSegment[] = [];
  for (const seg of script.segments) {
    if (seg.type !== "speech" || !seg.text.includes("\n")) {
      segments.push(seg);
      continue;
    }
    const paragraphs = seg.text.split("\n").map((p) => p.trim()).filter(Boolean);
    for (const para of paragraphs) {
      const newSeg: ScriptSegment = { type: "speech", text: para };
      if (seg.speaker) newSeg.speaker = seg.speaker;
      segments.push(newSeg);
    }
  }
  return { segments };
}

/**
 * Merge consecutive same-speaker speech segments into one. Adjacent narration
 * (no speaker) segments also merge. Headings break runs and pass through.
 *
 * Each tau in a Descript composition becomes its own segment in `toScript()`,
 * which produces fragmented "> Speaker: ..." lines when one speaker turn was
 * recorded as multiple taus. Coalescing produces "draft-shaped" markdown
 * suitable for direct text-vs-text diff against an authored script.
 */
export function coalesceScript(script: Script): Script {
  const out: ScriptSegment[] = [];
  for (const seg of script.segments) {
    const last = out[out.length - 1];
    const canMerge =
      last
      && last.type === "speech"
      && seg.type === "speech"
      && last.speaker === seg.speaker;
    if (canMerge) {
      // Join with a space at the tau boundary, but only collapse runs of
      // spaces/tabs — never newlines. Within-tau \n encodes paragraph breaks;
      // collapsing /\s+/ would silently destroy them.
      last.text = `${last.text} ${seg.text}`.replace(/[ \t]+/g, " ").replace(/^[ \t]+|[ \t]+$/g, "");
    } else {
      out.push({ ...seg });
    }
  }
  return { segments: out };
}
