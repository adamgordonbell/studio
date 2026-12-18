/**
 * The draft parser against the episode-format conformance fixtures.
 *
 * `episode-format/conformance/<name>.md` is a draft; `<name>.json` is what the lark grammar in
 * `episode-format/` reads from it, one entry per paragraph (arc, section, quote or narration,
 * speaker, text, strike state, `{@t}` anchor), and `<name>.pieces.json` what a build matches of
 * each line (`episode_format/pieces.py`: speaker, kept pieces, anchor). The grammar and these
 * fixtures are the format's specification. This file runs what `descript build` reads over the same
 * Markdown and compares: `parseDraft` with the paragraphs; `buildSegments`, the line model
 * (`draftModel`) and `draftLines` (for `pin`/`swap`) with the pieces.
 *
 * The fixtures are the tape format only (drafts and tape transcripts): every `>` line has a
 * speaker label. A `> text` line with no label is a lint error there (`validateDraft`), not a
 * shape the parsers are held to agree on; the published transcript is another format with its
 * own reader.
 *
 * A fixture the two parsers read differently is listed in KNOWN with the reason, and is skipped;
 * `known disagreements still disagree` fails when an entry there has gone stale.
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSegments, parseDraft } from "../lib/build/build-composition";
import { draftLines } from "../lib/build/draft-lines";
import { draftModel } from "../lib/build/draft-model";
import { normalizeWord, splitHyphens } from "../lib/build/match-quote";
import { draftWarnings, validateDraft } from "../lib/build/validate-draft";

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
 * the section. The pieces of a ` ... ` join are one paragraph again.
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
        struck: seg.struck ?? "none",
        anchor: seg.anchor ?? null,
      });
    }
    joined = seg.continuesAsParagraph === true;
  }
  return out;
}

const without = (paragraphs: Paragraph[], fields: Field[]): Partial<Paragraph>[] =>
  paragraphs.map((p) => Object.fromEntries(Object.entries(p).filter(([k]) => !fields.includes(k as Field))));

/**
 * Fixtures the two parsers read differently. With `fields`, only those fields differ and the rest
 * of the fixture is still compared; without, the paragraphs themselves differ (count, type or
 * text) and the whole fixture is skipped.
 */
const KNOWN: Record<string, { fields?: Field[]; reason: string }> = {};

/**
 * What the build matches of one line (`<name>.pieces.json`): the line it starts on, the speaker,
 * the kept pieces in order (struck words cut, a quote's leading `...` off, split at each ` ... `
 * join and each cut; white space collapsed) and the anchor. A line struck out whole has no pieces.
 */
interface PiecesLine {
  line: number;
  speaker: string | null;
  pieces: string[];
  anchor: number | null;
}
type BuiltLine = Omit<PiecesLine, "line">;

/**
 * `buildSegments` regrouped into lines: the pieces of a line are consecutive segments, each but
 * the last `continuesAsParagraph`, the later ones written `... piece`. Headings are left out. A
 * line struck out whole is not built, so it is not here.
 */
function linesFromBuildSegments(markdown: string): BuiltLine[] {
  const out: BuiltLine[] = [];
  let open = false;
  for (const seg of buildSegments(markdown)) {
    if (seg.type === "heading") {
      open = false;
      continue;
    }
    const text = collapse(seg.text);
    if (open) out[out.length - 1].pieces.push(text.replace(LEADING_ELLIPSIS, ""));
    else out.push({ speaker: seg.speaker ?? null, pieces: [text], anchor: seg.anchor ?? null });
    open = seg.continuesAsParagraph === true;
  }
  return out;
}

const names = readdirSync(DIR)
  .filter((f) => f.endsWith(".md") && f !== "README.md")
  .map((f) => f.slice(0, -3))
  .sort();
const markdown = (name: string): string => readFileSync(join(DIR, `${name}.md`), "utf8");
const expected = (name: string): Paragraph[] =>
  (JSON.parse(readFileSync(join(DIR, `${name}.json`), "utf8")) as { paragraphs: Paragraph[] }).paragraphs;
const expectedPieces = (name: string): PiecesLine[] =>
  (JSON.parse(readFileSync(join(DIR, `${name}.pieces.json`), "utf8")) as { lines: PiecesLine[] }).lines;
