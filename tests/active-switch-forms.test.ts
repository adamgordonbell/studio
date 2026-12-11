/**
 * `active` and `switch` each have two written forms: the block directive (`> active main pip=head`) and
 * the anchored cue (`> [2]: active main pip=head`). Both are tokenized by parseCueArgs and built by the
 * verb's one toAction (flatten.ts routes the directive through VERB_REGISTRY), so they produce the same
 * action field for field, and reject the same things.
 */
import { describe, it, expect } from "vitest";
import { VERB_REGISTRY, parseCueArgs, activeFromArgs, switchFromArgs } from "../src/verb-registry";
import { flatten } from "../src/compiler/flatten";
import { resolve } from "../src/compiler/resolve";
import type { TranscriptCaption } from "../src/compiler/resolve";
import type { ScriptAST } from "../src/compiler/ast";
import type { Phrase, FlatAction } from "../src/types/timeline";

/** The directive form, through flatten: the action minus its startMs. */
function fromDirective(verb: "active" | "switch", spec: string): Record<string, unknown> {
  const phrase: Phrase = {
    text: "w",
    tokens: [{ text: "w", startMs: 0, endMs: 900 }],
    anchors: [],
    actions: [],
    directives: { [verb]: spec },
    startMs: 0,
    endMs: 900,
  };
  const action = flatten([phrase], { head: "head.mp4", main: "main.mp4" }, 1000).actions.find((a) => a.verb === verb)!;
  const { startMs: _s, ...fields } = action;
  return fields;
}

/** The cue form, through the registry: the action minus its anchor. */
function fromCue(verb: "active" | "switch", spec: string): Record<string, unknown> {
  const { anchor: _a, ...fields } = VERB_REGISTRY[verb].toAction(3, parseCueArgs(spec)) as unknown as Record<
    string,
    unknown
  >;
  return fields;
}

const ACTIVE_SPECS = [
  "head",
  "main pip=head",
  "main pip=head pos=br",
  "main pip=head pos=bl anim=push-up:500 pip-anim=slide",
  "head anim=fade:800",
  "head anim=cut",
  "main pip=head pip-anim=none",
];

const SWITCH_SPECS = [
  "cut",
  "fade",
  "push 300 dir=vary pip-ms=200",
  "slide 500 pip=fade dir=mirror blur=off pip-ms=150 pip-gap=40",
  "push 400 pip=slide dir=vary blur=off pip-ms=200 pip-gap=80",
  "push blur=on",
  "cut pip=none",
  "push 300 pip-gap=-50",
];

describe("active: directive and cue parse alike", () => {
  for (const spec of ACTIVE_SPECS) {
    it(`"${spec}"`, () => {
      expect(fromDirective("active", spec)).toEqual(fromCue("active", spec));
    });
  }

  it("carries every field", () => {
    expect(fromDirective("active", "main pip=head pos=bl anim=push-up:500 pip-anim=slide")).toEqual({
      verb: "active",
      name: "main",
      pip: "head",
      pipPos: "bl",
      switchAnim: "push-up:500",
      pipAnim: "slide",
    });
  });

  it("rejects an unknown pos, animation or argument in both forms", () => {
    for (const bad of ["main pip=head pos=middle", "main pip-anim=bounce", "head anim=dissolve", "main wobble=3"]) {
      expect(() => fromDirective("active", bad)).toThrow();
      expect(() => fromCue("active", bad)).toThrow();
    }
    expect(() => activeFromArgs({ _target: "main", pos: "middle" })).toThrow(/Unknown pos "middle"/);
    expect(() => activeFromArgs({ _target: "main", wobble: "3" })).toThrow(/Unexpected "wobble=3"/);
  });

  it("leaves the compiler's pad= and dur= alone", () => {
    expect(activeFromArgs({ _target: "main", pad: "-0.2", dur: "1" })).toEqual({ name: "main" });
  });
});

