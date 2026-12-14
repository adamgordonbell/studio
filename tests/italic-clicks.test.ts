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
  it("warns on a bold phrase no cue uses, with its time; not on a cued bold or an italic", () => {
    const script = `VIDEO host.mp4\n\nso **Alice** is on the _site_ and **she clicks** buy\n> [1]: jump\n`;
    const ast = parse(script);
    const tokens = resolve(ast, words(SAY)).phrases.flatMap((p) => p.tokens);
    const w = unusedBoldAnchors(ast, tokens);
    expect(w.map((x) => [x.rule, x.startMs])).toEqual([["unused-anchor", 3500]]);
    expect(w[0].message).toContain("**she clicks** at 0:03.5 has no cue");
  });

  it("without tokens that line up, it still warns, without a time", () => {
    const w = unusedBoldAnchors(parse(`VIDEO host.mp4\n\nso **Alice** is on the site\n`));
    expect(w.map((x) => x.message.split(" has")[0])).toEqual(["**Alice**"]);
  });
});

describe("normalize", () => {
  it("strips a bold phrase no cue uses, keeps an italic one (it is a click), and renumbers the cues", () => {
    const script = `VIDEO host.mp4\n\nso **Alice** is on the _site_ and she **clicks** buy\n> [3]: jump\n`;
    const out = normalizeScript(script, words(SAY)).script;
    expect(out).toContain("so Alice is on the _site_ and she **clicks** buy\n> [2]: jump");
  });
});
