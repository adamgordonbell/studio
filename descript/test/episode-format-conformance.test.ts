/**
 * The draft parser against the episode-format conformance fixtures.
 *
 * `episode-format/conformance/<name>.md` is a draft; `<name>.json` is what the lark grammar in
 * `episode-format/` reads from it, one entry per paragraph (arc, section, quote or narration,
 * speaker, text, strike state, `{@t}` anchor). The grammar and these fixtures are the format's
 * specification. This file runs what `descript build` reads (`parseDraft`, and `draftLines` for
 * `pin`/`swap`) over the same Markdown and compares.
 *
 * A fixture the two parsers read differently is listed in KNOWN with the reason, and is skipped;
 * `known disagreements still disagree` fails when an entry there has gone stale.
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDraft } from "../lib/build/build-composition";
import { draftLines } from "../lib/build/draft-lines";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "../../episode-format/conformance");

interface Paragraph {
  heading: string | null;
  subheading: string | null;
  type: "quote" | "narration" | "list";
  speaker: string | null;
  text: string;
  struck: "none" | "part" | "all";
  anchor: number | null;
}
type Field = keyof Paragraph;

const collapse = (s: string): string => s.replace(/\s+/g, " ").trim();
const LEADING_ELLIPSIS = /^(?:\.{3,}|…)\s+/;

/**
 * `parseDraft`'s segments as conformance paragraphs. A `#` heading is the arc, any deeper heading
 * the section. The pieces of a ` ... ` join are one paragraph again. `parseDraft` removes `~~`
 * and keeps the words, so it has no strike state to report: every paragraph is `none`.
 */
function paragraphsFromParseDraft(markdown: string): Paragraph[] {
  const out: Paragraph[] = [];
  let heading: string | null = null;
  let subheading: string | null = null;
  let joined = false;
  for (const seg of parseDraft(markdown)) {
    if (seg.type === "heading") {
      if (seg.level === 1) {
        heading = seg.text;
        subheading = null;
      } else subheading = seg.text;
      joined = false;
      continue;
    }
    const text = collapse(seg.text);
    if (joined) out[out.length - 1].text += ` ... ${text.replace(LEADING_ELLIPSIS, "")}`;
    else {
      out.push({
        heading,
        subheading,
        type: seg.speaker ? "quote" : "narration",
        speaker: seg.speaker ?? null,
        text,
        struck: "none",
        anchor: seg.anchor ?? null,
      });
    }
    joined = seg.continuesAsParagraph === true;
  }
  return out;
}

/** What `draftLines` knows of a line: speaker, text, anchor. */
type Line = Pick<Paragraph, "speaker" | "text" | "anchor">;
const linesFromDraftLines = (markdown: string): Line[] =>
  draftLines(markdown).map((l) => ({ speaker: l.speaker ?? null, text: collapse(l.text), anchor: l.anchor ?? null }));
const asLines = (paragraphs: Paragraph[]): Line[] =>
  paragraphs.map((p) => ({ speaker: p.speaker, text: p.text, anchor: p.anchor }));

const without = (paragraphs: Paragraph[], fields: Field[]): Partial<Paragraph>[] =>
  paragraphs.map((p) => Object.fromEntries(Object.entries(p).filter(([k]) => !fields.includes(k as Field))));

/**
 * Fixtures the two parsers read differently. With `fields`, only those fields differ and the rest
 * of the fixture is still compared; without, the paragraphs themselves differ (count, type or
 * text) and the whole fixture is skipped. None of these is settled: changing either parser here
 * changes what an existing draft builds or how it is written back.
 */
