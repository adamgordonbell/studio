// Timing lands in one place: resolve.ts stamps pad=/dur= per VerbDef.timing after the verb's toAction.
// Registry-wide: every verb is driven through resolve() as an anchored cue with pad= and dur=.
import { describe, it, expect, vi, afterEach } from "vitest";
import { resolve } from "../src/compiler/resolve";
import { flatten } from "../src/compiler/flatten";
import type { ScriptAST } from "../src/compiler/ast";
import type { TranscriptCaption } from "../src/compiler/resolve";
import { DECK_PAD_MS, VERB_REGISTRY } from "../src/verb-registry";

const LOC = { start: { offset: 0, line: 1, column: 1 }, end: { offset: 0, line: 1, column: 1 } };

/** A positional argument each verb accepts. */
const TARGETS: Record<string, string> = {
  slide: "7",
  click: "1",
  graphic: "panel-stages",
  beat: "smoke",
  sync: "1.5",
  focus: "50% 50%",
  switch: "fade",
  camera: "static",
  active: "main",
  captions: "off",
  captionStyle: "clean",
  "info-card": 'title="x"', // keyed fields only: no positional
  theme: "corporate",
  logo: "logo.png",
  gauge: "",
  chart: 'bar "A=1 / B=2"',
  screenshot: "x.png",
  mark: "box rect=0,0,1,1",
  stat: '"3.2x"',
  "title-style": '"x" style=chapter',
  "photo-card": 'p.jpg "A / B"',
};

/** "Hello **world** again" with one anchored cue on [1]; words 200 ms apart, so [1] is at 200 ms. */
function compile(verb: string, rawArgs: string) {
  const ast: ScriptAST = {
    videos: [{ name: null, src: "host.mp4" }],
    blocks: [
      {
        items: [
          {
            type: "row",
            segments: [
              { type: "text", value: "Hello " },
              { type: "bold-marker" },
              { type: "text", value: "world" },
              { type: "bold-marker" },
              { type: "text", value: " again" },
            ],
            cues: [{ type: "cue", anchor: 1, verb, rawArgs, location: LOC }],
          },
        ],
      },
    ],
  };
  const transcript: TranscriptCaption[] = ["Hello", "world", "again"].map((text, i) => ({
    text,
    startMs: i * 200,
    endMs: i * 200 + 190,
    timestampMs: i * 200,
    confidence: 1,
  }));
  const compiled = resolve(ast, transcript);
  const action = compiled.phrases[0].actions.find((a) => a.verb === verb) as unknown as
    | Record<string, unknown>
    | undefined;
  return { compiled, action };
}

const cue = (verb: string, extra: string) => `${TARGETS[verb] ?? "x"} ${extra}`.trim();

const verbs = Object.entries(VERB_REGISTRY);
const padVerbs = verbs.filter(([, d]) => d.timing !== "none");
const durVerbs = verbs.filter(([, d]) => d.timing === "pad+dur");
const noPadVerbs = verbs.filter(([, d]) => d.timing === "none");
const noDurVerbs = verbs.filter(([, d]) => d.timing !== "pad+dur");

afterEach(() => {
  vi.restoreAllMocks();
});

