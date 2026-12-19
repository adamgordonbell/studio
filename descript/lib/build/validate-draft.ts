/**
 * validate-draft.ts — Pre-flight guard for build drafts.
 *
 * Runs BEFORE any matching/uploading (and, in the build CLI, before auth or
 * project fetch) so a malformed draft fails fast and offline — never reaching
 * Descript, never producing a silently-wrong composition.
 *
 * Two real incidents on one episode motivate this:
 *   1. A Roughdraft review left CriticMarkup annotations ({--...--}, {++...++},
 *      {~~old~>new~~}, {==...==}, {>>comment<<}, {id="..."}) in the draft. The
 *      parser would treat the markup as literal dialogue and mis-match silently.
 *   2. The same tool collapsed an H1 + H2 + ~12 `> speaker:` turns onto ONE
 *      physical line. `markdownToScript` saw a single ATX heading and emitted a
 *      giant no-audio text card — silently.
 *
 * A third rule holds the draft to the tape format: every `>` line carries a `Name:` label. A
 * `> text` line with none (a label lost or misspelt, a quoted document, a Markdown blockquote
 * from the published transcript's format) has no speaker to match it to.
 *
 * A fourth does the same for a struck heading: `~~# Heading~~` is not a heading the format has.
 * It is what is left of marking a section as done, and the line should be deleted.
 *
 * Three more are lines that look like a heading or a tape line and are neither: `#Title` (no
 * space after the `#`; not a heading in CommonMark, and narration to the parser), seven or more
 * `#` (the same), and an indented `  > Name:` line (tape starts at the margin; the build would read
 * it, the episode chain would not). And three more the tape format has no use for: a list line
 * (`- item`), a label with no text after it (`> Sam:`), and a `~~` strike that opens on one line
 * and closes on another (a trim is inside one line).
 *
 * The format rules (every rule but criticmarkup and the collapsed ones) are the ones
 * `episode-format lint` reports under the same names; `episode-format/conformance/lint/` holds both.
 *
 * Structured as a small array of named rules so future checks slot in. Each rule
 * scans the raw draft text (line-based) and returns zero or more violations.
 */

import { SPEAKER_LINE_RE } from "../script.js";
import { draftModel } from "./draft-model.js";

export interface DraftViolation {
  /** The rule that produced this violation. */
  rule: string;
  /** 1-based line number in the draft. */
  line: number;
  /** Short excerpt of the offending line (trimmed, capped). */
  excerpt: string;
  /** Actionable hint for the human. */
  hint: string;
}

interface DraftRule {
  name: string;
  /** Return one violation per offending line (rule pre-fills `rule`). */
  scan(lines: string[]): Array<Omit<DraftViolation, "rule">>;
}

