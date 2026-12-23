/**
 * draft-model.ts — the draft reader: `parseDraft` (the draft as written), `buildSegments` (what the
 * build matches) and `draftModel` (the same reading, line by line, with where everything is).
 *
 * One pass reads a draft. Comments come out, a quote's leading `...` comes off (build only), a
 * line struck out whole gets its `~~` after its marker, `scanScript` reads the lines, a trailing
 * `{@t}` becomes the anchor, `~~struck~~` words are cut (build) or unmarked (as written), and each
 * ` ... ` join splits a segment into pieces. It runs over `Tracked` text, so every character of the
 * answer still knows its offset in the file: `draftModel` reports those offsets, and
 * `buildSegments` is the same pass with them dropped.
 *
 * The grammar in `episode-format/` and its `conformance/` fixtures are the specification;
 * `test/episode-format-conformance.test.ts` holds `parseDraft` to `<name>.json` and
 * `buildSegments` and `draftModel` to `<name>.pieces.json`.
 */

import { SPEAKER_LABEL, scanScript, type ScannedSegment, type ScriptSegment } from "../script.js";
import * as T from "../tracked-text.js";
import type { Range, Tracked } from "../tracked-text.js";
import { splitHyphens, wordKey } from "../word-key.js";

export type { Range } from "../tracked-text.js";

/** One segment on its way through the reader: the segment, and its text with source offsets. */
interface Seg {
  seg: ScriptSegment;
  text: Tracked;
}

/**
 * A line struck out whole with the `~~` before its block marker: `~~> Name: text~~`,
 * `~~# Heading~~`. Group 1 is the indent, group 2 the marker (a quote's label included).
 */
const STRUCK_LINE_RE = new RegExp(String.raw`^([ \t]*)~~[ \t]*((?:${SPEAKER_LABEL}|>[> \t]*|#{1,6}[ \t])[ \t]*)`, "gm");

const COMMENT_RE = /<!--[\s\S]*?-->/g;

/**
 * How much of a line's text is inside `~~` strikeout, the way the episode-format grammar counts
 * it: `all` when no word is left once every `~~…~~` run is taken out, else `part`.
 */
function strikeState(text: string): "part" | "all" | undefined {
  if (!text.includes("~~")) return undefined;
  return /[\p{L}\p{N}_]/u.test(text.replace(/~~[\s\S]*?~~/g, "")) ? "part" : "all";
}

/** Each line of `t` trimmed, then the whole trimmed: `t.split("\n").map(trim).join("\n").trim()`. */
function trimLines(t: Tracked): Tracked {
  return T.trim(T.join(T.split(t, /\n/).map(T.trim), "\n"));
}

/** The draft as written: `~~` markers out of a segment's text, the words kept, and on a speech
 *  segment a note of how much was struck. The build does not use this: see `cutStrikes`. */
function readStrikes({ seg, text }: Seg): Seg {
  if (!seg.text.includes("~~")) return { seg, text };
  const t = trimLines(T.replace(text, /~~/g, () => T.EMPTY));
  const struck = seg.type === "speech" ? strikeState(seg.text) : undefined;
  return { seg: struck ? { ...seg, text: t.text, struck } : { ...seg, text: t.text }, text: t };
}

const HAS_WORD_RE = /[\p{L}\p{N}]/u;
const TRIM_RE = /~~[\s\S]*?~~/;

/**
 * The build's reading of `~~`: inside a line, `~~text~~` is a trim, and those words are cut. They
 * are in the recording, between what is kept, so the kept text on each side of a cut is matched on
 * its own: the pieces are joined with ` ... ` and `splitOnEllipsis` makes a segment of each, the
 * same as a join the draft wrote itself. A cut at the start or end of a line leaves one piece. A
 * line with no word left (a whole struck line) comes back empty and is not built. A `~~` with no
 * partner cuts nothing. `struck` is each trim, its `~~` included.
 */
