import { describe, it, expect } from "vitest";
import { flatten } from "../src/compiler/flatten";
import { parse } from "../src/compiler/parse";
import { resolve } from "../src/compiler/resolve";
import type { Phrase, Directives, FlatAction } from "../src/types/timeline";

/** Compile a script against a transcript of its own words, 500 ms apart. */
function compileWords(script: string, words: string): FlatAction[] {
  const tr = words.split(" ").map((text, i) => ({
    text,
    startMs: i * 500,
    endMs: i * 500 + 400,
    timestampMs: i * 500,
    confidence: 1,
  }));
  const ct = resolve(parse(script), tr);
  return flatten(ct.phrases, ct.videos, ct.durationMs).actions;
}

/** The value a key holds at `ms`: the last action at or before it, by when it fires (start + pad), ties in order. */
function stateAt(actions: FlatAction[], verb: string, ms: number): FlatAction | undefined {
  const at = (a: FlatAction) => a.startMs + (typeof a.padStart === "number" ? a.padStart : 0);
  return actions
    .map((a, i) => ({ a, i }))
    .filter(({ a }) => a.verb === verb && at(a) <= ms)
    .sort((x, y) => at(x.a) - at(y.a) || x.i - y.i)
    .at(-1)?.a;
}

function makePhrase(overrides: Partial<Phrase> & Pick<Phrase, "startMs" | "endMs">): Phrase {
  return {
    text: "test phrase",
    tokens: [
      { text: "test", startMs: overrides.startMs, endMs: overrides.startMs + 90 },
      { text: "phrase", startMs: overrides.startMs + 100, endMs: overrides.endMs },
    ],
    anchors: [],
    actions: [],
    directives: {},
    ...overrides,
  };
}