describe("switch: directive and cue parse alike", () => {
  for (const spec of SWITCH_SPECS) {
    it(`"${spec}"`, () => {
      expect(fromDirective("switch", spec)).toEqual(fromCue("switch", spec));
    });
  }

  it("carries dir=, blur=, pip=, pip-ms= and pip-gap=", () => {
    expect(fromDirective("switch", "push 400 pip=slide dir=vary blur=off pip-ms=200 pip-gap=80")).toEqual({
      verb: "switch",
      type: "push",
      durationMs: 400,
      pip: "slide",
      dirs: "vary",
      blur: false,
      pipMs: 200,
      pipGap: 80,
    });
  });

  it("rejects the same things in both forms", () => {
    for (const bad of [
      "wipe",
      "push dir=sideways",
      "fade pip=bounce",
      "push blur=some",
      "fade fast",
      "push wobble=3",
    ]) {
      expect(() => fromDirective("switch", bad)).toThrow();
      expect(() => fromCue("switch", bad)).toThrow();
    }
    expect(() => switchFromArgs({ _target: "push", "pip-ms": "fast" })).toThrow(/pip-ms= needs a number/);
  });
});

// --- End to end: the same script line written both ways, through resolve + flatten, pad= included ---

const LOC = { start: { offset: 0, line: 1, column: 1 }, end: { offset: 0, line: 1, column: 1 } };

function transcript(words: string[]): TranscriptCaption[] {
  return words.map((text, i) => ({
    text,
    startMs: i * 1000,
    endMs: i * 1000 + 900,
    timestampMs: i * 1000,
    confidence: 0.99,
  }));
}

function row(text: string, cues: { anchor: number | "^"; verb: string; rawArgs: string }[]) {
  const segments: { type: string; value?: string }[] = [];
  // "one **two** three" → text, bold-marker, text, bold-marker, text
  const parts = text.split("**");
  parts.forEach((p, i) => {
    if (i > 0) segments.push({ type: "bold-marker" });
    if (p) segments.push({ type: "text", value: p });
  });
  return {
    type: "row" as const,
    segments,
    cues: cues.map((c) => ({ type: "cue" as const, ...c, location: LOC })),
  };
}

function compile(items: unknown[]): FlatAction[] {
  const ast = {
    videos: [
      { name: "head", src: "head.mp4" },
      { name: "main", src: "main.mp4" },
    ],
    blocks: [{ items }],
  } as unknown as ScriptAST;
  const t = resolve(ast, transcript(["one", "two", "three", "four"]));
  return flatten(t.phrases, t.videos, t.durationMs).actions;
}

describe("active/switch as a directive line and as an anchored cue, compiled", () => {
  it("produce the same action, pad= included", () => {
    const asDirective = compile([
      { type: "cue", anchor: "^", verb: "switch", rawArgs: "push 300 dir=vary pip-ms=200 pad=-0.1", location: LOC },
      { type: "cue", anchor: "^", verb: "active", rawArgs: "main pip=head pos=br anim=slide pad=0.25", location: LOC },
      row("one two three four", []),
    ]);
    const asCue = compile([
      row("**one** two three four", [
        { anchor: 1, verb: "switch", rawArgs: "push 300 dir=vary pip-ms=200 pad=-0.1" },
        { anchor: 1, verb: "active", rawArgs: "main pip=head pos=br anim=slide pad=0.25" },
      ]),
    ]);
    // endMs and padEnd are the compiler's anchor timing (a range anchor's end; parsePad stamps padEnd
    // even on a start-only verb: timing is applied in one place, after the verb) — not what the verb parsed.
    const pick = (actions: FlatAction[], verb: string) => {
      const { endMs: _e, padEnd: _p, ...rest } = actions.find((a) => a.verb === verb)!;
      return rest;
    };
    expect(pick(asDirective, "switch")).toEqual({
      verb: "switch",
      startMs: 0,
      type: "push",
      durationMs: 300,
      dirs: "vary",
      pipMs: 200,
      padStart: -100,
    });
    expect(pick(asDirective, "active")).toEqual({
      verb: "active",
      startMs: 0,
      name: "main",
      pip: "head",
      pipPos: "br",
      switchAnim: "slide",
      padStart: 250,
    });
    expect(pick(asCue, "switch")).toEqual(pick(asDirective, "switch"));
    expect(pick(asCue, "active")).toEqual(pick(asDirective, "active"));
  });
});