function cutStrikes({ seg, text }: Seg): Seg & { struck: Tracked[] } {
  if (!seg.text.includes("~~")) return { seg, text, struck: [] };
  const struck = [...text.text.matchAll(new RegExp(TRIM_RE.source, "g"))].map((m) =>
    T.slice(text, m.index, m.index + m[0].length),
  );
  const pieces = T.split(text, TRIM_RE)
    .map((piece) => trimLines(T.replace(piece, /[ \t]*~~[ \t]*/g, () => T.synth(" "))))
    .filter((piece) => HAS_WORD_RE.test(piece.text))
    // a cut beside a ` ... ` the draft already has is one cut
    .map((piece, i, all) => {
      let p = i > 0 ? T.replace(piece, /^(?:\.{3,}|…)\s+/, () => T.EMPTY) : piece;
      if (i < all.length - 1) p = T.replace(p, /\s+(?:\.{3,}|…)$/, () => T.EMPTY);
      return p;
    });
  if (seg.type !== "speech") {
    const t = T.join(pieces, " ");
    return { seg: { ...seg, text: t.text }, text: t, struck };
  }
  const t = T.join(pieces, " ... ");
  return { seg: { ...seg, text: t.text, struck: strikeState(seg.text) }, text: t, struck };
}

/** A quote line's label, then the leading `...` that marks a mid-turn start. */
const LEADING_ELLIPSIS_RE = new RegExp(String.raw`^(${SPEAKER_LABEL}\s*)\.{3}\s*`, "gm");

/**
 * Trailing `{@t}` on a speech line → `segment.anchor` (seconds), removed from the
 * text. `t` is seconds (`754.3`), `m:ss.s` (`12:34.5`) or `h:mm:ss.s`. Lines
 * without one are untouched and match exactly as before.
 */
export const ANCHOR_RE = /\s*\{@\s*((?:\d+:)?(?:\d+:)?\d+(?:\.\d+)?)\s*\}\s*$/;
export function parseAnchorTime(t: string): number {
  return t.split(":").reduce((acc, part) => acc * 60 + Number(part), 0);
}
function extractAnchor({ seg, text }: Seg): Seg & { anchorText?: Tracked } {
  if (seg.type !== "speech") return { seg, text };
  const m = ANCHOR_RE.exec(seg.text);
  if (!m) return { seg, text };
  const t = T.trimEnd(T.slice(text, 0, m.index));
  return {
    seg: { ...seg, text: t.text, anchor: parseAnchorTime(m[1]) },
    text: t,
    anchorText: T.trim(T.slice(text, m.index)),
  };
}

/** A scanned segment on its way through the build: the line it came from, what the build kept. */
interface Read {
  scanned: ScannedSegment;
  /** The segment with its anchor off, as written otherwise. */
  uncut: Seg;
  /** The segment after the anchor is off and the struck words are cut (build) or unmarked. */
  cut: Seg;
  /** Whether the build makes a segment of it (false: a line struck out whole, an empty line). */
  kept: boolean;
  anchor?: Tracked;
  struck: Tracked[];
  /** The leading `...` the build took off, the dots and the space after them. */
  ellipsis?: Tracked;
}

/** A draft's segments before the ` ... ` split. `forBuild` takes the leading `...` off quote lines
 *  and cuts struck words. */
function readDraft(markdown: string, forBuild = false): Read[] {
  // Strip HTML comments (<!-- ... -->)
  let cleaned = T.replace(T.track(markdown), COMMENT_RE, () => T.EMPTY);
  // Strip leading ... segment-break markers from quotes. Each is kept by the offset of the `>`
  // its line starts with (the pattern allows no indent), which is where that line's label starts.
  const ellipses = new Map<number, Tracked>();
  if (forBuild) {
    cleaned = T.replace(cleaned, LEADING_ELLIPSIS_RE, (m, src) => {
      const keep = m.index + m[1].length;
      ellipses.set(T.offsetAt(src, m.index), T.slice(src, keep, m.index + m[0].length));
      return T.slice(src, m.index, keep);
    });
  }
  // A whole struck line is still the quote or heading it was: put the `~~` after its marker.
  cleaned = T.replace(cleaned, STRUCK_LINE_RE, (m, src) => {
    const indentEnd = m.index + m[1].length;
    const end = m.index + m[0].length;
    return T.concat(
      T.slice(src, m.index, indentEnd),
      T.slice(src, end - m[2].length, end),
      T.slice(src, indentEnd, indentEnd + 2),
    );
  });
  const scanned = scanScript(cleaned, { labelStartsSegment: true });
  if (forBuild) {
    // the anchor first: it ends the line, after any cut
    return scanned.map((scanned) => {
      const seg: Seg = { seg: scanned.segment, text: scanned.text };
      const uncut = extractAnchor(seg);
      const cut = cutStrikes(uncut);
      const kept = cut.seg.text !== "" || (cut.seg.type === "heading" && !seg.seg.text.includes("~~"));
      const ellipsis = scanned.label && ellipses.get(T.offsetAt(scanned.label, 0));
      return { scanned, uncut, cut, kept, anchor: uncut.anchorText, struck: cut.struck, ellipsis };
    });
  }
  return scanned.map((scanned) => {
    const uncut = extractAnchor({ seg: scanned.segment, text: scanned.text });
    const unmarked = readStrikes({ seg: scanned.segment, text: scanned.text });
    const kept = unmarked.seg.type === "heading" || unmarked.seg.text !== "";
    const cut = extractAnchor(unmarked);
    return { scanned, uncut, cut, kept, anchor: cut.anchorText, struck: [] };
  });
}