describe("timing is stamped per VerbDef.timing", () => {
  it("covers the registry: badge is the only verb that takes no timing", () => {
    expect(noPadVerbs.map(([v]) => v)).toEqual(["badge"]);
    expect(padVerbs.length + noPadVerbs.length).toBe(verbs.length);
  });

  it("every verb declaring pad gets padStart/padEnd from pad=", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    for (const [verb] of padVerbs) {
      const { action } = compile(verb, cue(verb, "pad=-0.2"));
      expect(action, verb).toBeDefined();
      expect(action!.padStart, verb).toBe(-200);
      expect(action!.padEnd, verb).toBe(-200);
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it("every verb declaring none warns on pad= and stamps nothing", () => {
    for (const [verb] of noPadVerbs) {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const { compiled } = compile(verb, cue(verb, "pad=-0.2"));
      expect(warn, verb).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`${verb} takes no pad=`)));
      // badge is folded onto its token; whatever survives carries no timing
      for (const a of compiled.phrases[0].actions) {
        expect((a as unknown as Record<string, unknown>).padStart, verb).toBeUndefined();
      }
      warn.mockRestore();
    }
  });

  it("every verb declaring pad+dur gets dur= in ms", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    for (const [verb] of durVerbs) {
      const { action } = compile(verb, cue(verb, "dur=2.5"));
      expect(action!.dur, verb).toBe(2500);
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it("every other verb warns on dur= and stamps nothing", () => {
    for (const [verb] of noDurVerbs) {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const { compiled } = compile(verb, cue(verb, "dur=2.5"));
      expect(warn, verb).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`${verb} takes no dur=`)));
      for (const a of compiled.phrases[0].actions) {
        expect((a as unknown as Record<string, unknown>).dur, verb).toBeUndefined();
      }
      warn.mockRestore();
    }
  });

  it("pad=start,end sets the two independently", () => {
    const { action } = compile("title", 'T pad="-0.2,0.3"');
    expect(action).toMatchObject({ padStart: -200, padEnd: 300 });
  });

  it("a pad= or dur= that isn't a number is a compile error", () => {
    expect(() => compile("title", "T pad=soon")).toThrow(/title pad= needs seconds/);
    expect(() => compile("title", "T dur=long")).toThrow(/title dur= needs seconds/);
  });

  it("verbs with no explicit pad carry no pad fields, except the deck verbs' early default", () => {
    for (const [verb, def] of padVerbs) {
      const { action } = compile(verb, cue(verb, ""));
      if (def.defaultPadMs !== undefined) {
        expect(action!.padStart, verb).toBe(def.defaultPadMs);
        expect(action!.padEnd, verb).toBeUndefined();
      } else {
        expect(action!.padStart, verb).toBeUndefined();
        expect(action!.padEnd, verb).toBeUndefined();
      }
    }
    expect(compile("slide", "7").action!.padStart).toBe(DECK_PAD_MS);
    expect(compile("slide", "7 pad=1.0").action!.padStart).toBe(1000);
  });
});

describe("anchored persistent cues take pad= like the block directive", () => {
  it("[1]: active main pad=-0.2 shifts the cut in the flat timeline", () => {
    const { compiled, action } = compile("active", "main pip=head pos=br pad=-0.2");
    expect(action).toMatchObject({ verb: "active", name: "main", pip: "head", pipPos: "br", padStart: -200 });
    // the directive state the next phrase inherits is the clean value (pad stripped)
    const flat = flatten(compiled.phrases, compiled.videos, compiled.durationMs);
    const active = flat.actions.find((a) => a.verb === "active")!;
    expect(active).toMatchObject({ startMs: 200, padStart: -200, name: "main" });
  });

  it("[1]: switch fade pad=-0.1 keeps the switch spec and the pad", () => {
    const { action } = compile("switch", "fade 400 pad=-0.1");
    expect(action).toMatchObject({ verb: "switch", type: "fade", durationMs: 400, padStart: -100 });
  });

  it("[1]: camera static zoom=1.25 pad=0.1 (the punch-in case) still works", () => {
    const { action } = compile("camera", 'static zoom=1.25 origin="52% 50%" pad=0.1');
    expect(action).toEqual({
      anchor: 1,
      verb: "camera",
      preset: "static",
      zoom: 1.25,
      origin: "52% 50%",
      padStart: 100,
      padEnd: 100,
      startMs: 200,
    });
  });
});

describe("jump", () => {
  it("takes pad= (moves the pop) but not dur= (the pop's length is the planner's)", () => {
    expect(VERB_REGISTRY.jump.timing).toBe("pad");
    const { action } = compile("jump", "amount=0.25 pad=-0.1");
    expect(action).toMatchObject({ verb: "jump", amount: 0.25, padStart: -100 });
    expect(action!.dur).toBeUndefined();
  });
});

describe("script-facing verb names", () => {
  afterEach(() => vi.restoreAllMocks());

  it("an anchored caption-style resolves to captionStyle, not an unknown verb", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { compiled } = compile("caption-style", "clean pad=0.3");
    const action = compiled.phrases[0].actions.find((a) => a.verb === "captionStyle") as unknown as
      | Record<string, unknown>
      | undefined;
    expect(action).toBeDefined();
    expect(action!.padStart).toBe(300);
    expect(warn.mock.calls.flat().join(" ")).not.toMatch(/unknown verb/);
  });
  it("caption-style takes pos=region:<id> and refuses any other pos", () => {
    const { compiled } = compile("caption-style", "clean pos=region:captions");
    const action = compiled.phrases[0].actions.find((a) => a.verb === "captionStyle") as unknown as Record<
      string,
      unknown
    >;
    expect(action.pos).toBe("region:captions");
    expect(() => compile("caption-style", "clean pos=br")).toThrow(/region:<id>/);
  });
});
