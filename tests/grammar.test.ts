import { describe, it, expect } from "vitest";
// @ts-expect-error — JS module with .d.ts sidecar
import { parse as rawParse } from "../src/compiler/grammar/msm-parser.js";
import { parse as parseWithValidation, ParseError } from "../src/compiler/parse";
import type { ScriptAST, ScriptRow, CueNode, AudioSegment } from "../src/compiler/ast";
import { frameSize } from "../src/pipeline";
import { strayCueText } from "../src/verb-registry";

// Use raw parser for grammar-level tests, parseWithValidation for validation tests
const parse = rawParse;

function rows(ast: ScriptAST): ScriptRow[] {
  return ast.blocks.flatMap((b) => b.items.filter((i): i is ScriptRow => i.type === "row"));
}

function standaloneCues(ast: ScriptAST): CueNode[] {
  return ast.blocks.flatMap((b) => b.items.filter((i): i is CueNode => i.type === "cue"));
}

function segments(ast: ScriptAST, blockIdx = 0, itemIdx = 0): AudioSegment[] {
  const item = ast.blocks[blockIdx].items[itemIdx];
  if (item.type !== "row") throw new Error("expected row");
  return item.segments;
}

// --- Structure tests ---

describe("structure", () => {
  it("FRAME in the header gives the frame's shape", () => {
    expect(parse("VIDEO host.mp4\nFRAME 9:16\n\nHello world\n")).toMatchObject({
      videos: [{ src: "host.mp4" }],
      frame: "9:16",
    });
    expect(frameSize("9:16", 1920)).toEqual({ width: 1080, height: 1920 });
    expect(frameSize("1:1", 1920)).toEqual({ width: 1920, height: 1920 });
    expect(frameSize("16:9", 1280)).toEqual({ width: 1280, height: 720 });
    expect(() => frameSize("0:16", 1920)).toThrow(/FRAME/);
  });

  it("OUTPUT in the header, before or after VIDEO", () => {
    expect(parse("VIDEO host.mp4\nOUTPUT 4k\n\nHello world\n")).toMatchObject({
      videos: [{ name: null, src: "host.mp4" }],
      output: "4k",
    });
    expect(parse("OUTPUT 3840x2160\nVIDEO host.mp4\n\nHello world\n").output).toBe("3840x2160");
    expect(parse("VIDEO host.mp4\n\nHello world\n").output).toBeUndefined();
  });

  it("1. VIDEO + single audio line", () => {
    const ast = parse("VIDEO host.mp4\n\nHello world\n");
    expect(ast.videos).toEqual([{ name: null, src: "host.mp4" }]);
    expect(ast.blocks).toHaveLength(1);
    const r = rows(ast);
    expect(r).toHaveLength(1);
    expect(r[0].segments).toEqual([{ type: "text", value: "Hello world" }]);
  });

  it("2. Panel cue", () => {
    const ast = parse("VIDEO host.mp4\n\n> panel tiktok\n\nHello\n\n> panel clean\n\nWorld\n");
    // Without ModeSwitch, all items end up in a single block
    expect(ast.blocks).toHaveLength(1);
    const cues = standaloneCues(ast);
    expect(cues).toHaveLength(2);
    expect(cues[0].verb).toBe("panel");
    expect(cues[0].rawArgs).toBe("tiktok");
    expect(cues[1].verb).toBe("panel");
    expect(cues[1].rawArgs).toBe("clean");
  });

  it("3. Cues (panel, camera, captions, theme)", () => {
    const ast = parse(
      "VIDEO host.mp4\n\n> panel tiktok\n> camera slowZoom\n> captions off\n> theme corporate\n\nHello\n",
    );
    const block = ast.blocks[0];
    const cues = block.items.filter((i): i is CueNode => i.type === "cue");
    expect(cues).toHaveLength(4);
    expect(cues[0].verb).toBe("panel");
    expect(cues[0].rawArgs).toBe("tiktok");
    expect(cues[1].verb).toBe("camera");
    expect(cues[1].rawArgs).toBe("slowZoom");
    expect(cues[2].verb).toBe("captions");
    expect(cues[2].rawArgs).toBe("off");
    expect(cues[3].verb).toBe("theme");
    expect(cues[3].rawArgs).toBe("corporate");
  });

  it("4. Single visual cue after audio", () => {
    const ast = parse("VIDEO host.mp4\n\nCheck out **Studio** today.\n> [1]: pop Studio\n");
    const r = rows(ast);
    expect(r).toHaveLength(1);
    expect(r[0].cues).toHaveLength(1);
    expect(r[0].cues[0].anchor).toBe(1);
    expect(r[0].cues[0].verb).toBe("pop");
    expect(r[0].cues[0].rawArgs).toBe("Studio");
  });

  it("overlay cue parses verb and rawArgs", () => {
    const ast = parse(
      "VIDEO host.mp4\n\nCheck the **gauge** here.\n> [1]: overlay resources/effects/tachometer.webm pos=center dur=3\n",
    );
    const r = rows(ast);
    expect(r[0].cues).toHaveLength(1);
    expect(r[0].cues[0].anchor).toBe(1);
    expect(r[0].cues[0].verb).toBe("overlay");
    expect(r[0].cues[0].rawArgs).toBe("resources/effects/tachometer.webm pos=center dur=3");
  });

  it("5. Multiple cues on same phrase", () => {
    const ast = parse(
      "VIDEO host.mp4\n\nSee **code** and **here**.\n> [1]: pop code\n> [1]: img screenshot.png dur=2 pos=pip-tl\n> [2]: sfx pop.mp3\n",
    );
    const r = rows(ast);
    expect(r[0].cues).toHaveLength(3);
    expect(r[0].cues[0].verb).toBe("pop");
    expect(r[0].cues[1].verb).toBe("img");
    expect(r[0].cues[1].rawArgs).toBe("screenshot.png dur=2 pos=pip-tl");
    expect(r[0].cues[2].verb).toBe("sfx");
  });

  it("6. Multi-line audio → one phrase", () => {
    const ast = parse("VIDEO host.mp4\n\nThe other day, I was watching\nthis video about happiness.\n");
    const r = rows(ast);
    expect(r).toHaveLength(1);
    // Two text segments (one per line)
    expect(r[0].segments.length).toBeGreaterThanOrEqual(2);
  });

  it("7. Blank line separates phrases", () => {
    const ast = parse("VIDEO host.mp4\n\nFirst phrase.\n\nSecond phrase.\n");
    const r = rows(ast);
    expect(r).toHaveLength(2);
  });

  it("8. Comments (// and > //)", () => {
    const ast = parse("VIDEO host.mp4\n\n// This is a comment\n> // Visual comment\n\nHello\n");
    const r = rows(ast);
    expect(r).toHaveLength(1);
  });

  it("parses [^] phrase-start anchor on a cue", () => {
    const ast = parse("VIDEO host.mp4\n\nHello world.\n> [^]: active main\n");
    const r = rows(ast);
    expect(r).toHaveLength(1);
    expect(r[0].cues).toHaveLength(1);
    expect(r[0].cues[0].anchor).toBe("^");
    expect(r[0].cues[0].verb).toBe("active");
    expect(r[0].cues[0].rawArgs).toBe("main");
  });

  it("[^] cue alongside numbered cues", () => {
    const ast = parse("VIDEO host.mp4\n\nCheck out **Studio** today.\n> [1]: pop Studio\n> [^]: camera static\n");
    const r = rows(ast);
    expect(r[0].cues).toHaveLength(2);
    expect(r[0].cues[0].anchor).toBe(1);
    expect(r[0].cues[1].anchor).toBe("^");
    expect(r[0].cues[1].verb).toBe("camera");
  });

  it("[^] cue on phrase with no bold anchors", () => {
    const ast = parse("VIDEO host.mp4\n\nNo bold words here.\n> [^]: captions off\n");
    const r = rows(ast);
    expect(r[0].cues).toHaveLength(1);
    expect(r[0].cues[0].anchor).toBe("^");
  });

  it("9. Trailing cues after anchored cues", () => {
    const ast = parse("VIDEO host.mp4\n\n**40%** is huge.\n> [1]: pop 40%\n> captions off\n");
    const r = rows(ast);
    expect(r).toHaveLength(1);
    expect(r[0].cues).toHaveLength(2);
    expect(r[0].cues[0].anchor).toBe(1);
    expect(r[0].cues[0].verb).toBe("pop");
    // Trailing directive is now a [^] cue
    expect(r[0].cues[1].anchor).toBe("^");
    expect(r[0].cues[1].verb).toBe("captions");
    expect(r[0].cues[1].rawArgs).toBe("off");
  });

  it("10. Standalone cues between phrases", () => {
    const ast = parse(
      "VIDEO host.mp4\n\n> panel tiktok\n> captions off\n\nFirst phrase.\n\n> captions off\n\nSecond phrase.\n",
    );
    const block = ast.blocks[0];
    // Should have: cue(panel tiktok), cue(captions off), row(First), cue(captions off), row(Second)
    expect(block.items.filter((i) => i.type === "cue")).toHaveLength(3);
    expect(block.items.filter((i) => i.type === "row")).toHaveLength(2);
  });

  it("11. Multi-block real-world excerpt", () => {
    const script = `VIDEO host.mp4

> panel tiktok
> camera slowZoom

"How quickly can we spot a **compliance** problem?"
> [1]: pop compliance
> [1]: jump

> camera static
I asked [Hal|🤖], and it started scanning.

> panel clean

And then we can visualize the changes.

> panel big
> camera static

Check out **Studio** today.
> [1]: pop Studio
`;
    const ast = parse(script);
    // All items in a single block now (no ModeSwitch as block separator)
    expect(ast.blocks).toHaveLength(1);
    const cues = ast.blocks[0].items.filter((i): i is CueNode => i.type === "cue");
    const panels = cues.filter((c) => c.verb === "panel");
    expect(panels).toHaveLength(3);
    expect(panels[0].rawArgs).toBe("tiktok");
    expect(panels[1].rawArgs).toBe("clean");
    expect(panels[2].rawArgs).toBe("big");
  });
});