/**
 * Parse a markdown draft into segments: the draft as written. The episode-format conformance
 * fixtures hold this to the grammar.
 *
 * Wraps `markdownToScript` with these transforms:
 *   - strips HTML comments
 *   - strips `~~` strikethrough markers (text is preserved; `struck` records how much was struck)
 *   - moves a trailing `{@t}` to `anchor`
 *   - splits speech segments on mid-quote ` ... ` / ` … ` (see `splitOnEllipsis`)
 */
export function parseDraft(markdown: string): ScriptSegment[] {
  return splitTracked(
    readDraft(markdown)
      .filter((r) => r.kept)
      .map((r) => r.cut),
  ).map((p) => p.seg);
}

/**
 * The segments the build matches. Two things differ from `parseDraft`, the draft as written:
 *   - the leading `...` of a labelled quote line is taken off. The marker says the turn starts
 *     mid-sentence, its start trimmed; it is not something to find in the recording or show in the
 *     composition.
 *   - `~~struck~~` words are cut (`cutStrikes`): a trim inside a line splits it into pieces, and a
 *     line struck whole is gone.
 * So the indices are this function's own, not `parseDraft`'s; `draftLines` addresses these.
 */
export function buildSegments(markdown: string): ScriptSegment[] {
  return splitTracked(
    readDraft(markdown, true)
      .filter((r) => r.kept)
      .map((r) => r.cut),
  ).map((p) => p.seg);
}

/**
 * Mid-quote ellipsis acts as a "skip middle" splitter — turns one quote into
 * N independently-matched pieces that emit as N taus, but render as one
 * paragraph in Descript UI (intermediate taus carry no trailing `\n`) and
 * coalesce to one line in the dump (`coalesceScript` joins on space). The
 * leading `... ` we re-attach to pieces 2..N is what survives the round-trip
 * back through `parseDraft` → another split.
 *
 * Splitter rule: whitespace + 3+ dots (or `…`) + whitespace, and at least one
 * non-empty word on each side. This skips trailing/leading stylistic
 * ellipsis ("I trailed off…") and natural-pause mid-word forms ("well...what").
 */
const ELLIPSIS_SPLIT_RE = /\s+(?:\.{3,}|…)\s+/;

export function splitOnEllipsis(segments: ScriptSegment[]): ScriptSegment[] {
  return splitTracked(segments.map((seg) => ({ seg, text: T.synth(seg.text) }))).map((p) => p.seg);
}

/** The marker every piece of an ellipsis-split line but the first starts with. It is not speech. */
export const CONTINUATION = "... ";

/** A segment's text without a leading continuation marker, in any spelling of the ellipsis. */
export const stripContinuation = (text: string): string => text.replace(/^\s*(?:\.{3,}|…)\s+/, "");

/**
 * The text a segment is searched for in the transcript: no continuation marker, and hyphens as word
 * breaks, the way the alignment's words are split.
 */
export const matchText = (seg: ScriptSegment): string => splitHyphens(stripContinuation(seg.text));

