import { describe, it, expect } from "vitest";
import { resolve, parsePad, parseCueArgs } from "../src/compiler/resolve";
import type { ScriptAST } from "../src/compiler/ast";
import type { TranscriptCaption } from "../src/compiler/resolve";

function makeTranscript(words: string[], startMs = 0, gapMs = 200): TranscriptCaption[] {
  return words.map((text, i) => ({
    text,
    startMs: startMs + i * gapMs,
    endMs: startMs + i * gapMs + gapMs - 10,
    timestampMs: startMs + i * gapMs,
    confidence: 0.99,
  }));
}

const LOC = { start: { offset: 0, line: 1, column: 1 }, end: { offset: 0, line: 1, column: 1 } };

describe("resolve", () => {
  it("resolves a simple phrase with one bold anchor", () => {
    const ast: ScriptAST = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            {
              type: "row",
              segments: [
                { type: "text", value: "Check out " },
                { type: "bold-marker" },
                { type: "text", value: "Studio" },
                { type: "bold-marker" },
                { type: "text", value: " today." },
              ],
              cues: [
                {
                  type: "cue",
                  anchor: 1,
                  verb: "pop",
                  rawArgs: "Studio",
                  location: LOC,
                },
              ],
            },
          ],
        },
      ],
    };

    const transcript = makeTranscript(["Check", "out", "Studio", "today."]);
    const timeline = resolve(ast, transcript);

    expect(timeline.videos).toEqual({ default: "host.mp4" });
    expect(timeline.phrases).toHaveLength(1);

    const phrase = timeline.phrases[0];
    expect(phrase.tokens).toHaveLength(4);
    expect(phrase.anchors).toHaveLength(1);
    expect(phrase.anchors[0].word).toBe("Studio");
    expect(phrase.anchors[0].index).toBe(1);
    expect(phrase.actions).toHaveLength(0); // pop verb is dropped
  });

  it("resolves inline rewrites with displayText", () => {
    const ast: ScriptAST = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            {
              type: "row",
              segments: [
                { type: "text", value: "I asked " },
                { type: "rewrite", spoken: "Hal", shown: "🤖" },
                { type: "text", value: " a question." },
              ],
              cues: [],
            },
          ],
        },
      ],
    };

    const transcript = makeTranscript(["I", "asked", "Hal,", "a", "question."]);
    const timeline = resolve(ast, transcript);

    const phrase = timeline.phrases[0];
    expect(phrase.tokens).toHaveLength(5);
    const halToken = phrase.tokens.find((t) => t.text === "Hal,");
    expect(halToken?.displayText).toBe("🤖");
    expect(phrase.anchors).toHaveLength(1);
    expect(phrase.anchors[0].word).toBe("Hal");
  });

  it("accumulates directives across items", () => {
    const ast: ScriptAST = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            {
              type: "cue",
              anchor: "^",
              verb: "camera",
              rawArgs: "slowZoom",
              location: LOC,
            },
            {
              type: "row",
              segments: [{ type: "text", value: "Hello world" }],
              cues: [],
            },
          ],
        },
      ],
    };

    const transcript = makeTranscript(["Hello", "world"]);
    const timeline = resolve(ast, transcript);

    expect(timeline.phrases[0].directives.camera).toEqual({ preset: "slowZoom" });
  });

  it("parses slowZoom breathe= and period= on the block directive", () => {
    const ast: ScriptAST = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            {
              type: "cue",
              anchor: "^",
              verb: "camera",
              rawArgs: "slowZoom amount=0.15 breathe=off period=20",
              location: LOC,
            },
            { type: "row", segments: [{ type: "text", value: "Hello world" }], cues: [] },
          ],
        },
      ],
    };
    const timeline = resolve(ast, makeTranscript(["Hello", "world"]));
    expect(timeline.phrases[0].directives.camera).toEqual({
      preset: "slowZoom",
      amount: 0.15,
      breathe: false,
      period: 20,
    });
  });

  it("handles trailing persistent cues on a row", () => {
    const ast: ScriptAST = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            {
              type: "row",
              segments: [
                { type: "bold-marker" },
                { type: "text", value: "40%" },
                { type: "bold-marker" },
                { type: "text", value: " is huge." },
              ],
              cues: [
                {
                  type: "cue",
                  anchor: "^",
                  verb: "captions",
                  rawArgs: "off",
                  location: LOC,
                },
              ],
            },
          ],
        },
      ],
    };

    const transcript = makeTranscript(["40%", "is", "huge."]);
    const timeline = resolve(ast, transcript);

    expect(timeline.phrases[0].directives.captions).toBe("off");
  });

  it("definition verb creates action with heading and source", () => {
    const ast: ScriptAST = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            {
              type: "row",
              segments: [
                { type: "text", value: "You've heard of " },
                { type: "bold-marker" },
                { type: "text", value: "blameless" },
                { type: "bold-marker" },
                { type: "text", value: " postmortems." },
              ],
              cues: [
                {
                  type: "cue",
                  anchor: 1,
                  verb: "definition",
                  rawArgs: '"Blameless Postmortem" source="Google SRE"',
                  location: LOC,
                },
              ],
            },
          ],
        },
      ],
    };

    const transcript = makeTranscript(["You've", "heard", "of", "blameless", "postmortems."]);
    const timeline = resolve(ast, transcript);

    expect(timeline.phrases).toHaveLength(1);
    expect(timeline.phrases[0].actions).toHaveLength(1);
    expect(timeline.phrases[0].actions[0]).toMatchObject({
      verb: "definition",
      heading: "Blameless Postmortem",
      source: "Google SRE",
      anchor: 1,
    });
    // impliedDirectives no longer stamped on phrase — they become action-scoped overrides in planner
    expect(timeline.phrases[0].directives.captions).toBeUndefined();
  });

  it("gauge verb creates action without directive side effects", () => {
    const ast: ScriptAST = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            {
              type: "row",
              segments: [
                { type: "text", value: "Aiming for " },
                { type: "bold-marker" },
                { type: "text", value: "high" },
                { type: "bold-marker" },
                { type: "text", value: " status." },
              ],
              cues: [
                {
                  type: "cue",
                  anchor: 1,
                  verb: "gauge",
                  rawArgs: "",
                  location: LOC,
                },
              ],
            },
          ],
        },
      ],
    };

    const transcript = makeTranscript(["Aiming", "for", "high", "status."]);
    const timeline = resolve(ast, transcript);

    expect(timeline.phrases).toHaveLength(1);
    expect(timeline.phrases[0].actions).toHaveLength(1);
    expect(timeline.phrases[0].actions[0]).toMatchObject({
      verb: "gauge",
      anchor: 1,
    });
  });

  it("errors on removed panel directive", () => {
    const ast: ScriptAST = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            {
              type: "cue",
              anchor: "^",
              verb: "panel",
              rawArgs: "definition",
              location: LOC,
            },
          ],
        },
      ],
    };

    expect(() => resolve(ast, [])).toThrow(/removed/);
  });

  it("expands fullscreen verb to img with pos=full and injects directives", () => {
    const ast: ScriptAST = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            {
              type: "row",
              segments: [
                { type: "text", value: "Check out this " },
                { type: "bold-marker" },
                { type: "text", value: "screenshot" },
                { type: "bold-marker" },
                { type: "text", value: " here." },
              ],
              cues: [
                {
                  type: "cue",
                  anchor: 1,
                  verb: "fullscreen",
                  rawArgs: "bg.jpg dur=4",
                  location: LOC,
                },
              ],
            },
            {
              type: "row",
              segments: [{ type: "text", value: "Back to normal" }],
              cues: [],
            },
          ],
        },
      ],
    };

    const transcript = makeTranscript(["Check", "out", "this", "screenshot", "here.", "Back", "to", "normal"]);
    const timeline = resolve(ast, transcript);

    expect(timeline.phrases).toHaveLength(2);

    // fullscreen phrase: img action with pos=full, plus injected directives
    const fsPhrase = timeline.phrases[0];
    expect(fsPhrase.actions).toHaveLength(1);
    expect(fsPhrase.actions[0]).toEqual({
      anchor: 1,
      verb: "img",
      src: "bg.jpg",
      pos: "full",
      dur: 4000,
      anim: undefined,
      zoom: undefined,
      startMs: 600,
    });
    expect(fsPhrase.directives.captions).toBe("off");

    // next phrase: directives should NOT persist from fullscreen
    const nextPhrase = timeline.phrases[1];
    expect(nextPhrase.directives.captions).toBeUndefined();
  });

  it("fullscreen respects explicit pos override", () => {
    const ast: ScriptAST = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            {
              type: "row",
              segments: [
                { type: "bold-marker" },
                { type: "text", value: "Look" },
                { type: "bold-marker" },
                { type: "text", value: " at this." },
              ],
              cues: [
                {
                  type: "cue",
                  anchor: 1,
                  verb: "fullscreen",
                  rawArgs: "bg.jpg dur=6 pos=center",
                  location: LOC,
                },
              ],
            },
          ],
        },
      ],
    };

    const transcript = makeTranscript(["Look", "at", "this."]);
    const timeline = resolve(ast, transcript);

    // explicit pos=center should be preserved, not overridden to full
    expect(timeline.phrases[0].actions[0]).toMatchObject({ verb: "img", pos: "center" });
  });

  it("fullscreen with .mp4 source emits shot action", () => {
    const ast: ScriptAST = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            {
              type: "row",
              segments: [
                { type: "bold-marker" },
                { type: "text", value: "Watch" },
                { type: "bold-marker" },
                { type: "text", value: " this clip." },
              ],
              cues: [
                {
                  type: "cue",
                  anchor: 1,
                  verb: "fullscreen",
                  rawArgs: "resources/demo.mp4 dur=5",
                  location: LOC,
                },
              ],
            },
          ],
        },
      ],
    };

    const transcript = makeTranscript(["Watch", "this", "clip."]);
    const timeline = resolve(ast, transcript);

    expect(timeline.phrases[0].actions[0]).toMatchObject({ verb: "shot", src: "resources/demo.mp4", pos: "full" });
    expect(timeline.phrases[0].directives.captions).toBe("off");
  });

  it("card verb produces img with pos=center and anim=slide-down", () => {
    const ast: ScriptAST = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            {
              type: "row",
              segments: [
                { type: "bold-marker" },
                { type: "text", value: "Here" },
                { type: "bold-marker" },
                { type: "text", value: " is a card." },
              ],
              cues: [
                {
                  type: "cue",
                  anchor: 1,
                  verb: "card",
                  rawArgs: "resources/img/card.png dur=3",
                  location: LOC,
                },
              ],
            },
          ],
        },
      ],
    };

    const transcript = makeTranscript(["Here", "is", "a", "card."]);
    const timeline = resolve(ast, transcript);

    const action = timeline.phrases[0].actions[0];
    expect(action).toMatchObject({ verb: "img", src: "resources/img/card.png", pos: "center", anim: "slide-down" });
    expect(timeline.phrases[0].directives.captions).toBeUndefined();
  });

  it("card respects explicit pos and anim overrides", () => {
    const ast: ScriptAST = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            {
              type: "row",
              segments: [
                { type: "bold-marker" },
                { type: "text", value: "Look" },
                { type: "bold-marker" },
                { type: "text", value: " here." },
              ],
              cues: [
                {
                  type: "cue",
                  anchor: 1,
                  verb: "card",
                  rawArgs: "card.png pos=right anim=fade",
                  location: LOC,
                },
              ],
            },
          ],
        },
      ],
    };

    const transcript = makeTranscript(["Look", "here."]);
    const timeline = resolve(ast, transcript);

    expect(timeline.phrases[0].actions[0]).toMatchObject({ verb: "img", pos: "right", anim: "fade" });
  });

  it("title-card verb creates action without directive side effects", () => {
    const ast: ScriptAST = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            {
              type: "row",
              segments: [{ type: "bold-marker" }, { type: "text", value: "Section title" }, { type: "bold-marker" }],
              cues: [
                {
                  type: "cue",
                  anchor: 1,
                  verb: "title-card",
                  rawArgs: '"My Title Card"',
                  location: LOC,
                },
              ],
            },
          ],
        },
      ],
    };

    const transcript = makeTranscript(["Section", "title"]);
    const timeline = resolve(ast, transcript);

    // impliedDirectives no longer stamped on phrase — they become action-scoped overrides in planner
    expect(timeline.phrases[0].directives.captions).toBeUndefined();
    expect(timeline.phrases[0].actions).toHaveLength(1);
    expect(timeline.phrases[0].actions[0]).toMatchObject({
      verb: "title-card",
      text: "My Title Card",
      anchor: 1,
    });
  });

  it("overlay action resolves with src, pos, dur, pad", () => {
    const ast: ScriptAST = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            {
              type: "row",
              segments: [
                { type: "text", value: "Check the " },
                { type: "bold-marker" },
                { type: "text", value: "gauge" },
                { type: "bold-marker" },
                { type: "text", value: " here." },
              ],
              cues: [
                {
                  type: "cue",
                  anchor: 1,
                  verb: "overlay",
                  rawArgs: "resources/effects/tachometer.webm pos=center dur=3 pad=-0.2",
                  location: LOC,
                },
              ],
            },
          ],
        },
      ],
    };

    const transcript = makeTranscript(["Check", "the", "gauge", "here."]);
    const timeline = resolve(ast, transcript);

    expect(timeline.phrases[0].actions).toHaveLength(1);
    expect(timeline.phrases[0].actions[0]).toEqual({
      anchor: 1,
      verb: "overlay",
      src: "resources/effects/tachometer.webm",
      pos: "center",
      dur: 3000,
      padStart: -200,
      padEnd: -200,
      startMs: 400,
    });
  });

  it("sequence verb creates action without directive side effects", () => {
    const ast: ScriptAST = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            {
              type: "row",
              segments: [
                { type: "text", value: "Make your code " },
                { type: "bold-marker" },
                { type: "text", value: "safer" },
                { type: "bold-marker" },
              ],
              cues: [
                {
                  type: "cue",
                  anchor: 1,
                  verb: "sequence",
                  rawArgs: '"Safer Code"',
                  location: LOC,
                },
              ],
            },
          ],
        },
      ],
    };

    const transcript = makeTranscript(["Make", "your", "code", "safer"]);
    const timeline = resolve(ast, transcript);

    expect(timeline.phrases[0].actions).toHaveLength(1);
    expect(timeline.phrases[0].actions[0]).toMatchObject({
      verb: "sequence",
      text: "Safer Code",
      anchor: 1,
    });
    // impliedDirectives no longer stamped on phrase — they become action-scoped overrides in planner
    expect(timeline.phrases[0].directives.captions).toBeUndefined();
  });

  it("compare verb creates action without directive side effects", () => {
    const ast: ScriptAST = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            {
              type: "row",
              segments: [
                { type: "bold-marker" },
                { type: "text", value: "You want it to run in minutes" },
                { type: "bold-marker" },
              ],
              cues: [
                {
                  type: "cue",
                  anchor: 1,
                  verb: "compare",
                  rawArgs: 'left="Minutes ✅" right="Hours ❌"',
                  location: LOC,
                },
              ],
            },
          ],
        },
      ],
    };

    const transcript = makeTranscript(["You", "want", "it", "to", "run", "in", "minutes"]);
    const timeline = resolve(ast, transcript);

    expect(timeline.phrases[0].actions).toHaveLength(1);
    expect(timeline.phrases[0].actions[0]).toMatchObject({
      verb: "compare",
      left: "Minutes ✅",
      right: "Hours ❌",
      anchor: 1,
    });
    // impliedDirectives no longer stamped on phrase — they become action-scoped overrides in planner
    expect(timeline.phrases[0].directives.captions).toBeUndefined();
  });

  it("multi-word bold creates anchor with endMs", () => {
    const ast: ScriptAST = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            {
              type: "row",
              segments: [
                { type: "text", value: "We need to " },
                { type: "bold-marker" },
                { type: "text", value: "roll it back" },
                { type: "bold-marker" },
                { type: "text", value: " now." },
              ],
              cues: [],
            },
          ],
        },
      ],
    };

    const transcript = makeTranscript(["We", "need", "to", "roll", "it", "back", "now."]);
    const timeline = resolve(ast, transcript);

    const anchor = timeline.phrases[0].anchors[0];
    expect(anchor.word).toBe("roll it back");
    expect(anchor.startMs).toBe(600); // "roll" is word index 3 → 3*200=600
    expect(anchor.endMs).toBe(1190); // "back" is word index 5 → endMs = 5*200+190=1190
  });

  it("italic anchor creates anchor like bold", () => {
    const ast: ScriptAST = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            {
              type: "row",
              segments: [
                { type: "text", value: "Check out " },
                { type: "italic-marker" },
                { type: "text", value: "Studio" },
                { type: "italic-marker" },
                { type: "text", value: " today." },
              ],
              cues: [],
            },
          ],
        },
      ],
    };

    const transcript = makeTranscript(["Check", "out", "Studio", "today."]);
    const timeline = resolve(ast, transcript);

    expect(timeline.phrases[0].anchors).toHaveLength(1);
    expect(timeline.phrases[0].anchors[0].word).toBe("Studio");
    expect(timeline.phrases[0].anchors[0].index).toBe(1);
  });

  it("underline anchor creates anchor like bold", () => {
    const ast: ScriptAST = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            {
              type: "row",
              segments: [
                { type: "text", value: "Check out " },
                { type: "underline-marker" },
                { type: "text", value: "Studio" },
                { type: "underline-marker" },
                { type: "text", value: " today." },
              ],
              cues: [],
            },
          ],
        },
      ],
    };

    const transcript = makeTranscript(["Check", "out", "Studio", "today."]);
    const timeline = resolve(ast, transcript);

    expect(timeline.phrases[0].anchors).toHaveLength(1);
    expect(timeline.phrases[0].anchors[0].word).toBe("Studio");
    expect(timeline.phrases[0].anchors[0].index).toBe(1);
  });

  it("multi-word italic creates anchor with endMs", () => {
    const ast: ScriptAST = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            {
              type: "row",
              segments: [
                { type: "text", value: "We need to " },
                { type: "italic-marker" },
                { type: "text", value: "roll it back" },
                { type: "italic-marker" },
                { type: "text", value: " now." },
              ],
              cues: [],
            },
          ],
        },
      ],
    };

    const transcript = makeTranscript(["We", "need", "to", "roll", "it", "back", "now."]);
    const timeline = resolve(ast, transcript);

    const anchor = timeline.phrases[0].anchors[0];
    expect(anchor.word).toBe("roll it back");
    expect(anchor.startMs).toBe(600);
    expect(anchor.endMs).toBe(1190);
  });

  it("mixed bold + italic + underline numbering is first-come-first-serve", () => {
    const ast: ScriptAST = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            {
              type: "row",
              segments: [
                { type: "italic-marker" },
                { type: "text", value: "first" },
                { type: "italic-marker" },
                { type: "text", value: " then " },
                { type: "bold-marker" },
                { type: "text", value: "second" },
                { type: "bold-marker" },
                { type: "text", value: " and " },
                { type: "underline-marker" },
                { type: "text", value: "third" },
                { type: "underline-marker" },
              ],
              cues: [],
            },
          ],
        },
      ],
    };

    const transcript = makeTranscript(["first", "then", "second", "and", "third"]);
    const timeline = resolve(ast, transcript);

    expect(timeline.phrases[0].anchors).toHaveLength(3);
    expect(timeline.phrases[0].anchors[0]).toMatchObject({ index: 1, word: "first" });
    expect(timeline.phrases[0].anchors[1]).toMatchObject({ index: 2, word: "second" });
    expect(timeline.phrases[0].anchors[2]).toMatchObject({ index: 3, word: "third" });
  });

  it("overlapping bold + italic creates independent anchors", () => {
    // **here _are some** words_ → bold range "here are some", italic range "are some words"
    const ast: ScriptAST = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            {
              type: "row",
              segments: [
                { type: "bold-marker" },
                { type: "text", value: "here " },
                { type: "italic-marker" },
                { type: "text", value: "are some" },
                { type: "bold-marker" },
                { type: "text", value: " words" },
                { type: "italic-marker" },
              ],
              cues: [],
            },
          ],
        },
      ],
    };

    const transcript = makeTranscript(["here", "are", "some", "words"]);
    const timeline = resolve(ast, transcript);

    expect(timeline.phrases[0].anchors).toHaveLength(2);
    // Bold anchor: first word "here", range covers "here are some"
    expect(timeline.phrases[0].anchors[0]).toMatchObject({
      index: 1,
      word: "here are some",
      startMs: 0,
    });
    expect(timeline.phrases[0].anchors[0].endMs).toBe(590); // "some" endMs
    // Italic anchor: first word "are", range covers "are some words"
    expect(timeline.phrases[0].anchors[1]).toMatchObject({
      index: 2,
      word: "are some words",
      startMs: 200,
    });
    expect(timeline.phrases[0].anchors[1].endMs).toBe(790); // "words" endMs
  });

  it("same word can be first word of multiple overlapping ranges", () => {
    // **_word_** → bold and italic both open on "word"
    const ast: ScriptAST = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            {
              type: "row",
              segments: [
                { type: "text", value: "say " },
                { type: "bold-marker" },
                { type: "italic-marker" },
                { type: "text", value: "word" },
                { type: "italic-marker" },
                { type: "bold-marker" },
                { type: "text", value: " end" },
              ],
              cues: [],
            },
          ],
        },
      ],
    };

    const transcript = makeTranscript(["say", "word", "end"]);
    const timeline = resolve(ast, transcript);

    // "word" is the anchor for both bold and italic — two anchors on the same word
    expect(timeline.phrases[0].anchors).toHaveLength(2);
    expect(timeline.phrases[0].anchors[0]).toMatchObject({ index: 1, word: "word" });
    expect(timeline.phrases[0].anchors[1]).toMatchObject({ index: 2, word: "word" });
  });

  it("[^] phrase-start anchor resolves to first token startMs", () => {
    const ast: ScriptAST = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            {
              type: "row",
              segments: [{ type: "text", value: "Hello world today" }],
              cues: [
                {
                  type: "cue",
                  anchor: "^" as const,
                  verb: "img",
                  rawArgs: "slide.png dur=2",
                  location: LOC,
                },
              ],
            },
          ],
        },
      ],
    };

    const transcript = makeTranscript(["Hello", "world", "today"], 500);
    const timeline = resolve(ast, transcript);

    expect(timeline.phrases).toHaveLength(1);
    expect(timeline.phrases[0].actions).toHaveLength(1);
    const action = timeline.phrases[0].actions[0];
    expect(action.anchor).toBe("^");
    expect(action.verb).toBe("img");
    // startMs should be the first token's startMs (500), not an anchor word
    expect((action as unknown as Record<string, unknown>).startMs).toBe(500);
  });

  it("[^] works alongside numbered anchors", () => {
    const ast: ScriptAST = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            {
              type: "row",
              segments: [
                { type: "text", value: "Check out " },
                { type: "bold-marker" },
                { type: "text", value: "Studio" },
                { type: "bold-marker" },
                { type: "text", value: " today." },
              ],
              cues: [
                {
                  type: "cue",
                  anchor: 1,
                  verb: "img",
                  rawArgs: "slide.png dur=2",
                  location: LOC,
                },
                {
                  type: "cue",
                  anchor: "^" as const,
                  verb: "sfx",
                  rawArgs: "whoosh.mp3",
                  location: LOC,
                },
              ],
            },
          ],
        },
      ],
    };

    const transcript = makeTranscript(["Check", "out", "Studio", "today."]);
    const timeline = resolve(ast, transcript);

    const actions = timeline.phrases[0].actions;
    expect(actions).toHaveLength(2);
    // [1] anchored to "Studio" at 400ms
    expect((actions[0] as unknown as Record<string, unknown>).startMs).toBe(400);
    // [^] anchored to phrase start at 0ms
    expect((actions[1] as unknown as Record<string, unknown>).startMs).toBe(0);
  });

  it("standalone cue with pad= sets directivePads on next phrase", () => {
    const ast: ScriptAST = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            { type: "cue", anchor: "^", verb: "camera", rawArgs: "static pad=0.5", location: LOC },
            { type: "cue", anchor: "^", verb: "active", rawArgs: "main pad=0.3", location: LOC },
            {
              type: "row",
              segments: [{ type: "text", value: "Hello world" }],
              cues: [],
            },
          ],
        },
      ],
    };

    const transcript = makeTranscript(["Hello", "world"]);
    const timeline = resolve(ast, transcript);

    expect(timeline.phrases[0].directivePads).toEqual({ camera: 500, active: 300 });
    // Directive values should be clean (pad stripped)
    expect(timeline.phrases[0].directives.camera).toEqual({ preset: "static" });
    expect(timeline.phrases[0].directives.active).toBe("main");
  });

  it("cue without pad= has no directivePads", () => {
    const ast: ScriptAST = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            { type: "cue", anchor: "^", verb: "camera", rawArgs: "static", location: LOC },
            {
              type: "row",
              segments: [{ type: "text", value: "Hello world" }],
              cues: [],
            },
          ],
        },
      ],
    };

    const transcript = makeTranscript(["Hello", "world"]);
    const timeline = resolve(ast, transcript);

    expect(timeline.phrases[0].directivePads).toBeUndefined();
  });

  it("cue pad does not persist when overwritten without pad", () => {
    const ast: ScriptAST = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            { type: "cue", anchor: "^", verb: "camera", rawArgs: "static pad=0.5", location: LOC },
            {
              type: "row",
              segments: [{ type: "text", value: "Hello world" }],
              cues: [],
            },
            { type: "cue", anchor: "^", verb: "camera", rawArgs: "slowZoom", location: LOC },
            {
              type: "row",
              segments: [{ type: "text", value: "Goodbye world" }],
              cues: [],
            },
          ],
        },
      ],
    };

    const transcript = makeTranscript(["Hello", "world", "Goodbye", "world"]);
    const timeline = resolve(ast, transcript);

    expect(timeline.phrases[0].directivePads).toEqual({ camera: 500 });
    expect(timeline.phrases[1].directivePads).toBeUndefined();
  });

  it("trailing row cue with pad= sets directivePads on that phrase", () => {
    const ast: ScriptAST = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            {
              type: "row",
              segments: [{ type: "text", value: "Hello world" }],
              cues: [{ type: "cue", anchor: "^", verb: "camera", rawArgs: "static pad=0.5", location: LOC }],
            },
          ],
        },
      ],
    };

    const transcript = makeTranscript(["Hello", "world"]);
    const timeline = resolve(ast, transcript);

    expect(timeline.phrases[0].directivePads).toEqual({ camera: 500 });
    expect(timeline.phrases[0].directives.camera).toEqual({ preset: "static" });
  });

  it("explicit anchor index assigns specified index to bold word", () => {
    // **like**[3] **very** **much** → "like" is [3], "very" is [1], "much" is [2]
    const ast: ScriptAST = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            {
              type: "row",
              segments: [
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
              ],
              cues: [],
            },
          ],
        },
      ],
    };

    const transcript = makeTranscript(["I", "like", "this", "very", "much"]);
    const timeline = resolve(ast, transcript);

    const anchors = timeline.phrases[0].anchors;
    expect(anchors).toHaveLength(3);
    // "like" gets explicit index 3
    expect(anchors.find((a) => a.word === "like")).toMatchObject({ index: 3 });
    // "very" auto-numbers to 1 (skipping 3)
    expect(anchors.find((a) => a.word === "very")).toMatchObject({ index: 1 });
    // "much" auto-numbers to 2 (skipping 3)
    expect(anchors.find((a) => a.word === "much")).toMatchObject({ index: 2 });
  });

  it("explicit anchor index works with cue references", () => {
    const ast: ScriptAST = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            {
              type: "row",
              segments: [
                { type: "bold-marker" },
                { type: "text", value: "first" },
                { type: "bold-marker" },
                { type: "text", value: " then " },
                { type: "bold-marker" },
                { type: "text", value: "second" },
                { type: "bold-marker" },
                { type: "explicit-index", index: 5 },
              ],
              cues: [
                {
                  type: "cue",
                  anchor: 5,
                  verb: "img",
                  rawArgs: "slide.png dur=2",
                  location: LOC,
                },
              ],
            },
          ],
        },
      ],
    };

    const transcript = makeTranscript(["first", "then", "second"]);
    const timeline = resolve(ast, transcript);

    const anchors = timeline.phrases[0].anchors;
    expect(anchors.find((a) => a.word === "first")).toMatchObject({ index: 1 });
    expect(anchors.find((a) => a.word === "second")).toMatchObject({ index: 5 });

    // The action on anchor [5] should resolve to "second"'s startMs
    const action = timeline.phrases[0].actions[0];
    expect(action.anchor).toBe(5);
    expect((action as unknown as Record<string, unknown>).startMs).toBe(400); // "second" is word index 2 → 2*200=400
  });

  it("auto-numbering skips all explicitly claimed indices", () => {
    // Two explicit: [2] and [4], one auto-numbered → should get [1]
    const ast: ScriptAST = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            {
              type: "row",
              segments: [
                { type: "bold-marker" },
                { type: "text", value: "alpha" },
                { type: "bold-marker" },
                { type: "explicit-index", index: 2 },
                { type: "text", value: " " },
                { type: "bold-marker" },
                { type: "text", value: "beta" },
                { type: "bold-marker" },
                { type: "explicit-index", index: 4 },
                { type: "text", value: " " },
                { type: "bold-marker" },
                { type: "text", value: "gamma" },
                { type: "bold-marker" },
              ],
              cues: [],
            },
          ],
        },
      ],
    };

    const transcript = makeTranscript(["alpha", "beta", "gamma"]);
    const timeline = resolve(ast, transcript);

    const anchors = timeline.phrases[0].anchors;
    expect(anchors).toHaveLength(3);
    expect(anchors.find((a) => a.word === "alpha")).toMatchObject({ index: 2 });
    expect(anchors.find((a) => a.word === "beta")).toMatchObject({ index: 4 });
    expect(anchors.find((a) => a.word === "gamma")).toMatchObject({ index: 1 });
  });

  it("single-word bold creates anchor without endMs", () => {
    const ast: ScriptAST = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            {
              type: "row",
              segments: [
                { type: "text", value: "Check out " },
                { type: "bold-marker" },
                { type: "text", value: "Studio" },
                { type: "bold-marker" },
                { type: "text", value: " today." },
              ],
              cues: [],
            },
          ],
        },
      ],
    };

    const transcript = makeTranscript(["Check", "out", "Studio", "today."]);
    const timeline = resolve(ast, transcript);

    const anchor = timeline.phrases[0].anchors[0];
    expect(anchor.word).toBe("Studio");
    expect(anchor.endMs).toBeUndefined();
  });
});