// --- Inline markup tests ---

describe("inline markup", () => {
  it("12. **single word** bold", () => {
    const ast = parse("VIDEO host.mp4\n\nCheck out **Studio** today.\n");
    const segs = segments(ast);
    expect(segs).toEqual([
      { type: "text", value: "Check out " },
      { type: "bold-marker" },
      { type: "text", value: "Studio" },
      { type: "bold-marker" },
      { type: "text", value: " today." },
    ]);
  });

  it("13. **multi word bold**", () => {
    const ast = parse("VIDEO host.mp4\n\nSay **roll it back** now.\n");
    const segs = segments(ast);
    expect(segs).toEqual([
      { type: "text", value: "Say " },
      { type: "bold-marker" },
      { type: "text", value: "roll it back" },
      { type: "bold-marker" },
      { type: "text", value: " now." },
    ]);
  });

  it("14. [spoken|shown] rewrite", () => {
    const ast = parse("VIDEO host.mp4\n\nI asked [Hal|🤖] a question.\n");
    const segs = segments(ast);
    expect(segs).toContainEqual({ type: "rewrite", spoken: "Hal", shown: "🤖" });
  });

  it("15. [spoken|] empty replacement", () => {
    const ast = parse("VIDEO host.mp4\n\n[Right?|] That is the question.\n");
    const segs = segments(ast);
    expect(segs[0]).toEqual({ type: "rewrite", spoken: "Right?", shown: "" });
  });

  it("16. [multi word spoken|replacement]", () => {
    const ast = parse("VIDEO host.mp4\n\nAnd [it's gonna start|it'll] scanning.\n");
    const segs = segments(ast);
    expect(segs).toContainEqual({ type: "rewrite", spoken: "it's gonna start", shown: "it'll" });
  });

  it("17. Mixed rewrite + text + bold", () => {
    const ast = parse("VIDEO host.mp4\n\nWhat is found, [right,|] is my **bastion** host.\n");
    const segs = segments(ast);
    expect(segs).toEqual([
      { type: "text", value: "What is found, " },
      { type: "rewrite", spoken: "right,", shown: "" },
      { type: "text", value: " is my " },
      { type: "bold-marker" },
      { type: "text", value: "bastion" },
      { type: "bold-marker" },
      { type: "text", value: " host." },
    ]);
  });

  it("18. Multiple rewrites in one line", () => {
    const ast = parse(
      "VIDEO host.mp4\n\nAnd together, they can make your code [safer|Safer Code], they can make your team less [stressed|Less-Stressed Team], they can make you move [faster|Move Faster].\n",
    );
    const segs = segments(ast);
    const rewrites = segs.filter((s) => s.type === "rewrite");
    expect(rewrites).toHaveLength(3);
  });

  it("19. _single word_ italic", () => {
    const ast = parse("VIDEO host.mp4\n\nCheck out _Studio_ today.\n");
    const segs = segments(ast);
    expect(segs).toEqual([
      { type: "text", value: "Check out " },
      { type: "italic-marker" },
      { type: "text", value: "Studio" },
      { type: "italic-marker" },
      { type: "text", value: " today." },
    ]);
  });

  it("20. _multi word italic_", () => {
    const ast = parse("VIDEO host.mp4\n\nSay _roll it back_ now.\n");
    const segs = segments(ast);
    expect(segs).toEqual([
      { type: "text", value: "Say " },
      { type: "italic-marker" },
      { type: "text", value: "roll it back" },
      { type: "italic-marker" },
      { type: "text", value: " now." },
    ]);
  });

  it("21. __single word__ underline", () => {
    const ast = parse("VIDEO host.mp4\n\nCheck out __Studio__ today.\n");
    const segs = segments(ast);
    expect(segs).toEqual([
      { type: "text", value: "Check out " },
      { type: "underline-marker" },
      { type: "text", value: "Studio" },
      { type: "underline-marker" },
      { type: "text", value: " today." },
    ]);
  });

  it("22. __multi word underline__", () => {
    const ast = parse("VIDEO host.mp4\n\nSay __roll it back__ now.\n");
    const segs = segments(ast);
    expect(segs).toEqual([
      { type: "text", value: "Say " },
      { type: "underline-marker" },
      { type: "text", value: "roll it back" },
      { type: "underline-marker" },
      { type: "text", value: " now." },
    ]);
  });

  it("23. Mixed bold + italic + underline", () => {
    const ast = parse("VIDEO host.mp4\n\nUse **bold** and _italic_ and __underline__ here.\n");
    const segs = segments(ast);
    expect(segs).toEqual([
      { type: "text", value: "Use " },
      { type: "bold-marker" },
      { type: "text", value: "bold" },
      { type: "bold-marker" },
      { type: "text", value: " and " },
      { type: "italic-marker" },
      { type: "text", value: "italic" },
      { type: "italic-marker" },
      { type: "text", value: " and " },
      { type: "underline-marker" },
      { type: "text", value: "underline" },
      { type: "underline-marker" },
      { type: "text", value: " here." },
    ]);
  });

  it("24. Mixed italic + rewrite + bold", () => {
    const ast = parse("VIDEO host.mp4\n\nSee _first_ then [spoken|shown] and **last** word.\n");
    const segs = segments(ast);
    expect(segs).toContainEqual({ type: "italic-marker" });
    expect(segs).toContainEqual({ type: "rewrite", spoken: "spoken", shown: "shown" });
    expect(segs).toContainEqual({ type: "bold-marker" });
  });

  it("**word**[N] explicit anchor index", () => {
    const ast = parse("VIDEO host.mp4\n\nI **like**[3] this **very** **much**\n");
    const segs = segments(ast);
    expect(segs).toEqual([
      { type: "text", value: "I " },
      { type: "bold-marker" },
      { type: "text", value: "like" },
      { type: "bold-marker" },
      { type: "explicit-index", index: 3 },
      { type: "text", value: " this " },
      { type: "bold-marker" },
      { type: "text", value: "very" },
      { type: "bold-marker" },
      { type: "text", value: " " },
      { type: "bold-marker" },
      { type: "text", value: "much" },
      { type: "bold-marker" },
    ]);
  });

  it("**word**[N] does not interfere with [spoken|shown] rewrites", () => {
    const ast = parse("VIDEO host.mp4\n\n**like**[2] and [Hal|bot] end\n");
    const segs = segments(ast);
    const explicitIdx = segs.filter((s) => s.type === "explicit-index");
    const rewrites = segs.filter((s) => s.type === "rewrite");
    expect(explicitIdx).toHaveLength(1);
    expect(rewrites).toHaveLength(1);
    expect(rewrites[0]).toEqual({ type: "rewrite", spoken: "Hal", shown: "bot" });
  });

  it("25b. Overlapping ranges: **here _are some** words_", () => {
    const ast = parse("VIDEO host.mp4\n\n**here _are some** words_\n");
    const segs = segments(ast);
    expect(segs).toEqual([
      { type: "bold-marker" },
      { type: "text", value: "here " },
      { type: "italic-marker" },
      { type: "text", value: "are some" },
      { type: "bold-marker" },
      { type: "text", value: " words" },
      { type: "italic-marker" },
    ]);
  });
});