/** A segment out of the split, and its piece: the segment's text without the `... ` put back on
 *  the front of every piece but the first. `of` is the index of the segment it was split from. */
interface Split extends Seg {
  piece: Tracked;
  of: number;
}

function splitTracked(segments: Seg[]): Split[] {
  const out: Split[] = [];
  segments.forEach(({ seg, text }, of) => {
    if (seg.type !== "speech" || !ELLIPSIS_SPLIT_RE.test(seg.text)) {
      out.push({ seg, text, piece: text, of });
      return;
    }
    const parts = T.split(text, ELLIPSIS_SPLIT_RE)
      .map(T.trim)
      .filter((p) => p.text);
    if (parts.length <= 1) {
      out.push({ seg, text, piece: text, of });
      return;
    }
    parts.forEach((part, i) => {
      const t = i === 0 ? part : T.concat(T.synth(CONTINUATION), part);
      out.push({
        seg: {
          ...seg,
          text: t.text,
          continuesAsParagraph: i < parts.length - 1 ? true : undefined,
          anchor: i === 0 ? seg.anchor : undefined,
        },
        text: t,
        piece: part,
        of,
      });
    });
  });
  return out;
}

// ─── The line model ─────────────────────────────────────────────────────────

/**
 * One word of a piece the way the build's exact tier reads it: the piece's text with hyphens and
 * dashes as word breaks, split on white space, each word keyed by the one comparison rule
 * (`wordKey`, lib/word-key.ts), the empty ones dropped: `wordKeys` of the piece, with places.
 */
export interface DraftWord {
  /** The word as split (hyphens already breaks). */
  text: string;
  /** What the matcher compares. */
  norm: string;
  range: Range;
}

/** One kept piece of a line: what the build matches as one segment. */
export interface DraftPiece {
  /** The kept text, without the `... ` the build writes before every piece but the first. */
  text: string;
  /** From its first kept character to its last; a comment inside it is inside the range. */
  range: Range;
  /** Its index in `buildSegments(markdown)` (`DraftModel.segments`). */
  seg: number;
  words: DraftWord[];
}

/**
 * One line of a draft as the build reads it: a `> Name:` quote line (with any `>` lines that carry
 * it on), or a narration paragraph (its wrapped lines). Headings are not lines here. Every range is
 * [start, end) offsets into the markdown string (JavaScript string indices, not bytes).
 */
export type DraftModelLine = QuoteLine | NarrationLine;

/** A line with a speaker label: tape. */
export interface QuoteLine extends DraftLineRanges {
  kind: "quote";
  /** The speaker as the build reads the label: runs of space as one. */
  speaker: string;
  /** The label as written, `>` to the colon (`> Sam:`, `> **Sam:**`). */
  label: { range: Range; text: string };
}

/** A line with no label. A `> text` line with none (not tape format) is one, as it is to the build. */
export interface NarrationLine extends DraftLineRanges {
  kind: "narration";
  speaker?: undefined;
  label?: undefined;
}

interface DraftLineRanges {
  /** 1-based file lines, first and last (inclusive). */
  first: number;
  last: number;

  /** Whether the first line starts with a space or a tab. */
  indented: boolean;
  /** From the first character of the line to the last. */
  range: Range;
  /** After the label, up to the anchor: the text, its leading `...`, cuts and comments included. */
  body: Range;
  /** The `...` the build takes off the front of a quote (the three dots). */
  leadingEllipsis?: Range;
  /** The trailing `{@t}`, and its time in seconds. */
  anchor?: { range: Range; seconds: number };
  /** Each `~~…~~` trim, its markers included. A line struck out whole is one, from before its `>`. */
  struck: Range[];
  /** Each `<!-- … -->` that opens on one of the line's file lines or inside its range. */
  comments: Range[];
  /** What the build matches, in order. Empty when nothing is kept (a line struck out whole). */
  pieces: DraftPiece[];
}

/** A heading of a draft. */
export interface DraftHeading {
  text: string;
  /** 1-based file line. */
  line: number;
  /** Its text, after the `#`s: from its first character to its last. */
  range: Range;
  /** Its index in `DraftModel.segments`. */
  seg: number;
}

