// `**bold**` only marks a time; `_italic_` is the deck click (src/deck/scene-defaults.ts). These are the other
// places that difference shows: caption emphasis, the unused-anchor check, and normalize.
import { describe, expect, it } from "vitest";
import { parse } from "../src/compiler/parse";
import { resolve, type TranscriptCaption } from "../src/compiler/resolve";
import { unusedBoldAnchors } from "../src/compiler/unused-anchors";
import { normalizeScript } from "../src/normalize";

const words = (text: string): TranscriptCaption[] =>
  text
    .split(" ")
    .map((t, i) => ({ text: t, startMs: i * 500, endMs: i * 500 + 400, timestampMs: i * 500, confidence: 1 }));

const SAY = "so Alice is on the site and she clicks buy";

describe("italic and bold anchors", () => {
  it("both are numbered anchors, in order, and each says which it is", () => {
    const t = resolve(parse(`VIDEO host.mp4\n\nso **Alice** is on the _site_ and she clicks __buy__\n`), words(SAY));
    expect(t.phrases[0].anchors.map((a) => [a.index, a.word, a.marker])).toEqual([
      [1, "Alice", "bold"],
      [2, "site", "italic"],
      [3, "buy", "underline"],
    ]);
  });

  it("caption emphasis stays on bold: an italic click word is not underlined or scaled", () => {
    const t = resolve(parse(`VIDEO host.mp4\n\nso **Alice** is on the _site_ and she clicks buy\n`), words(SAY));
    const emphasis = t.phrases[0].tokens.filter((k) => k.emphasis).map((k) => k.text);
    expect(emphasis).toEqual(["Alice"]);
  });
});

describe("the unused-anchor check", () => {
  const OFF = "VIDEO host.mp4\n\n> captions off\n\n";

  it("warns on a bold phrase no cue uses where captions are off, with its time; not on a cued bold or an italic", () => {
    const script = `${OFF}so **Alice** is on the _site_ and **she clicks** buy\n> [1]: jump\n`;
    const ast = parse(script);
    const tokens = resolve(ast, words(SAY)).phrases.flatMap((p) => p.tokens);
    const w = unusedBoldAnchors(ast, tokens);
    expect(w.map((x) => [x.rule, x.startMs])).toEqual([["unused-anchor", 3500]]);
    expect(w[0].message).toContain("**she clicks** at 0:03.5 has no cue and captions are off there");
  });

  it("leaves bold alone where captions are on: it underlines the word, a visible effect", () => {
    const on = parse(`VIDEO host.mp4\n\nso **Alice** is on the site\n`);
    expect(unusedBoldAnchors(on)).toEqual([]);
    // captions turned off, then on again under a paragraph: only the bold said while they are off counts
    const mixed = parse(`${OFF}so **Alice** is on the site\n\nand **she** clicks buy\n> captions on\n`);
    expect(unusedBoldAnchors(mixed).map((x) => x.message.split(" has")[0])).toEqual(["**Alice**"]);
  });

  it("many in one script are one summary line", () => {
    const line = (w: string) => `say **${w}** now\n\n`;
    const w = unusedBoldAnchors(parse(OFF + ["a1", "b2", "c3", "d4", "e5", "f6"].map(line).join("")));
    expect(w).toHaveLength(1);
    expect(w[0].message).toMatch(
      /^6 bold phrases have no cue and are said with captions off.*first: \*\*a1\*\*, \*\*b2\*\*, \*\*c3\*\*/,
    );
  });
});

describe("normalize", () => {
  it("strips a bold phrase no cue uses, keeps an italic one (it is a click), and renumbers the cues", () => {
    const script = `VIDEO host.mp4\n\nso **Alice** is on the _site_ and she **clicks** buy\n> [3]: jump\n`;
    const out = normalizeScript(script, words(SAY)).script;
    expect(out).toContain("so Alice is on the _site_ and she **clicks** buy\n> [2]: jump");
  });
});