const KNOWN: Record<string, { fields?: Field[]; reason: string }> = {
  // What `~~` means is open: the grammar records struck text (and a text-to-speech read skips it);
  // the build removes the markers and keeps the words.
  "strike-part": { fields: ["struck"], reason: "the build keeps struck words and has no strike state" },
  "strike-all": { fields: ["struck"], reason: "the build keeps struck words and has no strike state" },
  "strike-whole-line": {
    reason: "a struck `~~> Name: text~~` line is narration to the grammar (it does not start with `>`), a quote to the build",
  },
  // Unlabelled `> text` is open: a speakerless quote of its own, or part of the turn above.
  "quote-unlabelled": { fields: ["type"], reason: "`> text` alone is a speakerless quote to the grammar, narration to the build" },
  "quote-continuation": {
    reason: "`> text` under a labelled line is its own speakerless quote to the grammar, a continuation of that turn to the build",
  },
  // Labels only one side reads.
  "label-two-words": {
    fields: ["speaker", "text"],
    reason: "a name of several words (`> Adam Bell:`, and so `> so he said:`) is a speaker to the build only",
  },
  "label-no-space": { reason: "`>Name: text` and `> Name:text` are labels to the grammar only" },
  // The grammar normalises line endings when it reads (and so when it writes back); the build keeps the text.
  "line-endings": { fields: ["text"], reason: "the grammar ends every line with sentence punctuation: a trailing `...`, `,` or nothing becomes `.`" },
  "ellipsis-leading": { fields: ["text"], reason: "the build drops a leading `...` (a mid-turn start); the grammar keeps it as text" },
  "narration-wrapped": { reason: "the grammar reads one paragraph per line; the build joins consecutive narration lines" },
  "comment-inline": { reason: "the grammar drops only a line that starts with `<!--`; the build removes every comment, inline and multi-line" },
  // Headings.
  "heading-missing": { fields: ["heading"], reason: "the grammar puts text before the first heading under an arc called `Heading`" },
  "heading-trailing-hash": { fields: ["subheading"], reason: "the grammar trims `#` from both ends of a heading, so `C#` loses its `#`" },
};

/** The fields `draftLines` reports. A fixture that differs only elsewhere is compared whole. */
const LINE_FIELDS: Field[] = ["speaker", "text", "anchor"];

const names = readdirSync(DIR)
  .filter((f) => f.endsWith(".md") && f !== "README.md")
  .map((f) => f.slice(0, -3))
  .sort();
const markdown = (name: string): string => readFileSync(join(DIR, `${name}.md`), "utf8");
const expected = (name: string): Paragraph[] =>
  (JSON.parse(readFileSync(join(DIR, `${name}.json`), "utf8")) as { paragraphs: Paragraph[] }).paragraphs;

describe("episode-format conformance: parseDraft", () => {
  it("finds the fixtures", () => {
    expect(names.length).toBeGreaterThan(10);
    for (const name of Object.keys(KNOWN)) expect(names).toContain(name);
  });

  for (const name of names) {
    const known = KNOWN[name];
    if (!known) {
      it(name, () => expect(paragraphsFromParseDraft(markdown(name))).toEqual(expected(name)));
      continue;
    }
    it.skip(`${name}: known disagreement${known.fields ? ` on ${known.fields.join(", ")}` : ""}: ${known.reason}`, () => {});
    if (known.fields) {
      const fields = known.fields;
      it(`${name} (all but ${fields.join(", ")})`, () =>
        expect(without(paragraphsFromParseDraft(markdown(name)), fields)).toEqual(without(expected(name), fields)));
    }
  }

  it("known disagreements still disagree", () => {
    for (const name of Object.keys(KNOWN)) {
      expect(paragraphsFromParseDraft(markdown(name)), `${name} now agrees: remove it from KNOWN`).not.toEqual(expected(name));
    }
  });
});

describe("episode-format conformance: draftLines", () => {
  for (const name of names) {
    const known = KNOWN[name];
    if (known && !(known.fields && known.fields.every((f) => !LINE_FIELDS.includes(f)))) {
      it.skip(`${name}: known disagreement: ${known.reason}`, () => {});
      continue;
    }
    it(name, () => expect(linesFromDraftLines(markdown(name))).toEqual(asLines(expected(name))));
  }
});