export interface DraftModel {
  lines: DraftModelLine[];
  headings: DraftHeading[];
  /** `buildSegments(markdown)`, which `DraftPiece.seg` indexes. */
  segments: ScriptSegment[];
}

/**
 * The draft line by line, with where everything is, from the same reading as `buildSegments`
 * (whose segments come with it). For code that rewrites a line in place: its label, body, anchor,
 * trims, comments and kept pieces as offsets into `markdown`.
 */
export function draftModel(markdown: string): DraftModel {
  const reads = readDraft(markdown, true);
  const lineStarts = [0];
  for (let i = 0; i < markdown.length; i++) if (markdown[i] === "\n") lineStarts.push(i + 1);
  const lineOf = (offset: number): number => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const comments = [...markdown.matchAll(COMMENT_RE)].map((m) => ({ start: m.index, end: m.index + m[0].length }));
  const must = (t: Tracked): Range => {
    const r = T.span(t);
    if (!r) throw new Error(`draft model: text with no place in the draft ("${t.text.slice(0, 40)}") — report this`);
    return r;
  };

  const kept = reads.filter((r) => r.kept);
  const split = splitTracked(kept.map((r) => r.cut));
  const segments = split.map((p) => p.seg);
  const piecesOf = new Map<Read, DraftPiece[]>();
  const headings: DraftHeading[] = [];
  split.forEach((p, seg) => {
    const read = kept[p.of];
    if (read.scanned.segment.type !== "speech") {
      const range = T.span(p.text);
      if (range) headings.push({ text: p.seg.text, line: lineOf(range.start), range, seg });
      return;
    }
    const list = piecesOf.get(read) ?? [];
    list.push({ text: p.piece.text, range: must(p.piece), seg, words: wordsOf(p.piece) });
    piecesOf.set(read, list);
  });

  const lines: DraftModelLine[] = [];
  for (const read of reads) {
    const { scanned } = read;
    if (scanned.segment.type !== "speech") continue;
    const range: Range = {
      start: must(scanned.lines[0]).start,
      end: must(scanned.lines[scanned.lines.length - 1]).end,
    };
    const first = lineOf(range.start);
    const last = lineOf(range.end - 1);
    const labelRange = scanned.label && must(scanned.label);
    const label = labelRange && { range: labelRange, text: markdown.slice(labelRange.start, labelRange.end) };
    const leadingEllipsis = read.ellipsis && T.span(T.slice(read.ellipsis, 0, 3));
    // the text after the label and before the anchor, with the `...` the build took off (a line
    // struck out whole has its opening `~~` before the label: that is not the body)
    const afterLabel = labelRange?.end ?? range.start;
    const inBody = T.span(T.concat(read.ellipsis ?? T.EMPTY, read.uncut.text), afterLabel);
    const body: Range = inBody ?? { start: afterLabel, end: afterLabel };
    lines.push({
      first,
      last,
      ...(scanned.segment.speaker && label ? { kind: "quote", speaker: scanned.segment.speaker, label } : { kind: "narration" }),
      indented: /[ \t]/.test(markdown[lineStarts[first - 1]] ?? ""),
      range,
      body,
      ...(leadingEllipsis ? { leadingEllipsis } : {}),
      ...(read.anchor && read.cut.seg.anchor !== undefined ? { anchor: { range: must(read.anchor), seconds: read.cut.seg.anchor } } : {}),
      struck: read.struck.map(must),
      comments: comments.filter(
        (c) => (lineOf(c.start) >= first && lineOf(c.start) <= last) || (c.start < range.end && c.end > range.start),
      ),
      pieces: piecesOf.get(read) ?? [],
    });
  }
  return { lines, headings, segments };
}

/** The exact tier's words of a piece (see `DraftWord`). */
function wordsOf(piece: Tracked): DraftWord[] {
  const broken = T.replace(piece, /[-–—]+/g, (m, src) => T.synth(" ", T.offsetAt(src, m.index)));
  const out: DraftWord[] = [];
  for (const m of broken.text.matchAll(/\S+/g)) {
    const norm = wordKey(m[0]);
    const range = T.span(T.slice(broken, m.index, m.index + m[0].length));
    if (norm && range) out.push({ text: m[0], norm, range });
  }
  return out;
}
