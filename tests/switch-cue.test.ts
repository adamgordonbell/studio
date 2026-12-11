/**
 * `> [n]: switch …` as an anchored cue carries every argument the block directive `> switch …`
 * takes (dir=, blur=, pip=, pip-ms=, pip-gap=), and both forms produce the same action.
 */
import { describe, it, expect } from "vitest";
import { VERB_REGISTRY, parseSwitchSpec, switchSpecFromArgs } from "../src/verb-registry";
import { flatten } from "../src/compiler/flatten";
import type { Phrase } from "../src/types/timeline";

const anchor = { phraseIdx: 0, wordIdx: 0 };

describe("anchored switch cue", () => {
  it("rebuilds the `> switch` spec from the cue's args (numbers included), leaving out the compiler's timing keys", () => {
    expect(
      switchSpecFromArgs({
        _target: "push 400",
        pip: "slide",
        dir: "vary",
        blur: "off",
        "pip-ms": "200",
        "pip-gap": "80",
        pad: "-0.1",
      }),
    ).toBe("push 400 pip=slide dir=vary blur=off pip-ms=200 pip-gap=80");
    expect(switchSpecFromArgs({ _target: "cut" })).toBe("cut");
  });

  it("keeps dir=, blur=, pip-ms= and pip-gap=, not just pip=", () => {
    const action = VERB_REGISTRY.switch.toAction(anchor, {
      _target: "push 400",
      pip: "slide",
      dir: "vary",
      blur: "off",
      "pip-ms": "200",
      "pip-gap": "80",
    });
    expect(action).toEqual({
      anchor,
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

  it("matches the block directive's action field for field", () => {
    const spec = "slide 500 pip=fade dir=mirror blur=off pip-ms=150 pip-gap=40";
    const cue = VERB_REGISTRY.switch.toAction(anchor, {
      _target: "slide 500",
      pip: "fade",
      dir: "mirror",
      blur: "off",
      "pip-ms": "150",
      "pip-gap": "40",
    });
    const phrase: Phrase = {
      text: "w",
      tokens: [{ text: "w", startMs: 0, endMs: 900 }],
      anchors: [],
      actions: [],
      directives: { switch: spec },
      startMs: 0,
      endMs: 900,
    };
    const block = flatten([phrase], { head: "head.mp4" }, 1000).actions.find((a) => a.verb === "switch")!;
    const { anchor: _a, ...cueFields } = cue as unknown as Record<string, unknown>;
    const { startMs: _s, ...blockFields } = block;
    expect(cueFields).toEqual(blockFields);
    expect(cueFields).toEqual({ verb: "switch", ...parseSwitchSpec(spec) });
  });

  it("a pad= on the cue is not mistaken for a switch argument", () => {
    expect(() => VERB_REGISTRY.switch.toAction(anchor, { _target: "fade", pad: "-0.2", dur: "1" })).not.toThrow();
  });

  it("still rejects what the block directive rejects", () => {
    expect(() => VERB_REGISTRY.switch.toAction(anchor, { _target: "push", dir: "sideways" })).toThrow(/Unknown dir/);
    expect(() => VERB_REGISTRY.switch.toAction(anchor, { _target: "push", wobble: "3" })).toThrow(
      /Unexpected "wobble=3"/,
    );
  });
});