// --- Error tests ---

describe("errors", () => {
  it("25. Anchored cue before audio is valid (becomes pending cue)", () => {
    // Unified grammar: all cues are valid at block level, resolved later
    const ast = parse('VIDEO host.mp4\n\n> [1]: lower-third name="Adam" dur=4.5\n\nHello\n');
    const block = ast.blocks[0];
    const cues = block.items.filter((i): i is CueNode => i.type === "cue");
    expect(cues).toHaveLength(1);
    expect(cues[0].anchor).toBe(1);
    expect(cues[0].verb).toBe("lower-third");
  });

  it("26. Missing VIDEO → parse error", () => {
    expect(() => parse("> panel tiktok\n\nHello\n")).toThrow();
  });

  it("[^] anchor passes validation even without bold words", () => {
    // [^] is always valid — it doesn't reference a numbered anchor
    const ast = parseWithValidation("VIDEO host.mp4\n\nNo bold words.\n> [^]: active main\n");
    const r = ast.blocks[0].items.filter((i): i is ScriptRow => i.type === "row");
    expect(r[0].cues[0].anchor).toBe("^");
  });

  it("27. Unmatched ** → validation error", () => {
    // Raw parser accepts toggle markers, but parseWithValidation catches odd count
    expect(() => parseWithValidation("VIDEO host.mp4\n\nHello **world without closing\n")).toThrow(ParseError);
  });

  it("28. Unmatched [ without |] → parse error", () => {
    expect(() => parse("VIDEO host.mp4\n\nHello [broken text\n")).toThrow();
  });

  it("29. Cue [3] with only 1 anchor → validation error", () => {
    expect(() => parseWithValidation("VIDEO host.mp4\n\nCheck out **Studio** today.\n> [3]: pop Studio\n")).toThrow(
      ParseError,
    );
  });

  it("explicit index allows cue referencing that index even if anchor count is lower", () => {
    // **word**[5] means anchor [5] is valid even though there's only 1 bold word
    const ast = parseWithValidation("VIDEO host.mp4\n\nCheck **Studio**[5] today.\n> [5]: pop Studio\n");
    const r = ast.blocks[0].items.filter((i): i is ScriptRow => i.type === "row");
    expect(r[0].cues[0].anchor).toBe(5);
  });

  it("explicit index beyond anchor count still rejects unrelated cue", () => {
    // **word**[5] makes max valid = 5, but [6] is still invalid
    expect(() => parseWithValidation("VIDEO host.mp4\n\nCheck **Studio**[5] today.\n> [6]: pop Studio\n")).toThrow(
      ParseError,
    );
  });
});