const built = (lines: PiecesLine[]): BuiltLine[] =>
  lines.filter((l) => l.pieces.length > 0).map(({ speaker, pieces, anchor }) => ({ speaker, pieces, anchor }));

/** Fixtures whose kept pieces the two parsers read differently, with the reason. */
const KNOWN_PIECES: Record<string, string> = {};

describe("episode-format conformance: buildSegments' kept pieces", () => {
  for (const name of names) {
    if (KNOWN_PIECES[name]) {
      it.skip(`${name}: known disagreement: ${KNOWN_PIECES[name]}`, () => {});
      continue;
    }
    it(name, () => expect(linesFromBuildSegments(markdown(name))).toEqual(built(expectedPieces(name))));
  }

  it("known disagreements still disagree", () => {
    for (const name of Object.keys(KNOWN_PIECES)) {
      expect(linesFromBuildSegments(markdown(name)), `${name} now agrees: remove it from KNOWN_PIECES`).not.toEqual(
        built(expectedPieces(name)),
      );
    }
  });
});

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

/** The line model as the fixture has it: every line, a line struck out whole included. */
const linesFromModel = (markdown: string): PiecesLine[] =>
  draftModel(markdown).lines.map((l) => ({
    line: l.first,
    speaker: l.speaker ?? null,
    pieces: l.pieces.map((p) => collapse(p.text)),
    anchor: l.anchor?.seconds ?? null,
  }));

describe("episode-format conformance: the line model", () => {
  for (const name of names) {
    if (KNOWN_PIECES[name]) continue;
    it(`${name}: draftModel`, () => expect(linesFromModel(markdown(name))).toEqual(expectedPieces(name)));
    it(`${name}: draftLines`, () =>
      expect(
        draftLines(markdown(name)).map((l) => ({
          line: l.first,
          speaker: l.speaker ?? null,
          pieces: l.text.split(" ... ").map(collapse),
          anchor: l.anchor ?? null,
        })),
      ).toEqual(expectedPieces(name).filter((l) => l.pieces.length > 0)));
  }
});

/**
 * The model is the build's own reading, not a second parser: on every fixture its speaker, pieces
 * and anchor are `buildSegments`' line for line, each piece is the segment its `seg` names, and a
 * piece's words are the words the exact tier matches of that segment.
 */
describe("the line model is buildSegments' reading", () => {
  const matcherWords = (text: string): string[] =>
    splitHyphens(text.replace(/^\s*(?:\.{3,}|…)\s+/, ""))
      .split(/\s+/)
      .map(normalizeWord)
      .filter(Boolean);

  for (const name of names) {
    it(name, () => {
      const md = markdown(name);
      const { lines, segments } = draftModel(md);
      expect(segments).toEqual(buildSegments(md));
      const fromModel: BuiltLine[] = lines
        .filter((l) => l.pieces.length > 0)
        .map((l) => ({
          speaker: l.speaker ?? null,
          pieces: l.pieces.map((p) => collapse(p.text)),
          anchor: l.anchor?.seconds ?? null,
        }));
      expect(fromModel).toEqual(linesFromBuildSegments(md));
      for (const piece of lines.flatMap((l) => l.pieces)) {
        expect(collapse(segments[piece.seg].text).replace(LEADING_ELLIPSIS, "")).toBe(
          collapse(piece.text).replace(LEADING_ELLIPSIS, ""),
        );
        expect(piece.words.map((w) => w.norm)).toEqual(matcherWords(segments[piece.seg].text));
      }
    });
  }
});

/**
 * The build does not match the draft as written: inside a line, `~~text~~` is a trim, and those
 * words are cut. What is left on each side of a cut is matched on its own, the way the pieces of a
 * ` ... ` join are.
 */
