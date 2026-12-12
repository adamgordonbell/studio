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
  const lines = text.split("\n");
  const segments: ScriptSegment[] = [];
  let current: ScriptSegment | null = null;

  function flush() {
    if (current) {
      current.text = current.text.trim();
      if (current.text || current.type === "heading") {
        segments.push(current);
      }
      current = null;
    }
  }

  for (const line of lines) {
    const trimmed = line.trim();

    // Blank line → segment boundary
    if (!trimmed) {
      flush();
      continue;
    }

    // Heading: # text, ## text, etc.
    const headingMatch = trimmed.match(/^(#{1,6})\s+(.*)/);
    if (headingMatch) {
      flush();
      segments.push({
        type: "heading",
        level: headingMatch[1].length,
        text: headingMatch[2].replace(/\s+/g, " ").trim(), // runs of spaces are one, as in the grammar
      });
      continue;
    }

    // Blockquote with speaker: > Speaker: text, or > **Speaker:** text
    const quoteWithSpeaker = trimmed.match(SPEAKER_LINE_RE);
    if (quoteWithSpeaker) {
      const speaker = (quoteWithSpeaker[1] ?? quoteWithSpeaker[2]).replace(/\s+/g, " ").trim();
      if (!opts.labelStartsSegment && current?.type === "speech" && current.speaker === speaker) {
        // The same speaker's label again with no blank line between: the turn's next paragraph
        current.text += "\n" + quoteWithSpeaker[3];
        continue;
      }
      flush();
      current = { type: "speech", speaker, text: quoteWithSpeaker[3] };
      continue;
    }

    // Blockquote continuation: > text (no speaker label)
    const quoteContinuation = trimmed.match(/^>\s*(.*)/);
    if (quoteContinuation) {
      if (current?.type === "speech" && current.speaker) {
        // Continuation of current speech segment
        // Empty continuation (bare ">") becomes blank line within text
        const contText = quoteContinuation[1];
        current.text += "\n" + contText;
      } else {
        // Orphan blockquote — start new speech segment without speaker
        flush();
        current = { type: "speech", text: quoteContinuation[1] };
      }
      continue;
    }

    // Plain text — narration (speech without speaker)
    if (current?.type === "speech" && !current.speaker) {
      // Continue narration
      current.text += "\n" + trimmed;
    } else {
      flush();
      current = { type: "speech", text: trimmed };
    }
  }

  flush();
  return { segments };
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
      const formatted = lines.map((line, i) => (i === 0 || line.trim() ? `> ${seg.speaker}: ${line}` : ">"));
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
