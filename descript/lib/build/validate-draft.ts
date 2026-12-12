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
 * Structured as a small array of named rules so future checks slot in. Each rule
 * scans the raw draft text (line-based) and returns zero or more violations.
 */

import { SPEAKER_LINE_RE } from "../script.js";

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