describe("flatten", () => {
  it("concatenates tokens from multiple phrases", () => {
    const phrases: Phrase[] = [
      makePhrase({ startMs: 0, endMs: 190 }),
      makePhrase({
        startMs: 200,
        endMs: 390,
        tokens: [
          { text: "second", startMs: 200, endMs: 290 },
          { text: "phrase", startMs: 300, endMs: 390 },
        ],
      }),
    ];

    const result = flatten(phrases, { default: "host.mp4" }, 1000);
    expect(result.tokens).toHaveLength(4);
    expect(result.tokens[0].text).toBe("test");
    expect(result.tokens[2].text).toBe("second");
    expect(result.videos).toEqual({ default: "host.mp4" });
    expect(result.durationMs).toBe(1000);
    expect(result.mask).toBeUndefined();
  });

  it("passes through mask when provided", () => {
    const result = flatten([], { default: "host.mp4" }, 1000, "mask.webm");
    expect(result.mask).toBe("mask.webm");
  });

  it("resolves actions with anchor startMs", () => {
    const phrases: Phrase[] = [
      makePhrase({
        startMs: 1000,
        endMs: 1190,
        tokens: [
          { text: "hello", startMs: 1000, endMs: 1090 },
          { text: "world", startMs: 1100, endMs: 1190 },
        ],
        anchors: [
          { index: 1, word: "hello", startMs: 1000 },
          { index: 2, word: "world", startMs: 1100, endMs: 1190 },
        ],
        actions: [
          { anchor: 1, verb: "img", src: "slide.png", dur: 3000 },
          { anchor: 2, verb: "shot", src: "demo.mp4" },
        ],
      }),
    ];

    const result = flatten(phrases, { default: "host.mp4" }, 5000);
    expect(result.actions).toHaveLength(2);

    const imgAction = result.actions[0];
    expect(imgAction.verb).toBe("img");
    expect(imgAction.startMs).toBe(1000);
    expect(imgAction.dur).toBe(3000);
    expect(imgAction.src).toBe("slide.png");
    expect(imgAction.endMs).toBeUndefined();

    const shotAction = result.actions[1];
    expect(shotAction.verb).toBe("shot");
    expect(shotAction.startMs).toBe(1100);
    expect(shotAction.endMs).toBe(1190); // from range anchor
    expect(shotAction.src).toBe("demo.mp4");
  });

  it("copies padStart and padEnd from actions", () => {
    const phrases: Phrase[] = [
      makePhrase({
        startMs: 0,
        endMs: 190,
        anchors: [{ index: 1, word: "test", startMs: 0 }],
        actions: [{ anchor: 1, verb: "title", text: "Hello", padStart: -500, padEnd: 200 }],
      }),
    ];

    const result = flatten(phrases, { default: "host.mp4" }, 1000);
    expect(result.actions[0].padStart).toBe(-500);
    expect(result.actions[0].padEnd).toBe(200);
  });

  it("skips actions with unresolved anchors", () => {
    const phrases: Phrase[] = [
      makePhrase({
        startMs: 0,
        endMs: 190,
        anchors: [{ index: 1, word: "test", startMs: 0 }],
        actions: [
          { anchor: 99, verb: "img", src: "missing.png" }, // anchor 99 doesn't exist
        ],
      }),
    ];

    const result = flatten(phrases, { default: "host.mp4" }, 1000);
    expect(result.actions).toHaveLength(0);
  });

  it("emits typed verb actions for changed directive keys", () => {
    const phrases: Phrase[] = [
      makePhrase({
        startMs: 0,
        endMs: 190,
        directives: { camera: { preset: "slowZoom", amount: 3 }, captions: "on" },
      }),
      makePhrase({
        startMs: 200,
        endMs: 390,
        directives: { camera: { preset: "slowZoom", amount: 3 }, captions: "off" },
      }),
      makePhrase({
        startMs: 400,
        endMs: 590,
        directives: { camera: { preset: "static" }, captions: "off" },
      }),
    ];

    const result = flatten(phrases, { default: "host.mp4" }, 1000);

    // First phrase: camera + captions both new
    const firstActions = result.actions.filter((a) => a.startMs === 0);
    expect(firstActions).toHaveLength(2);
    const cam0 = firstActions.find((a) => a.verb === "camera");
    expect(cam0).toBeDefined();
    expect(cam0!.preset).toBe("slowZoom");
    expect(cam0!.amount).toBe(3);
    const cap0 = firstActions.find((a) => a.verb === "captions");
    expect(cap0).toBeDefined();
    expect(cap0!.state).toBe("on");

    // Second phrase: only captions changed
    const secondActions = result.actions.filter((a) => a.startMs === 200);
    expect(secondActions).toHaveLength(1);
    expect(secondActions[0].verb).toBe("captions");
    expect(secondActions[0].state).toBe("off");

    // Third phrase: only camera changed
    const thirdActions = result.actions.filter((a) => a.startMs === 400);
    expect(thirdActions).toHaveLength(1);
    expect(thirdActions[0].verb).toBe("camera");
    expect(thirdActions[0].preset).toBe("static");
  });

  it("does NOT include non-tracked directives (theme object) in actions", () => {
    const directives: Directives = {
      camera: { preset: "static" },
      captions: "on",
      // theme (resolved Theme object) is not tracked — only themeName is
      theme: {
        accent: "#fff",
        secondary: "#000",
        primary: "#111",
        panelBg: "#222",
        titleBg: "#333",
        titleText: "#444",
      },
    };

    const phrases: Phrase[] = [makePhrase({ startMs: 0, endMs: 190, directives })];

    const result = flatten(phrases, { default: "host.mp4" }, 1000);
    // theme object is not tracked (only themeName goes through as "theme" verb)
    const themeActions = result.actions.filter((a) => a.verb === "theme");
    expect(themeActions).toHaveLength(0);
    // But camera and captions should be present
    const cameraAction = result.actions.find((a) => a.verb === "camera");
    expect(cameraAction).toBeDefined();
    expect(cameraAction!.preset).toBe("static");
    const captionAction = result.actions.find((a) => a.verb === "captions");
    expect(captionAction!.state).toBe("on");
  });

  it("does not emit actions when directives are identical", () => {
    const directives: Directives = { captions: "on" };
    const phrases: Phrase[] = [
      makePhrase({ startMs: 0, endMs: 190, directives }),
      makePhrase({ startMs: 200, endMs: 390, directives }),
    ];

    const result = flatten(phrases, { default: "host.mp4" }, 1000);
    // Only the first phrase triggers a change (from empty → captions: on)
    const captionActions = result.actions.filter((a) => a.verb === "captions");
    expect(captionActions).toHaveLength(1);
    expect(captionActions[0].startMs).toBe(0);
  });

  it("resolves [^] phrase-start anchor to phrase startMs", () => {
    const phrases: Phrase[] = [
      makePhrase({
        startMs: 1000,
        endMs: 1190,
        tokens: [
          { text: "hello", startMs: 1000, endMs: 1090 },
          { text: "world", startMs: 1100, endMs: 1190 },
        ],
        anchors: [],
        actions: [{ anchor: "^" as const, verb: "sfx", src: "ding.mp3" }],
      }),
    ];

    const result = flatten(phrases, { default: "host.mp4" }, 5000);
    expect(result.actions).toHaveLength(1);
    expect(result.actions[0].startMs).toBe(1000); // phrase startMs
    expect(result.actions[0].verb).toBe("sfx");
  });

  it("does not include anchor field on flat actions", () => {
    const phrases: Phrase[] = [
      makePhrase({
        startMs: 0,
        endMs: 190,
        anchors: [{ index: 1, word: "test", startMs: 0 }],
        actions: [{ anchor: 1, verb: "sfx", src: "ding.mp3" }],
      }),
    ];

    const result = flatten(phrases, { default: "host.mp4" }, 1000);
    expect(result.actions[0]).not.toHaveProperty("anchor");
    expect(result.actions[0].verb).toBe("sfx");
    expect(result.actions[0].src).toBe("ding.mp3");
  });

  it("emits theme verb action from themeName directive", () => {
    const phrases: Phrase[] = [
      makePhrase({
        startMs: 0,
        endMs: 190,
        directives: { themeName: "corporate" },
      }),
      makePhrase({
        startMs: 200,
        endMs: 390,
        directives: { themeName: "dark" },
      }),
      makePhrase({
        startMs: 400,
        endMs: 590,
        directives: { themeName: "dark" },
      }),
    ];

    const result = flatten(phrases, { default: "host.mp4" }, 1000);
    const themeActions = result.actions.filter((a) => a.verb === "theme");
    expect(themeActions).toHaveLength(2);

    // First phrase: theme appears as new
    expect(themeActions[0].startMs).toBe(0);
    expect(themeActions[0].name).toBe("corporate");

    // Second phrase: theme changed
    expect(themeActions[1].startMs).toBe(200);
    expect(themeActions[1].name).toBe("dark");

    // Third phrase: no change (dark → dark), no action emitted
  });

  it("does NOT emit actions for resolved theme object changes", () => {
    const theme1 = {
      accent: "#ff0000",
      secondary: "#000",
      primary: "#111",
      panelBg: "#222",
      titleBg: "#333",
      titleText: "#444",
    };
    const theme2 = {
      accent: "#00ff00",
      secondary: "#000",
      primary: "#111",
      panelBg: "#222",
      titleBg: "#333",
      titleText: "#444",
    };
    const phrases: Phrase[] = [
      makePhrase({
        startMs: 0,
        endMs: 190,
        directives: { theme: theme1, captions: "on" },
      }),
      makePhrase({
        startMs: 200,
        endMs: 390,
        directives: { theme: theme2, captions: "on" },
      }),
    ];

    const result = flatten(phrases, { default: "host.mp4" }, 1000);
    // Only one captions action (from phrase 1). theme object changes are ignored.
    const themeActions = result.actions.filter((a) => a.verb === "theme");
    expect(themeActions).toHaveLength(0);
    const captionActions = result.actions.filter((a) => a.verb === "captions");
    expect(captionActions).toHaveLength(1);
    expect(captionActions[0].state).toBe("on");
  });

  it("emits typed verb actions for camera and active directives", () => {
    const phrases: Phrase[] = [
      makePhrase({
        startMs: 500,
        endMs: 690,
        directives: { camera: { preset: "static" }, active: "main" },
      }),
    ];

    const result = flatten(phrases, { default: "host.mp4" }, 1000);

    const cameraAction = result.actions.find((a) => a.verb === "camera");
    expect(cameraAction).toBeDefined();
    expect(cameraAction!.startMs).toBe(500);
    expect(cameraAction!.preset).toBe("static");

    const activeAction = result.actions.find((a) => a.verb === "active");
    expect(activeAction).toBeDefined();
    expect(activeAction!.startMs).toBe(500);
    expect(activeAction!.name).toBe("main");
  });

  it("a camera line over a paragraph that also has a camera cue fires at the paragraph and the cue both", () => {
    const punch = { anchor: 1, verb: "camera", preset: "slowZoom", amount: 0.35, move: "punch" };
    const phrases: Phrase[] = [
      makePhrase({ startMs: 0, endMs: 900, directives: { camera: { preset: "slowZoom", amount: 0.15 } } }),
      makePhrase({
        startMs: 1000,
        endMs: 1900,
        directives: { camera: { preset: "static" } },
        anchors: [{ index: 1, startMs: 1500, endMs: 1600 }] as never,
        actions: [punch] as never,
      }),
      // the next paragraph starts where the cue left it (a repeat of the same camera, which the planner merges)
      makePhrase({ startMs: 2000, endMs: 2900, directives: { camera: punch as never } }),
    ];
    const cams = flatten(phrases, { default: "host.mp4" }, 3000)
      .actions.filter((a) => a.verb === "camera")
      .map((a) => [a.startMs, a.preset]);
    expect(cams).toEqual([
      [0, "slowZoom"],
      [1500, "slowZoom"],
      [1000, "static"],
      [2000, "slowZoom"],
    ]);
  });

  it("typed verb actions have startMs matching phrase startMs", () => {
    const phrases: Phrase[] = [
      makePhrase({
        startMs: 3500,
        endMs: 3690,
        directives: { captions: "on" },
      }),
    ];

    const result = flatten(phrases, { default: "host.mp4" }, 5000);
    const captionActions = result.actions.filter((a) => a.verb === "captions");
    expect(captionActions).toHaveLength(1);
    expect(captionActions[0].startMs).toBe(3500);
  });

  it("applies directivePads as padStart on directive verb actions", () => {
    const phrases: Phrase[] = [
      makePhrase({
        startMs: 5000,
        endMs: 5190,
        directives: { camera: { preset: "static" }, active: "main" },
        directivePads: { camera: 500, active: 500 },
      }),
    ];

    const result = flatten(phrases, { default: "host.mp4" }, 10000);

    const cameraAction = result.actions.find((a) => a.verb === "camera");
    expect(cameraAction!.padStart).toBe(500);

    const activeAction = result.actions.find((a) => a.verb === "active");
    expect(activeAction!.padStart).toBe(500);
  });

  it("does not set padStart on directive actions without directivePads", () => {
    const phrases: Phrase[] = [
      makePhrase({
        startMs: 5000,
        endMs: 5190,
        directives: { camera: { preset: "static" } },
      }),
    ];

    const result = flatten(phrases, { default: "host.mp4" }, 10000);
    const cameraAction = result.actions.find((a) => a.verb === "camera");
    expect(cameraAction!.padStart).toBeUndefined();
  });

  it("applies directivePads for theme and caption-style (key mapping)", () => {
    const phrases: Phrase[] = [
      makePhrase({
        startMs: 1000,
        endMs: 1190,
        directives: { themeName: "corporate", captionStyle: "tiktok" },
        directivePads: { theme: 200, "caption-style": 300 },
      }),
    ];

    const result = flatten(phrases, { default: "host.mp4" }, 5000);

    const themeAction = result.actions.find((a) => a.verb === "theme");
    expect(themeAction!.padStart).toBe(200);

    const captionStyleAction = result.actions.find((a) => a.verb === "captionStyle");
    expect(captionStyleAction!.padStart).toBe(300);
  });

  it("propagates both startMs and endMs from range anchors to flat actions", () => {
    const phrases: Phrase[] = [
      makePhrase({
        startMs: 500,
        endMs: 1500,
        tokens: [
          { text: "roll", startMs: 500, endMs: 700 },
          { text: "it", startMs: 750, endMs: 900 },
          { text: "back", startMs: 950, endMs: 1100 },
          { text: "now", startMs: 1200, endMs: 1500 },
        ],
        anchors: [{ index: 1, word: "roll it back", startMs: 500, endMs: 1100 }],
        actions: [{ anchor: 1, verb: "title-card", text: "Rollback", dur: 5000 }],
      }),
    ];

    const result = flatten(phrases, { default: "host.mp4" }, 5000);
    expect(result.actions).toHaveLength(1);
    expect(result.actions[0].startMs).toBe(500);
    expect(result.actions[0].endMs).toBe(1100);
    expect(result.actions[0].dur).toBe(5000);
    expect(result.actions[0].verb).toBe("title-card");
  });

  it("turns captions back on after a phrase-only captions off (fullscreen alias)", () => {
    const phrases: Phrase[] = [
      makePhrase({ startMs: 0, endMs: 190 }),
      makePhrase({ startMs: 200, endMs: 390, directives: { captions: "off" } }),
      makePhrase({ startMs: 400, endMs: 590 }),
    ];
    const caps = flatten(phrases, { default: "host.mp4" }, 1000).actions.filter((a) => a.verb === "captions");
    expect(caps.map((a) => [a.startMs, (a as { state: string }).state])).toEqual([
      [200, "off"],
      [400, "on"],
    ]);
  });

  it("a cut cued on a paragraph's first word is not undone by the restatement of the state the last paragraph left", () => {
    const actions = compileWords(
      `VIDEO head head.mp4
VIDEO main other.mp4

> active main pip=head pos=br

it **worked** great at the **cutover**
> [2]: active head anim=cut pad=0

**ran** it again and it failed
> [1]: active main pip=head pos=br anim=cut pad=0
`,
      "it worked great at the cutover ran it again and it failed",
    );
    // "cutover" at 2500 cuts to the head; "ran" at 3000 cuts back to the deck and stays there
    expect((stateAt(actions, "active", 2500) as { name?: string }).name).toBe("head");
    expect((stateAt(actions, "active", 3000) as { name?: string }).name).toBe("main");
    expect((stateAt(actions, "active", 5500) as { name?: string }).name).toBe("main");
  });

  it("the same holds for a cue pulled in front of the paragraph by a negative pad", () => {
    const actions = compileWords(
      `VIDEO head head.mp4
VIDEO main other.mp4

> active main pip=head pos=br

it **worked** great at the **cutover**
> [2]: active head anim=cut pad=0

**ran** it again and it failed
> [1]: active main pip=head pos=br anim=cut pad=-0.2
`,
      "it worked great at the cutover ran it again and it failed",
    );
    expect((stateAt(actions, "active", 3000) as { name?: string }).name).toBe("main");
  });

  it("still restates the carried state when the paragraph's cue comes later than its first word", () => {
    const actions = compileWords(
      `VIDEO head head.mp4
VIDEO main other.mp4

> active main pip=head pos=br

it **worked** great at the **cutover**
> [2]: active head anim=cut pad=0

ran it **again** and it failed
> [1]: active main pip=head pos=br anim=cut pad=0
`,
      "it worked great at the cutover ran it again and it failed",
    );
    expect((stateAt(actions, "active", 3000) as { name?: string }).name).toBe("head");
    expect((stateAt(actions, "active", 4000) as { name?: string }).name).toBe("main");
  });

  it("a caption-style restated on a paragraph's first word takes there too", () => {
    const actions = compileWords(
      `VIDEO head head.mp4

> caption-style clean y=76

it **worked** great at the **cutover**
> [2]: caption-style clean y=30 pad=0

**ran** it again and it failed
> [1]: caption-style clean y=76 pad=0
`,
      "it worked great at the cutover ran it again and it failed",
    );
    expect((stateAt(actions, "captionStyle", 2500) as { y?: number }).y).toBe(30);
    expect((stateAt(actions, "captionStyle", 3000) as { y?: number }).y).toBe(76);
  });
});