/** Cap an excerpt so the failure summary stays readable. */
function excerpt(line: string, max = 90): string {
  const t = line.trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

/**
 * A `> Speaker:` turn marker. Matches a `>` blockquote lead, whitespace, a
 * speaker label (starts with a word char, no `:`/`>`/newline inside), then a
 * colon. Global so we can count multiple on one physical line. Mirrors the
 * label shape `markdownToScript`/`parseDraft` recognize.
 */
const SPEAKER_TURN_RE = /(^|\s)>\s+[A-Za-z][^:>\n]*?:/g;

/** A line struck out from its start whose text is a heading: `~~# Title~~`, `~~## Title`. */
const STRUCK_HEADING_RE = /^\s*~~\s*#{1,6}(?:\s|~~|$)/;

/** `#Title`: one to six `#` and then no space. */
const HEADING_NO_SPACE_RE = /^\s*#{1,6}[^#\s]/;
/** Seven or more `#`. */
const HEADING_TOO_DEEP_RE = /^\s*#{7,}/;
/** A `>` line (struck whole or not) that does not start at the margin. */
const INDENTED_TAPE_RE = /^[ \t]+(?:~~\s*)?>/;

/** `- item`. */
/** `- item` (indented or not), and `* item`, `+ item`, `1. item` at the margin. */
const LIST_LINE_RE = /^(?:[ \t]*- |[*+] |\d+\. )/;

/** What may follow a label on an empty-label line: punctuation (no letter or digit, so no word
 *  as words are compared) and a take anchor, nothing else. */
const NO_WORDS_RE = /^(?:[^A-Za-z0-9{]|\{(?!@))*(?:\{@\s*(?:\d+:)?(?:\d+:)?\d+(?:\.\d+)?\s*\}\s*)?$/;

/** CriticMarkup opener + attribute-tail markers, each with a friendly name. */
const CRITIC_MARKERS: Array<{ token: string; label: string }> = [
  { token: "{--", label: "deletion" },
  { token: "{++", label: "insertion" },
  { token: "{~~", label: "substitution" },
  { token: "{==", label: "highlight" },
  { token: "{>>", label: "comment" },
  { token: '{id="', label: "attribute tail" },
];

const CRITIC_HINT =
  'draft contains CriticMarkup review annotations — resolve/strip them first (e.g. finish the Roughdraft pass)';

const COLLAPSED_HINT =
  "line appears to contain multiple collapsed speaker turns — restore line breaks (one `> Speaker:` per line)";

const HEADING_COLLAPSE_HINT =
  "heading line also carries a speaker turn — the whole line will parse as one no-audio heading; restore line breaks";

const UNLABELLED_HINT =
  "quote line has no speaker label — start it `> Name: ` (one to three capitalised words, or one word), or make it narration by dropping the `>`";

const STRUCK_HEADING_HINT =
  "heading is struck out — the tape format has no struck heading; delete the line (or drop the `~~` to keep the heading)";

const HEADING_NO_SPACE_HINT =
  "`#` with no space after it is not a heading (CommonMark) — write `# Title`, or drop the `#` if it is narration";

const HEADING_TOO_DEEP_HINT = "more than six `#` is not a heading — use `#` to `######`";

const INDENTED_TAPE_HINT = "tape line is indented — start the `>` at the margin";

const LIST_LINE_HINT = "the tape format has no lists — make the line narration, or a `> Name:` tape line";

const EMPTY_LABEL_HINT = "speaker label with no words after it — delete the line, or put the words back";

const STRIKE_UNPAIRED_HINT = "`~~` with no partner — close the strike on this line, or delete the `~~`";

const COMMENT_JOINS_LINES_HINT =
  "comment opens after text and closes before text on a later line — the two lines may read as one or two; end the comment on its own line";

const STRIKE_ACROSS_LINES_HINT =
  "strike opens here and closes on a later line — a trim is inside one line; close it on this line (one strike per line)";

/** The draft's lines with HTML comments blanked in place, so line numbers hold. */
function visibleLines(lines: string[]): string[] {
  return lines
    .join("\n")
    .replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, " "))
    .split("\n");
}

export const DRAFT_RULES: DraftRule[] = [
  {
    // Rule 1 — CriticMarkup review annotations left in the draft.
    name: "criticmarkup",
    scan(lines) {
      const out: Array<Omit<DraftViolation, "rule">> = [];
      lines.forEach((line, i) => {
        const hit = CRITIC_MARKERS.find((m) => line.includes(m.token));
        if (hit) {
          out.push({
            line: i + 1,
            excerpt: excerpt(line),
            hint: `${CRITIC_HINT} (found ${hit.label} marker \`${hit.token}\`)`,
          });
        }
      });
      return out;
    },
  },
  {
    // Rule 2a — a heading line that also contains a speaker turn (H1/H2 + turns
    // collapsed onto one physical line → one giant no-audio heading card).
    name: "collapsed-heading",
    scan(lines) {
      const out: Array<Omit<DraftViolation, "rule">> = [];
      lines.forEach((line, i) => {
        const isHeading = /^\s*#/.test(line);
        if (!isHeading) return;
        SPEAKER_TURN_RE.lastIndex = 0;
        if (SPEAKER_TURN_RE.test(line)) {
          out.push({ line: i + 1, excerpt: excerpt(line), hint: HEADING_COLLAPSE_HINT });
        }
      });
      return out;
    },
  },
  {
    // Rule 2b — a single physical line carrying TWO OR MORE `> Speaker:` turns.
    name: "collapsed-turns",
    scan(lines) {
      const out: Array<Omit<DraftViolation, "rule">> = [];
      lines.forEach((line, i) => {
        SPEAKER_TURN_RE.lastIndex = 0;
        const matches = line.match(SPEAKER_TURN_RE);
        if (matches && matches.length >= 2) {
          out.push({ line: i + 1, excerpt: excerpt(line), hint: COLLAPSED_HINT });
        }
      });
      return out;
    },
  },
  {
    // Rule 3 — a `> text` line with no `Name:` label. Comments are not part of the draft, and a
    // bare `>` is a paragraph break; a whole struck line (`~~> Name: text~~`) is read without
    // its `~~`.
    name: "unlabelled-quote",
    scan(lines) {
      const out: Array<Omit<DraftViolation, "rule">> = [];
      visibleLines(lines).forEach((raw, i) => {
        const line = raw.trim().replace(/^~~\s*(?=>)/, "");
        if (!line.startsWith(">") || /^[>\s]*(?:~~)?$/.test(line)) return;
        if (!SPEAKER_LINE_RE.test(line)) out.push({ line: i + 1, excerpt: excerpt(lines[i]), hint: UNLABELLED_HINT });
      });
      return out;
    },
  },
  {
    // Rule 4 — a struck heading: `~~# Heading~~`, a line that opens with `~~` and then a heading
    // marker. The same lines `episode-format lint` reports.
    name: "struck-heading",
    scan(lines) {
      const out: Array<Omit<DraftViolation, "rule">> = [];
      visibleLines(lines).forEach((raw, i) => {
        if (STRUCK_HEADING_RE.test(raw)) out.push({ line: i + 1, excerpt: excerpt(lines[i]), hint: STRUCK_HEADING_HINT });
      });
      return out;
    },
  },
  {
    // Rule 5 — `#Title`: not a heading (CommonMark needs the space), read as narration.
    name: "heading-no-space",
    scan(lines) {
      return visibleLines(lines).flatMap((raw, i) =>
        HEADING_NO_SPACE_RE.test(raw) ? [{ line: i + 1, excerpt: excerpt(lines[i]), hint: HEADING_NO_SPACE_HINT }] : [],
      );
    },
  },
  {
    // Rule 6 — seven or more `#`: not a heading, read as narration.
    name: "heading-too-deep",
    scan(lines) {
      return visibleLines(lines).flatMap((raw, i) =>
        HEADING_TOO_DEEP_RE.test(raw) ? [{ line: i + 1, excerpt: excerpt(lines[i]), hint: HEADING_TOO_DEEP_HINT }] : [],
      );
    },
  },
  {
    // Rule 7 — an indented `>` line: tape starts at the margin.
    name: "indented-tape",
    scan(lines) {
      return visibleLines(lines).flatMap((raw, i) =>
        INDENTED_TAPE_RE.test(raw) ? [{ line: i + 1, excerpt: excerpt(lines[i]), hint: INDENTED_TAPE_HINT }] : [],
      );
    },
  },
  {
    // Rule 8 — a list line: the tape format has none.
    name: "list-line",
    scan(lines) {
      return visibleLines(lines).flatMap((raw, i) =>
        LIST_LINE_RE.test(raw) ? [{ line: i + 1, excerpt: excerpt(lines[i]), hint: LIST_LINE_HINT }] : [],
      );
    },
  },
  {
    // Rule 9 — `> Sam:` and no words after the label: nothing, `...`, or only a take anchor (a
    // comment does not count).
    name: "empty-label",
    scan(lines) {
      return visibleLines(lines).flatMap((raw, i) => {
        const m = raw.trim().match(SPEAKER_LINE_RE);
        return m && NO_WORDS_RE.test(m[3]) ? [{ line: i + 1, excerpt: excerpt(lines[i]), hint: EMPTY_LABEL_HINT }] : [];
      });
    },
  },
  {
    // Rule 10 — a strike whose `~~` pair spans lines. The markers pair in order, as Markdown pairs
    // them; a last `~~` with no partner is not this rule's.
    name: "strike-across-lines",
    scan(lines) {
      const text = visibleLines(lines).join("\n");
      const marks = [...text.matchAll(/~~/g)].map((m) => text.slice(0, m.index).split("\n").length);
      const out: Array<Omit<DraftViolation, "rule">> = [];
      for (let k = 0; k + 1 < marks.length; k += 2) {
        if (marks[k] !== marks[k + 1]) out.push({ line: marks[k], excerpt: excerpt(lines[marks[k] - 1]), hint: STRIKE_ACROSS_LINES_HINT });
      }
      return out;
    },
  },
  {
    // Rule 11 — a last `~~` with no partner.
    name: "strike-unpaired",
    scan(lines) {
      const text = visibleLines(lines).join("\n");
      const marks = [...text.matchAll(/~~/g)].map((m) => text.slice(0, m.index).split("\n").length);
      if (marks.length % 2 === 0) return [];
      const line = marks[marks.length - 1];
      return [{ line, excerpt: excerpt(lines[line - 1]), hint: STRIKE_UNPAIRED_HINT }];
    },
  },
  {
    // Rule 12 — a comment that opens after text on one line and closes before text on a later
    // one: taken out, it leaves one line to this parser and two to the grammar.
    name: "comment-joins-lines",
    scan(lines) {
      const md = lines.join("\n");
      const visible = visibleLines(lines).join("\n");
      const out: Array<Omit<DraftViolation, "rule">> = [];
      for (const m of md.matchAll(/<!--[\s\S]*?-->/g)) {
        if (!m[0].includes("\n")) continue;
        const end = m.index + m[0].length;
        const before = visible.slice(visible.lastIndexOf("\n", m.index - 1) + 1, m.index);
        const eol = visible.indexOf("\n", end);
        const after = visible.slice(end, eol < 0 ? visible.length : eol);
        if (before.trim() && after.trim()) {
          const line = md.slice(0, m.index).split("\n").length;
          out.push({ line, excerpt: excerpt(lines[line - 1]), hint: COMMENT_JOINS_LINES_HINT });
        }
      }
      return out;
    },
  },
];

/**
 * Run every rule over a raw draft. Returns violations sorted by line number,
 * then by rule order. Empty array ⇒ the draft is clean.
 */
export function validateDraft(markdown: string): DraftViolation[] {
  const lines = markdown.split("\n");
  const violations: DraftViolation[] = [];
  for (const rule of DRAFT_RULES) {
    for (const v of rule.scan(lines)) {
      violations.push({ rule: rule.name, ...v });
    }
  }
  violations.sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
  return violations;
}

/**
 * What is probably a slip but not a mistake: never blocks a build. One rule, the same as
 * `episode-format lint`'s warning of that name:
 *   whole-line-struck — a tape or narration line struck out whole (`~~> Sam: text~~`,
 *   `~~Narration.~~`, `> Sam: ~~text~~`). The build makes nothing of it, which is right for a
 *   trim, but a line struck whole is almost always one struck while narrating, to track progress.
 *   `studio draft unstrike` takes the marks out. (A struck heading is an error, not this.)
 */
export function draftWarnings(markdown: string): DraftViolation[] {
  const lines = markdown.split("\n");
  return draftModel(markdown)
    .lines.filter((l) => l.struck.length > 0 && l.pieces.length === 0)
    .map((l) => ({ rule: "whole-line-struck", line: l.first, excerpt: excerpt(lines[l.first - 1]), hint: WHOLE_LINE_STRUCK_HINT }));
}

const WHOLE_LINE_STRUCK_HINT =
  "line struck out whole — the build skips it; if it was struck to track narration, `studio draft unstrike <draft>` takes the marks out";

/** The warnings as lines to print before going on (empty string when there are none). */
export function formatDraftWarnings(warnings: DraftViolation[], draftPath: string): string {
  if (warnings.length === 0) return "";
  const out = [`⚠️  ${warnings.length} line(s) in ${draftPath} struck out whole (not built):`];
  for (const w of warnings.slice(0, 10)) out.push(`  line ${w.line}: ${w.excerpt}`);
  if (warnings.length > 10) out.push(`  … and ${warnings.length - 10} more`);
  out.push(`  If they were struck to track narration, \`studio draft unstrike ${draftPath}\` takes the marks out.`);
  return out.join("\n");
}

/**
 * Format violations into a human-readable, multi-line failure summary. The
 * caller prints this and exits non-zero; nothing is written to Descript.
 */
export function formatDraftViolations(violations: DraftViolation[], draftPath: string): string {
  const lines: string[] = [];
  lines.push(`✗ Draft validation failed — ${draftPath}`);
  lines.push("");
  for (const v of violations) {
    lines.push(`  [${v.rule}] line ${v.line}: ${v.excerpt}`);
    lines.push(`      ${v.hint}`);
  }
  lines.push("");
  const n = violations.length;
  lines.push(`${n} problem${n === 1 ? "" : "s"} found. No build performed — resolve the draft first.`);
  return lines.join("\n");
}