describe("the build's view of struck text", () => {
  const view = (markdown: string) =>
    buildSegments(markdown).map((s) => ({
      ...(s.type === "heading" ? { heading: s.text } : { speaker: s.speaker ?? null, text: s.text }),
      ...(s.continuesAsParagraph ? { joined: true } : {}),
      ...(s.anchor === undefined ? {} : { anchor: s.anchor }),
    }));

  it("cuts the words of a trim and matches each side on its own", () => {
    expect(view(markdown("strike-part"))).toEqual([
      { heading: "Intro" },
      { speaker: null, text: "Have you ever had a computer tell you you're wrong?", joined: true },
      { speaker: null, text: "... Maybe you try to log in, and it says your password's wrong." },
      { speaker: "Guest", text: "Uh, so I had to pay it.", joined: true },
      { speaker: "Guest", text: "... I've just got to pay that. You know?" },
    ]);
  });

  it("a trim at the start or the end of a line leaves one piece", () => {
    expect(view("> Sam: ~~Because~~ you said so. {@12.5}\n\n> Sam: You said so, ~~you know~~.\n\nKept ~~cut~~")).toEqual([
      { speaker: "Sam", text: "you said so.", anchor: 12.5 },
      { speaker: "Sam", text: "You said so," },
      { speaker: null, text: "Kept" },
    ]);
  });

  it("a trim next to a ` ... ` join is one cut, not two", () => {
    expect(view("> Sam: One two three ~~four~~ ... five six seven. ~~eight~~ ~~nine~~ Ten eleven twelve.")).toEqual([
      { speaker: "Sam", text: "One two three", joined: true },
      { speaker: "Sam", text: "... five six seven.", joined: true },
      { speaker: "Sam", text: "... Ten eleven twelve." },
    ]);
  });

  it("a line with nothing left is not built", () => {
    expect(view(markdown("strike-all"))).toEqual([
      { heading: "Intro" },
      { speaker: null, text: "It could be something that he could do for decades." },
    ]);
    expect(view(markdown("strike-whole-line"))).toEqual([
      { heading: "Intro" },
      { speaker: "Guest", text: "I had a discrepancy from the previous owner." },
    ]);
  });

  it("a lone `~~` cuts nothing", () => {
    expect(view("> Sam: Kept ~~ and kept.")).toEqual([{ speaker: "Sam", text: "Kept and kept." }]);
  });

  it("draftLines addresses the same pieces", () => {
    const md = "> Sam: One two three ~~four~~ five six seven.\n\n~~> Sam: Gone.~~\n\n> Lee: Here.";
    const segs = buildSegments(md);
    expect(draftLines(md).map((l) => ({ first: l.first, text: l.text, pieces: l.segIdx.map((i) => segs[i].text) }))).toEqual([
      { first: 1, text: "One two three ... five six seven.", pieces: ["One two three", "... five six seven."] },
      { first: 5, text: "Here.", pieces: ["Here."] },
    ]);
  });
});

/**
 * Mistakes in a draft. `episode-format/conformance/lint/<name>.md` is a draft with some, and
 * `<name>.json` each line and the rule it breaks, as `episode-format lint` reports them; the build's
 * draft check (`validateDraft`) reports the same lines under the same rule names, and its warnings
 * (`draftWarnings`, which never block a build) the same `warnings`. The other
 * fixtures have none.
 */
describe("episode-format conformance: mistakes", () => {
  const LINT_DIR = join(DIR, "lint");
  const lintNames = readdirSync(LINT_DIR)
    .filter((f) => f.endsWith(".md"))
    .map((f) => f.slice(0, -3))
    .sort();
  type Err = { line: number; rule: string };
  const order = (a: Err, b: Err) => a.line - b.line || (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0);

  it("finds the fixtures", () => expect(lintNames.length).toBeGreaterThan(5));

  for (const name of lintNames) {
    it(name, () => {
      const md = readFileSync(join(LINT_DIR, `${name}.md`), "utf8");
      const want = JSON.parse(readFileSync(join(LINT_DIR, `${name}.json`), "utf8")) as { errors: Err[]; warnings: Err[] };
      expect(validateDraft(md).map(({ line, rule }) => ({ line, rule })).sort(order)).toEqual([...want.errors].sort(order));
      expect(draftWarnings(md).map(({ line, rule }) => ({ line, rule })).sort(order)).toEqual([...want.warnings].sort(order));
    });
  }

  for (const name of names) it(`${name} has none`, () => expect(validateDraft(markdown(name))).toEqual([]));
});
