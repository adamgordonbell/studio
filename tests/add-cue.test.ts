import { describe, it, expect } from "vitest";
import { addCues, findToken, parseAddCueArgs, parseTimeArg, scanRows, AddCueError } from "../src/tools/add-cue";
import { parse } from "../src/compiler/parse";
import type { Token } from "../src/types/timeline";

/** Tokens for a script's spoken words, one every 500 ms from `startMs`, like a compiled timeline's. */
function tokensFor(script: string, startMs = 1000, gapMs = 500): Token[] {
  const words = script
    .split("\n")
    .filter((l) => l.trim() && !l.startsWith("VIDEO ") && !l.startsWith(">") && !l.startsWith("//"))
    .join(" ")
    .replace(/\[([^|]*)\|[^\]]*\]/g, "$1")
    .replace(/\*\*|__|`/g, "")
    .replace(/(^|\s)_|_(\s|$|[.,])/g, "$1$2")
    .split(/\s+/)
    .filter((w) => /[a-z0-9]/i.test(w));
  return words.map((text, i) => ({ text, startMs: startMs + i * gapMs, endMs: startMs + i * gapMs + gapMs - 10 }));
}

const HEADER = "VIDEO host.mp4\n\n> theme tiktok\n\n";

describe("add-cue: time and token lookup", () => {
  it("parses seconds, m:ss.s and ms", () => {
    expect(parseTimeArg("492.15")).toBe(492150);
    expect(parseTimeArg("8:12.15")).toBe(492150);
    expect(parseTimeArg("1:02:03")).toBe(3723000);
    expect(parseTimeArg("492150ms")).toBe(492150);
    expect(() => parseTimeArg("4:")).toThrow(AddCueError);
  });

  it("finds the word nearest the time within a second, ignoring case and punctuation", () => {
    const tokens: Token[] = [
      { text: "Hey", startMs: 240, endMs: 640 },
      { text: "Denver,", startMs: 4200, endMs: 4600 },
      { text: "again", startMs: 9000, endMs: 9400 },
      { text: "denver", startMs: 30000, endMs: 30400 },
    ];
    expect(findToken(tokens, 4000, "denver")).toBe(1);
    expect(findToken(tokens, 30500, "Denver")).toBe(3);
    expect(() => findToken(tokens, 15000, "denver")).toThrow(/No 'denver' within 1s of 0:15.00/);
    expect(() => findToken(tokens, 9000, "denver")).toThrow(AddCueError);
  });

  it("refuses when the word is spoken twice about as close to the time", () => {
    const tokens: Token[] = [
      { text: "the", startMs: 1000, endMs: 1100 },
      { text: "the", startMs: 1300, endMs: 1400 },
    ];
    expect(() => findToken(tokens, 1150, "the")).toThrow(/more than once/);
    expect(findToken(tokens, 1020, "the")).toBe(0);
  });
});

describe("add-cue: anchoring words", () => {
  it("bolds a plain word and appends the cue, numbered in text order", () => {
    const script = HEADER + "Hey I'm **Adam** here in Denver today\n> [1]: name-card name=Adam\n";
    const tokens = tokensFor(script);
    const { script: out, placements } = addCues(script, tokens, [
      { timeMs: tokens[5].startMs, word: "Denver", body: "slide 2" },
    ]);
    expect(out).toBe(
      HEADER + "Hey I'm **Adam** here in **Denver** today\n> [1]: name-card name=Adam\n> [2]: slide 2\n",
    );
    expect(placements).toEqual([
      expect.objectContaining({ tokenIdx: 5, anchor: 2, marker: "bold", line: 5, atMs: tokens[5].startMs }),
    ]);
  });

  it("keeps the marker outside trailing punctuation and renumbers cues after the new anchor", () => {
    const script = HEADER + "Hey I'm here in Denver, and **then** it failed\n> [1]: click\n";
    const tokens = tokensFor(script);
    const { script: out } = addCues(script, tokens, [{ timeMs: tokens[4].startMs, word: "denver", body: "slide 3" }]);
    expect(out).toBe(HEADER + "Hey I'm here in **Denver**, and **then** it failed\n> [1]: slide 3\n> [2]: click\n");
  });

  it("reuses an existing anchor on the word, after that anchor's other cues", () => {
    const script = HEADER + "Hey I'm **Adam Gordon Bell** here\n> [1]: name-card name=Adam\n";
    const tokens = tokensFor(script);
    const { script: out, placements } = addCues(script, tokens, [
      { timeMs: tokens[2].startMs, word: "Adam", body: "click" },
    ]);
    expect(out).toBe(HEADER + "Hey I'm **Adam Gordon Bell** here\n> [1]: name-card name=Adam\n> [1]: click\n");
    expect(placements[0].marker).toBe("existing");
  });

  it("uses underline for a word inside a bold range (including its last word), never italic: that would click", () => {
    const script = HEADER + "Hey **I'm Adam Gordon Bell** here in **Denver**\n> [1]: name-card\n> [2]: click\n";
    const tokens = tokensFor(script);
    const { script: out, placements } = addCues(script, tokens, [
      { timeMs: tokens[3].startMs, word: "Gordon", body: "slide 2" },
      { timeMs: tokens[4].startMs, word: "Bell", body: "click" },
    ]);
    expect(out).toBe(
      HEADER +
        "Hey **I'm Adam __Gordon__ __Bell__** here in **Denver**\n" +
        "> [1]: name-card\n> [2]: slide 2\n> [3]: click\n> [4]: click\n",
    );
    expect(placements.map((p) => p.marker)).toEqual(["underline", "underline"]);
    // the result is a script the compiler numbers the same way
    expect(() => parse(out)).not.toThrow();
  });

  it("reuses an italic click phrase on the word (its cue adds to its click)", () => {
    const script = HEADER + "Hey I'm _Adam_ here\n";
    const tokens = tokensFor(script);
    const { script: out, placements } = addCues(script, tokens, [
      { timeMs: tokens[2].startMs, word: "Adam", body: "jump" },
    ]);
    expect(out).toBe(HEADER + "Hey I'm _Adam_ here\n> [1]: jump\n");
    expect(placements[0].marker).toBe("existing");
  });

  it("refuses a word inside both a bold and an underline range", () => {
    const script = HEADER + "Hey **I'm __Adam Gordon__ Bell** here\n> [1]: name-card\n> [2]: img a.png\n";
    const tokens = tokensFor(script);
    expect(() => addCues(script, tokens, [{ timeMs: tokens[3].startMs, word: "Gordon", body: "click" }])).toThrow(
      /inside bold and underline ranges already/,
    );
  });

  it("adds several cues in one call, across paragraphs and on the same word, renumbering each paragraph", () => {
    const script =
      HEADER +
      "**Hey** I'm Adam here in Denver\n> [1]: slide 1\n\n" +
      'The reason was **key conflicts** so I made it **rerunnable**\n> [1]: list "conflicts"\n> [2]: title "Rerunnable"\n';
    const tokens = tokensFor(script);
    const at = (w: string) => tokens[tokens.findIndex((t) => t.text === w)].startMs;
    const { script: out, placements } = addCues(script, tokens, [
      { timeMs: at("rerunnable"), word: "rerunnable", body: "click" },
      { timeMs: at("Denver"), word: "Denver", body: "slide 2" },
      { timeMs: at("reason"), word: "reason", body: "slide 3" },
      { timeMs: at("Denver"), word: "Denver", body: "stack resources/denver/" },
    ]);
    expect(out).toBe(
      HEADER +
        "**Hey** I'm Adam here in **Denver**\n> [1]: slide 1\n> [2]: slide 2\n> [2]: stack resources/denver/\n\n" +
        "The **reason** was **key conflicts** so I made it **rerunnable**\n" +
        '> [1]: slide 3\n> [2]: list "conflicts"\n> [3]: title "Rerunnable"\n> [3]: click\n',
    );
    expect(placements.map((p) => [p.anchor, p.line])).toEqual([
      [2, 5],
      [2, 5],
      [1, 10],
      [3, 10],
    ]);
  });

  it("keeps a paragraph's line breaks and its non-numbered cue lines", () => {
    const script = HEADER + "Hey I'm Adam\nhere in Denver today\n> captions off\n> // a note\n";
    const tokens = tokensFor(script);
    const { script: out } = addCues(script, tokens, [{ timeMs: tokens[5].startMs, word: "Denver", body: "click" }]);
    expect(out).toBe(HEADER + "Hey I'm Adam\nhere in **Denver** today\n> [1]: click\n> captions off\n> // a note\n");
  });

  it("anchors a rewrite's first word by its existing anchor, and refuses a word inside one", () => {
    const script = HEADER + 'The thing is [you know|] I was **convinced**\n> [2]: title "Convinced"\n';
    const tokens = tokensFor(script);
    const { script: out } = addCues(script, tokens, [{ timeMs: tokens[3].startMs, word: "you", body: "click" }]);
    expect(out).toBe(HEADER + 'The thing is [you know|] I was **convinced**\n> [1]: click\n> [2]: title "Convinced"\n');
    expect(() => addCues(script, tokens, [{ timeMs: tokens[4].startMs, word: "know", body: "click" }])).toThrow(
      /inside a \[spoken\|shown\] rewrite/,
    );
  });

  it("refuses when the script no longer matches the timeline", () => {
    const script = HEADER + "Hey I'm Adam here in Denver\n";
    const tokens = tokensFor(HEADER + "Hey I'm Adam here in Boston\n");
    expect(() => addCues(script, tokens, [{ timeMs: tokens[0].startMs, word: "Hey", body: "click" }])).toThrow(
      /script.md and the timeline disagree at line 5/,
    );
  });
});

describe("add-cue: paragraphs and arguments", () => {
  it("scans paragraphs the way the grammar does", () => {
    const lines = [
      "VIDEO a.mp4",
      "",
      "> theme x",
      "",
      "One two",
      "three",
      "> [1]: a",
      "> // c",
      "",
      "// note",
      "Four",
      "",
      "> active main",
      "",
      "Five",
    ];
    expect(scanRows(lines)).toEqual([
      { textStart: 4, textEnd: 5, cueLines: [6, 7] },
      { textStart: 10, textEnd: 10, cueLines: [] },
      { textStart: 14, textEnd: 14, cueLines: [] },
    ]);
  });

  it("skips the whole header, KIT and OUTPUT lines as well as VIDEO", () => {
    const lines = ["VIDEO main a.mp4", "KIT ~/kit", "OUTPUT 4k", "", "One two", "> [1]: x"];
    expect(scanRows(lines)).toEqual([{ textStart: 4, textEnd: 4, cueLines: [5] }]);
  });

  it("takes one cue as positionals, repeated --cue, or --json", () => {
    expect(parseAddCueArgs(["ex", "492.15", "Denver", "slide 2"])).toEqual({
      requests: [{ timeMs: 492150, word: "Denver", body: "slide 2" }],
      positional: ["ex"],
    });
    expect(parseAddCueArgs(["ex", "--cue", "8:12.15", "Denver", "slide 2", "--cue", "500", "then", "click"])).toEqual({
      requests: [
        { timeMs: 492150, word: "Denver", body: "slide 2" },
        { timeMs: 500000, word: "then", body: "click" },
      ],
      positional: ["ex"],
    });
    expect(
      parseAddCueArgs([
        "ex",
        "--json",
        '[[492.15, "Denver", "slide 2"], {"time": "8:20", "word": "then", "body": "click"}]',
      ]),
    ).toEqual({
      requests: [
        { timeMs: 492150, word: "Denver", body: "slide 2" },
        { timeMs: 500000, word: "then", body: "click" },
      ],
      positional: ["ex"],
    });
    expect(() => parseAddCueArgs(["ex", "--cue", "1"])).toThrow(AddCueError);
  });
});