// --- Stray text after a cue's arguments ---

describe("stray text after cue arguments", () => {
  const script = (cue: string) => `VIDEO host.mp4\n\nSo **last year** I built it.\n${cue}\n`;
  const error = (cue: string) => {
    try {
      parseWithValidation(script(cue));
    } catch (e) {
      return e;
    }
    return undefined;
  };

  it.each([
    ['> [1]: type "EVERY SEPTEMBER / I RACE" style=front   silence this block', "type", "silence this block"],
    ["> [1]: sfx whoosh                one-off, builds up", "sfx", "one-off, builds up"],
    ["> camera static zoom=1.2   the strong one", "camera", "the strong one"],
    ["> switch fade 300   every switch after this", "switch", "every switch after this"],
    ["> active main pip=head   this cut only", "active", "this cut only"],
    ["> [1]: jump note", "jump", "note"],
    ["> [1]: card cards/x.png   a note", "card", "a note"],
  ])("refuses %s, naming the cue and the text", (cue, verb, stray) => {
    const e = error(cue);
    expect(e).toBeInstanceOf(ParseError);
    expect((e as ParseError).message).toContain(`${verb}": "${stray}"`);
    expect((e as ParseError).line).toBe(4);
  });

  it.each([
    '> [1]: type "EVERY SEPTEMBER / I RACE" style=front',
    "> switch fade 300 blur=off",
    '> [1]: list "Dig through the logs" reveal',
    "> [1]: focus 30% 60%",
    "> camera slowZoom amount=0.12 period=20",
    "> [1]: click",
    "> // a note on its own line is a comment",
    "> [1]: someverb any words at all",
  ])("accepts %s", (cue) => {
    expect(error(cue)).toBeUndefined();
  });

  it.each([
    ['> [1]: photo-card cards/race.jpg "ADAM / GORDON BELL" big=2   the hero', "photo-card", "the hero"],
    ['> [1]: photo-card @freeze "LAST / YEAR" note', "photo-card", "note"],
    ["> [1]: collage a.jpg b.jpg c.jpg d.jpg e.jpg f.jpg g.jpg h.jpg i.jpg", "collage", "i.jpg"],
    ["> [1]: screenshot shots/pr.png id=pr   the PR", "screenshot", "the PR"],
    ['> [1]: mark circle on=pr text="Merged"   round it', "mark", "round it"],
    ['> [1]: chart bar "A=1 / B=2" highlight=B   the jump', "chart", "the jump"],
    ['> [1]: stat "100%" label="of races"   counts up', "stat", "counts up"],
    ['> [1]: tag "KubeCon / Talk"   two chips', "tag", "two chips"],
    ['> [1]: title "Chapter 1" style=chapter   the opener', "title", "the opener"],
  ])("refuses %s (a verb from the graphics branches)", (cue, verb, stray) => {
    const e = error(cue);
    expect(e).toBeInstanceOf(ParseError);
    expect((e as ParseError).message).toContain(`${verb}": "${stray}"`);
  });

  it.each([
    '> [1]: photo-card cards/race.jpg "ADAM / GORDON BELL" big=2 in=whip out=whip',
    '> [1]: photo-card @freeze "LAST / YEAR" at=0.5',
    '> [1]: collage a.jpg b.jpg c.jpg at="race/trail/beat"',
    "> [1]: screenshot shots/pr.png id=pr crop=0.06,0.12,0.75,0.42",
    '> [1]: mark circle on=pr text="Merged"',
    '> [1]: chart line "Year | A / 2019 | 2:58" time=h:mm',
    '> [1]: stat "100%" label="of races won by Malcolm"',
    '> [1]: tag "KubeCon NA 2026 / Talk: an AI coach"',
    '> [1]: tag name="Adam Gordon Bell" role="Developer Advocate"',
    '> [1]: title "Chapter 1: The Rivalry" style=chapter',
  ])("accepts %s", (cue) => {
    expect(error(cue)).toBeUndefined();
  });

  it.each([
    ["> [1]: title Rolling Back", "title", "Back"],
    ['> [1]: title "Rolling Back"   the second act', "title", "the second act"],
    ['> [1]: lower-third "Adam" a note', "lower-third", "a note"],
    ['> [1]: title-card "Quality Gates" big', "title-card", "big"],
    ['> [1]: sequence "Move Faster" again', "sequence", "again"],
    ["> [1]: shot clips/a.mp4 the PR page", "shot", "the PR page"],
    ["> [1]: overlay layers/a.png faded", "overlay", "faded"],
    ["> [1]: stack shots/ three of them", "stack", "three of them"],
    ['> [1]: info-card stray title="X"', "info-card", "stray"],
    ["> [1]: slide 6 the diagram", "slide", "the diagram"],
    ["> [1]: step approve now", "step", "now"],
    ["> [1]: click              ← next click", "click", "next click"],
    ["> [1]: graphic panel-stages the panel", "graphic", "the panel"],
    ["> [1]: beat end here", "beat", "here"],
    ["> [1]: sync 11.2 the merge", "sync", "the merge"],
    ['> [1]: list-section-intro "Tools" first', "list-section-intro", "first"],
    ['> [1]: definition "Postmortem" blameless', "definition", "blameless"],
    ['> [1]: LIST "Checklist" right', "LIST", "right"],
    ["> [1]: badge img/a.png the logo", "badge", "the logo"],
    ["> captions off for now", "captions", "for now"],
    ["> caption-style clean the quiet one", "caption-style", "the quiet one"],
    ["> theme acme-head dark", "theme", "dark"],
    ["> logo img/a.png corner", "logo", "corner"],
    // the lines go in one quoted argument: unquoted, the words after the image are stray (docs/photo-cards.md)
    ["> [1]: photo-card cards/race.jpg ADAM / GORDON BELL", "photo-card", "/ GORDON BELL"],
  ])("refuses %s (every verb declares its count)", (cue, verb, stray) => {
    const e = error(cue);
    expect(e).toBeInstanceOf(ParseError);
    expect((e as ParseError).message).toContain(`${verb}": "${stray}"`);
  });

  it.each([
    '> [1]: title "Rolling Back" dur=1',
    "> [1]: shot ./resources/click.mp4 pad=-0.2",
    "> [1]: slide 2:1 deck=show",
    "> [1]: click deck=one",
    "> [1]: click 2",
    '> [1]: LIST "Checklist" side=right style=check',
    '> [1]: info-card icon=📬 title="Queues redeliver" pos=left',
    "> captions off",
    "> caption-style clean y=20 font=64",
    "> [1]: photo-card cards/race.jpg ADAM",
  ])("accepts %s", (cue) => {
    expect(error(cue)).toBeUndefined();
  });

  it("counts a quoted argument with spaces as one", () => {
    expect(strayCueText("title", '"A B" c')).toBe("c");
    expect(strayCueText("type", '"A" b')).toBe("b");
    expect(strayCueText("photo-card", 'x.jpg "A / B"')).toBeUndefined();
    expect(strayCueText("photo-card", "x.jpg A / B")).toBe("/ B");
  });
});
