/**
 * draftModel: where each part of a line is in the file. The conformance test holds its speakers,
 * pieces and anchors to the fixtures and to buildSegments; this one holds its ranges.
 */
import { describe, it, expect } from "vitest";
import { draftModel, type Range } from "../lib/build/draft-model";
import { buildSegments } from "../lib/build/build-composition";

const at = (md: string, r: Range | undefined): string | undefined => r && md.slice(r.start, r.end);

describe("draftModel ranges", () => {
  it("a quote line: label, body, leading ..., trims, comment, anchor, pieces", () => {
    const md = "# Intro\n\n> Sam: ... I went ~~to the store~~ home <!-- note --> today. {@1:02.5}\n";
    const [line] = draftModel(md).lines;
    expect(line.first).toBe(3);
    expect(line.last).toBe(3);
    expect(line.kind).toBe("quote");
    expect(line.speaker).toBe("Sam");
    expect(line.label?.text).toBe("> Sam:");
    expect(at(md, line.label?.range)).toBe("> Sam:");
    expect(at(md, line.body)).toBe("... I went ~~to the store~~ home <!-- note --> today.");
    expect(at(md, line.leadingEllipsis)).toBe("...");
    expect(at(md, line.anchor?.range)).toBe("{@1:02.5}");
    expect(line.anchor?.seconds).toBe(62.5);
    expect(line.struck.map((r) => at(md, r))).toEqual(["~~to the store~~"]);
    expect(line.comments.map((r) => at(md, r))).toEqual(["<!-- note -->"]);
    expect(line.indented).toBe(false);
    expect(line.pieces.map((p) => p.text)).toEqual(["I went", "home  today."]);
    expect(line.pieces.map((p) => at(md, p.range))).toEqual(["I went", "home <!-- note --> today."]);
    expect(line.pieces[1].words.map((w) => [w.norm, at(md, w.range)])).toEqual([
      ["home", "home"],
      ["today", "today."],
    ]);
  });

  it("pieces index buildSegments", () => {
    const md = "## A\n\n> Sam: One two ... three four.\n\nNarration ~~gone~~ stays.";
    const { lines, segments } = draftModel(md);
    expect(segments).toEqual(buildSegments(md));
    expect(lines.flatMap((l) => l.pieces.map((p) => p.seg))).toEqual([1, 2, 3, 4]);
    expect(lines[1]).toMatchObject({ kind: "narration", first: 5, last: 5 });
    expect(lines[1].speaker).toBeUndefined();
  });

  it("a line struck out whole has no pieces and one trim from before its label", () => {
    const md = "~~> Adam: So, tell me.~~\n\n> Guest: Kept.";
    const { lines } = draftModel(md);
    expect(lines[0].pieces).toEqual([]);
    expect(lines[0].struck.map((r) => at(md, r))).toEqual(["~~> Adam: So, tell me.~~"]);
    expect(at(md, lines[0].body)).toBe("So, tell me.~~");
    expect(lines[1].pieces[0].seg).toBe(0);
  });

  it("a tape line inside a comment is not a line; the comment belongs to no line", () => {
    const md = "> Sam: Kept.\n<!--\n> Sam: Hidden.\n-->\n> Lee: Also kept.";
    const { lines } = draftModel(md);
    expect(lines.map((l) => [l.first, l.speaker])).toEqual([
      [1, "Sam"],
      [5, "Lee"],
    ]);
    expect(lines.flatMap((l) => l.comments)).toEqual([]);
  });

  it("a comment opening at the end of a line is that line's", () => {
    const md = "> Sam: Kept words <!-- the rest\n> Sam: hidden.\n-->";
    const [line] = draftModel(md).lines;
    expect(line.comments.map((r) => at(md, r))).toEqual(["<!-- the rest\n> Sam: hidden.\n-->"]);
    expect(line.pieces.map((p) => p.text)).toEqual(["Kept words"]);
  });

  it("wrapped narration is one line over its file lines; continuation and bold labels", () => {
    const md = "First line\nsecond line.\n\n> **Mary Jo:** Hello\n> there.\n\n  > Sam: Indented.";
    const { lines } = draftModel(md);
    expect(lines.map((l) => [l.first, l.last])).toEqual([
      [1, 2],
      [4, 5],
      [7, 7],
    ]);
    expect(lines[1].label?.text).toBe("> **Mary Jo:**");
    expect(lines[1].speaker).toBe("Mary Jo");
    expect(lines[2].indented).toBe(true);
  });

  it("words: hyphens break, keyed by the one comparison rule", () => {
    const md = "> Sam: A well-known $1,500 didn’t 'Cause.";
    const words = draftModel(md).lines[0].pieces[0].words;
    expect(words.map((w) => [w.text, w.norm, at(md, w.range)])).toEqual([
      ["A", "a", "A"],
      ["well", "well", "well"],
      ["known", "known", "known"],
      ["$1,500", "1500", "$1,500"],
      ["didn’t", "didn't", "didn’t"],
      ["'Cause.", "cause", "'Cause."],
    ]);
  });
});