describe("parsePad", () => {
  it("parses single value as both padStart and padEnd (converted to ms)", () => {
    expect(parsePad("0.5")).toEqual({ padStart: 500, padEnd: 500 });
  });

  it("parses negative single value", () => {
    expect(parsePad("-0.2")).toEqual({ padStart: -200, padEnd: -200 });
  });

  it("parses comma-separated start,end values", () => {
    expect(parsePad("-0.2,0.3")).toEqual({ padStart: -200, padEnd: 300 });
  });

  it("returns empty for undefined input", () => {
    expect(parsePad(undefined)).toEqual({});
  });

  it("handles numeric input", () => {
    expect(parsePad(1.5)).toEqual({ padStart: 1500, padEnd: 1500 });
  });
});

describe("parseCueArgs", () => {
  it("returns every value as the string written; the verb coerces its own numbers", () => {
    expect(parseCueArgs("pic.png zoom=1.5 pos=full")).toEqual({ _target: "pic.png", zoom: "1.5", pos: "full" });
    // no guessing before the verb is known: these used to become 1.5 and NaN
    expect(parseCueArgs("pic.png zoom=1.5x")).toEqual({ _target: "pic.png", zoom: "1.5x" });
    expect(parseCueArgs("value=50%")).toEqual({ value: "50%" });
    expect(parseCueArgs("static pad=-0.2,0.3")).toEqual({ _target: "static", pad: "-0.2,0.3" });
  });

  it("strips quotes and keeps spaces inside them", () => {
    expect(parseCueArgs('"Two words" origin="59% 53%"')).toEqual({ _target: "Two words", origin: "59% 53%" });
    expect(parseCueArgs('name="Adam Gordon Bell" title="Studio"')).toEqual({
      name: "Adam Gordon Bell",
      title: "Studio",
    });
  });

  it("joins unquoted positional parts and drops a leading ./ on asset paths", () => {
    expect(parseCueArgs("./resources/a.png")).toEqual({ _target: "resources/a.png" });
    expect(parseCueArgs("First item reveal")).toEqual({ _target: "First item reveal" });
    expect(parseCueArgs("")).toEqual({});
  });
});
