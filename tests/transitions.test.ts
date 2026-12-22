/**
 * Camera-switch transitions (`> switch`, `> active … anim=`) and the PiP's entrance/exit
 * (`pip-anim=`): notation → flat actions → composition entries → the renderer's two layers.
 * Design: docs/transitions.md.
 */
import { describe, it, expect, vi } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseSwitchSpec, parseSwitchAnim, parsePipAnim, VERB_REGISTRY } from "../src/verb-registry";
import { flatten } from "../src/compiler/flatten";
import { planComposition } from "../src/planner/plan-composition";
import { typeExit } from "../src/compositor/type";
import { usePanelVelocity } from "../src/renderer/utils";
import { DEFAULT_THEME } from "../src/themes";
import type { Phrase, Timeline, FlatAction } from "../src/types/timeline";
import type { Composition, VideoProps } from "../src/types/composition";

// --- Notation ---

describe("switch notation", () => {
  it("parses `> switch <type> [ms] [pip=]`", () => {
    expect(parseSwitchSpec("fade")).toEqual({ type: "fade", durationMs: 300 });
    expect(parseSwitchSpec("push 500")).toEqual({ type: "push", durationMs: 500 });
    expect(parseSwitchSpec("push dir=vary")).toEqual({ type: "push", durationMs: 300, dirs: "vary" });
    expect(() => parseSwitchSpec("push dir=sideways")).toThrow(/dir/);
    expect(parseSwitchSpec("cut pip=none")).toEqual({ type: "cut", durationMs: 300, pip: "none" });
    expect(() => parseSwitchSpec("wipe")).toThrow(/Unknown switch type "wipe"/);
    expect(() => parseSwitchSpec("fade pip=bounce")).toThrow(/Unknown pip animation "bounce"/);
    expect(() => parseSwitchSpec("fade fast")).toThrow(/Unexpected "fast"/);
  });

  it("parses blur=off (blur=on is the default and leaves no mark)", () => {
    expect(parseSwitchSpec("push blur=off")).toEqual({ type: "push", durationMs: 300, blur: false });
    expect(parseSwitchSpec("push blur=on")).toEqual({ type: "push", durationMs: 300 });
    expect(parseSwitchSpec("push 500 dir=vary blur=off")).toEqual({
      type: "push",
      durationMs: 500,
      dirs: "vary",
      blur: false,
    });
    expect(() => parseSwitchSpec("push blur=some")).toThrow(/Unknown blur "some"/);
  });

  it("parses `anim=<type>[-<dir>][:<ms>]`", () => {
    expect(parseSwitchAnim("push")).toEqual({ type: "push" });
    expect(parseSwitchAnim("push-up:500")).toEqual({ type: "push", dir: "up", durationMs: 500 });
    expect(parseSwitchAnim("fade:800")).toEqual({ type: "fade", durationMs: 800 });
    expect(parseSwitchAnim("cut")).toEqual({ type: "cut" });
    expect(() => parseSwitchAnim("push-sideways")).toThrow(/Unknown switch direction "sideways"/);
    expect(() => parseSwitchAnim("spin")).toThrow(/Unknown switch animation "spin"/);
  });

  it("parses pip-anim= and rejects unknown ones", () => {
    expect(parsePipAnim("slide")).toBe("slide");
    expect(() => parsePipAnim("pop")).toThrow(/Unknown pip animation "pop"/);
  });

  it("the active verb carries pos=, anim= and pip-anim= as a cue too", () => {
    const anchor = { phraseIdx: 0, wordIdx: 0 };
    const action = VERB_REGISTRY.active.toAction(anchor, {
      _target: "main",
      pip: "head",
      pos: "br",
      anim: "push-left:400",
      "pip-anim": "fade",
    });
    expect(action).toMatchObject({
      verb: "active",
      name: "main",
      pip: "head",
      pipPos: "br",
      switchAnim: "push-left:400",
      pipAnim: "fade",
    });
    expect(VERB_REGISTRY.switch.toAction(anchor, { _target: "slide 400", pip: "none" })).toMatchObject({
      verb: "switch",
      type: "slide",
      durationMs: 400,
      pip: "none",
    });
  });
});

// --- Flatten: directives → actions ---

function phrase(startMs: number, endMs: number, directives: Phrase["directives"]): Phrase {
  return {
    text: "w",
    tokens: [{ text: "w", startMs, endMs }],
    anchors: [],
    actions: [],
    directives,
    startMs,
    endMs,
  };
}

describe("flatten — switch directive and active anim", () => {
  it("emits a switch action when `> switch` is set and again when it changes", () => {
    const phrases = [
      phrase(0, 900, { active: "head", switch: "fade 300" }),
      phrase(1000, 1900, { active: "main pip=head pos=br anim=push pip-anim=none", switch: "fade 300" }),
      phrase(2000, 2900, { active: "head", switch: "cut" }),
    ];
    const t = flatten(phrases, { head: "head.mp4", main: "main.mp4" }, 3000);
    const switches = t.actions.filter((a) => a.verb === "switch");
    expect(switches).toEqual([
      { verb: "switch", startMs: 0, type: "fade", durationMs: 300 },
      { verb: "switch", startMs: 2000, type: "cut", durationMs: 300 },
    ]);
    const actives = t.actions.filter((a) => a.verb === "active");
    expect(actives[1]).toEqual({
      verb: "active",
      startMs: 1000,
      name: "main",
      pip: "head",
      pipPos: "br",
      switchAnim: "push",
      pipAnim: "none",
    });
    expect(actives[2]).toEqual({ verb: "active", startMs: 2000, name: "head" });
  });

  it("rejects an unknown switch type at compile time", () => {
    expect(() => flatten([phrase(0, 900, { switch: "dissolve" })], { head: "head.mp4" }, 1000)).toThrow(
      /Unknown switch type "dissolve"/,
    );
  });
});

// --- Planner: entries ---

const VIDEOS = { head: "head.mp4", main: "main.mp4" };

function plan(actions: FlatAction[], durationMs = 10000): Composition {
  const timeline: Timeline = { videos: VIDEOS, durationMs, tokens: [], actions };
  return planComposition({ timeline, width: 1920, height: 1080 });
}

function videoEntries(c: Composition): { startMs: number; endMs: number; props: VideoProps }[] {
  const layer = c.layers.find((l) => l.name === "video")!;
  return layer.entries.map((e) => ({ startMs: e.startMs, endMs: e.endMs, props: e.props as VideoProps }));
}

function pipEntries(c: Composition): { startMs: number; endMs: number; props: Record<string, unknown> }[] {
  const layer = c.layers.find((l) => l.name === "pip");
  return (layer?.entries ?? []).map((e) => ({ startMs: e.startMs, endMs: e.endMs, props: e.props }));
}

const cutToMain = (startMs: number, extra: Partial<FlatAction> = {}): FlatAction => ({
  verb: "active",
  startMs,
  name: "main",
  ...extra,
});
const cutToHead = (startMs: number, extra: Partial<FlatAction> = {}): FlatAction => ({
  verb: "active",
  startMs,
  name: "head",
  ...extra,
});

describe("planner — switch transitions", () => {
  it("is a cut with no `> switch`: entries carry no enter", () => {
    const c = plan([cutToHead(0), cutToMain(2000), cutToHead(5000)]);
    const entries = videoEntries(c);
    expect(entries.map((e) => e.props.src)).toEqual(["head.mp4", "main.mp4", "head.mp4"]);
    expect(entries.every((e) => e.props.enter === undefined)).toBe(true);
  });

  it("`> switch fade 400` stamps every later source change, not layout changes", () => {
    const c = plan([
      { verb: "switch", startMs: 0, type: "fade", durationMs: 400 },
      cutToHead(0),
      cutToMain(2000),
      { verb: "camera", startMs: 3000, preset: "static", zoom: 1.1 },
      cutToHead(5000),
    ]);
    const entries = videoEntries(c);
    expect(entries.map((e) => [e.startMs, e.props.src, e.props.enter])).toEqual([
      [0, "head.mp4", undefined],
      [2000, "main.mp4", { type: "fade", durationMs: 400 }],
      [3000, "main.mp4", undefined],
      [5000, "head.mp4", { type: "fade", durationMs: 400 }],
    ]);
  });

  it("anim= overrides one switch, and a bare push/slide mirrors going and coming back", () => {
    const c = plan([
      { verb: "switch", startMs: 0, type: "fade", durationMs: 300 },
      cutToHead(0),
      cutToMain(2000, { switchAnim: "push" }),
      cutToHead(4000, { switchAnim: "push" }),
      cutToMain(6000, { switchAnim: "slide-up:500" }),
      cutToHead(8000, { switchAnim: "cut" }),
    ]);
    const enters = videoEntries(c).map((e) => e.props.enter);
    expect(enters).toEqual([
      undefined,
      { type: "push", durationMs: 300, dir: "left" },
      { type: "push", durationMs: 300, dir: "right" },
      { type: "slide", durationMs: 500, dir: "up" },
      undefined,
    ]);
  });

  it("`dir=vary` turns each round trip a quarter; the way back still mirrors the way out", () => {
    const c = plan([
      { verb: "switch", startMs: 0, type: "push", durationMs: 300, dirs: "vary" },
      cutToHead(0),
      cutToMain(2000),
      cutToHead(4000),
      cutToMain(6000),
      cutToHead(8000),
      cutToMain(9000),
    ]);
    expect(videoEntries(c).map((e) => e.props.enter?.dir)).toEqual([undefined, "left", "right", "up", "down", "right"]);
  });

  it("`blur=off` stamps the switch, the PiP's entrance and exit, and the list panel; on by default", () => {
    const list: FlatAction[] = [
      { verb: "LIST", startMs: 6000, endMs: 8000, title: "L", side: "left" },
      { verb: "list", startMs: 6500, text: "item" },
    ];
    const off = plan([
      { verb: "switch", startMs: 0, type: "push", durationMs: 300, blur: false },
      cutToHead(0),
      cutToMain(2000, { pip: "head" }),
      cutToHead(4000),
      ...list,
    ]);
    expect(videoEntries(off)[1].props.enter).toEqual({ type: "push", durationMs: 300, dir: "left", blur: false });
    expect(pipEntries(off)[0].props.enter).toEqual({ type: "scale", durationMs: 300, blur: false });
    expect(pipEntries(off)[0].props.exit).toEqual({ type: "scale", durationMs: 250, blur: false });
    const panelOff = off.layers.find((l) => l.name === "list-panel")!.entries[0];
    expect(panelOff.props.blur).toBe(false);

    const on = plan([
      { verb: "switch", startMs: 0, type: "push", durationMs: 300 },
      cutToHead(0),
      cutToMain(2000, { pip: "head" }),
      cutToHead(4000),
      ...list,
    ]);
    expect(videoEntries(on)[1].props.enter).toEqual({ type: "push", durationMs: 300, dir: "left" });
    expect(pipEntries(on)[0].props.enter).toEqual({ type: "scale", durationMs: 300 });
    expect("blur" in on.layers.find((l) => l.name === "list-panel")!.entries[0].props).toBe(false);
  });

  it("anim= belongs to its own cut: a list's active= switch uses the standing default", () => {
    const c = plan([
      { verb: "switch", startMs: 0, type: "fade", durationMs: 300 },
      cutToHead(0),
      cutToMain(2000, { switchAnim: "push" }),
      { verb: "LIST", startMs: 4000, endMs: 6000, title: "L", side: "left", active: "head" },
      { verb: "list", startMs: 4500, text: "item" },
    ]);
    const entries = videoEntries(c);
    const toHead = entries.find((e) => e.startMs === 4000)!;
    expect(toHead.props.src).toBe("head.mp4");
    expect(toHead.props.enter).toEqual({ type: "fade", durationMs: 300 });
  });
});

describe("planner — PiP entrance and exit", () => {
  it("animates only where the PiP really appears or disappears", () => {
    const c = plan([
      cutToHead(0),
      cutToMain(2000, { pip: "head", pipPos: "br" }),
      { verb: "camera", startMs: 4000, preset: "static", zoom: 1.1 },
      cutToHead(6000),
      cutToMain(8000, { pip: "head" }),
    ]);
    const pips = pipEntries(c);
    expect(pips.map((p) => [p.startMs, p.endMs, p.props.enter, p.props.exit])).toEqual([
      [2000, 4000, { type: "scale", durationMs: 300 }, undefined],
      [4000, 6000, undefined, { type: "scale", durationMs: 250 }],
      [8000, 10000, { type: "scale", durationMs: 300 }, { type: "scale", durationMs: 250 }],
    ]);
    expect(pips.every((p) => p.props.pipAnim === undefined && p.props.anim === undefined)).toBe(true);
  });

  it("a list that suppresses the PiP makes it leave and come back", () => {
    const c = plan([
      cutToHead(0),
      cutToMain(1000, { pip: "head" }),
      { verb: "LIST", startMs: 4000, endMs: 6000, title: "L", side: "left" },
      { verb: "list", startMs: 4500, text: "item" },
    ]);
    const pips = pipEntries(c);
    expect(pips).toHaveLength(2);
    expect(pips[0].props.exit).toEqual({ type: "scale", durationMs: 250 });
    expect(pips[1].props.enter).toEqual({ type: "scale", durationMs: 300 });
  });

  it("pip-anim= and `> switch pip=` pick the animation; none turns it off", () => {
    const c = plan([
      { verb: "switch", startMs: 0, type: "cut", durationMs: 300, pip: "fade" },
      cutToHead(0),
      cutToMain(2000, { pip: "head" }),
      cutToHead(4000),
      cutToMain(6000, { pip: "head", pipAnim: "none" }),
    ]);
    const pips = pipEntries(c);
    expect(pips[0].props.enter).toEqual({ type: "fade", durationMs: 300 });
    expect(pips[0].props.exit).toEqual({ type: "fade", durationMs: 250 });
    expect(pips[1].props.enter).toBeUndefined();
    expect(pips[1].props.exit).toBeUndefined();
  });

  it("stays out of a non-cut switch: leaves before it starts, arrives after it ends", () => {
    const c = plan([
      { verb: "switch", startMs: 0, type: "push", durationMs: 300 },
      cutToHead(0),
      cutToMain(2000, { pip: "head" }),
      cutToHead(6000),
    ]);
    const [pip] = pipEntries(c);
    // push runs 1850–2150 into main and 5850–6150 back to head
    expect([pip.startMs, pip.endMs, pip.props.startMs]).toEqual([2150, 5850, 2150]);
    expect(pip.props.enter).toEqual({ type: "scale", durationMs: 300 });
    expect(pip.props.exit).toEqual({ type: "scale", durationMs: 250 });
  });

  it("`> switch … pip-ms= pip-gap=` sets the PiP's animation length and its space from the switch", () => {
    expect(parseSwitchSpec("push 300 pip-ms=200 pip-gap=50")).toMatchObject({ pipMs: 200, pipGap: 50 });
    const c = plan([
      { verb: "switch", startMs: 0, type: "push", durationMs: 300, pipMs: 200, pipGap: 50 },
      cutToHead(0),
      cutToMain(2000, { pip: "head" }),
      cutToHead(6000),
    ]);
    const [pip] = pipEntries(c);
    expect([pip.startMs, pip.endMs]).toEqual([2200, 5800]);
    expect(pip.props.enter).toEqual({ type: "scale", durationMs: 200 });
    expect(pip.props.exit).toEqual({ type: "scale", durationMs: 200 });
  });

  it("a cut switch leaves the PiP on the cut", () => {
    const c = plan([cutToHead(0), cutToMain(2000, { pip: "head" }), cutToHead(6000)]);
    const [pip] = pipEntries(c);
    expect([pip.startMs, pip.endMs]).toEqual([2000, 6000]);
  });
});

// --- Renderer smoke test: a fade switch draws both sources inside its window ---

const rig = vi.hoisted(() => ({ frame: 0 }));

vi.mock("remotion", async (importOriginal) => {
  const actual = await importOriginal<typeof import("remotion")>();
  const Ctx = React.createContext<{ offset: number; duration: number }>({ offset: 0, duration: 10000 });
  const Sequence: React.FC<{ from: number; durationInFrames: number; children?: React.ReactNode }> = ({
    from,
    durationInFrames,
    children,
  }) => {
    if (rig.frame < from || rig.frame >= from + durationInFrames) return null;
    return React.createElement(Ctx.Provider, { value: { offset: from, duration: durationInFrames } }, children);
  };
  return {
    ...actual,
    Sequence,
    AbsoluteFill: ({ style, children }: { style?: React.CSSProperties; children?: React.ReactNode }) =>
      React.createElement("div", { style }, children),
    staticFile: (s: string) => s,
    useCurrentFrame: () => rig.frame - React.useContext(Ctx).offset,
    useVideoConfig: () => ({
      fps: 30,
      width: 1920,
      height: 1080,
      durationInFrames: React.useContext(Ctx).duration,
      id: "t",
      defaultProps: {},
      props: {},
      defaultCodec: null,
      defaultOutName: null,
      defaultVideoImageFormat: null,
      defaultPixelFormat: null,
    }),
  };
});

vi.mock("@remotion/media", () => ({
  Video: ({ src, trimBefore, style }: { src: string; trimBefore?: number; style?: React.CSSProperties }) =>
    React.createElement("video", { "data-src": src, "data-trim": trimBefore, style }),
}));

describe("ContinuousVideo — fade switch", () => {
  const segments = [
    { src: "a.mp4", layout: "full", sourceStartMs: 0 },
    { src: "b.mp4", layout: "full", sourceStartMs: 2000, enter: { type: "fade", durationMs: 300 } },
  ];
  const timings = [
    { startMs: 0, endMs: 2000 },
    { startMs: 2000, endMs: 4000 },
  ];

  async function videosAt(frame: number): Promise<{ src: string; trim: string; opacity?: string }[]> {
    rig.frame = frame;
    const { ContinuousVideo } = await import("../src/renderer/components/ContinuousVideo");
    const html = renderToStaticMarkup(React.createElement(ContinuousVideo, { segments, segmentTimings: timings }));
    const out: { src: string; trim: string; opacity?: string }[] = [];
    // each <video> sits inside its run's outer div, whose style carries the switch opacity
    for (const m of html.matchAll(/<div(?: style="([^"]*)")?><div[^>]*><video data-src="([^"]+)" data-trim="(\d+)"/g)) {
      const op = /opacity:([\d.]+)/.exec(m[1] ?? "");
      out.push({ src: m[2], trim: m[3], ...(op ? { opacity: op[1] } : {}) });
    }
    return out;
  }

  // cut at frame 60; 300 ms → 5 frames either side, so the window is frames 55–64
  it("shows only the outgoing shot before the window", async () => {
    expect(await videosAt(50)).toEqual([{ src: "a.mp4", trim: "0" }]);
  });

  it("draws the incoming shot over the outgoing one inside the window, at its own source time", async () => {
    const vids = await videosAt(58);
    expect(vids).toHaveLength(2);
    expect(vids[0]).toEqual({ src: "a.mp4", trim: "0" });
    // incoming: trimmed to source frame 60 − 5 = 55, drawn at (58 − 55) / 10 opacity
    expect(vids[1].src).toBe("b.mp4");
    expect(vids[1].trim).toBe("55");
    expect(vids[1].opacity).toBe("0.3");
  });

  it("holds the outgoing shot through the cut and hands over to the incoming run after the window", async () => {
    expect((await videosAt(62)).map((v) => v.src)).toEqual(["a.mp4", "b.mp4"]);
    // the incoming run starts at frame 65 showing source frame 65: the same frame the overlay ended on
    expect(await videosAt(65)).toEqual([{ src: "b.mp4", trim: "65" }]);
  });

  it("never motion-blurs a fade", async () => {
    rig.frame = 60;
    const { ContinuousVideo } = await import("../src/renderer/components/ContinuousVideo");
    const html = renderToStaticMarkup(React.createElement(ContinuousVideo, { segments, segmentTimings: timings }));
    expect(html).not.toContain("feGaussianBlur");
  });
});

describe("CompositionVideo — the last frame of a composition that ends partway into it", () => {
  // 1010 ms is 30.3 frames: 31 rendered
  const composition = (endMs: number, props: Record<string, unknown> = {}): Composition => ({
    durationMs: 1010,
    width: 1920,
    height: 1080,
    theme: DEFAULT_THEME,
    layers: [
      { name: "pip", zIndex: 2, entries: [{ startMs: 0, endMs, component: "pip", props: { src: "a.mp4", ...props } }] },
    ],
  });
  async function htmlAt(frame: number, c: Composition): Promise<string> {
    rig.frame = frame;
    const { CompositionVideo } = await import("../src/renderer/CompositionRenderer");
    return renderToStaticMarkup(React.createElement(CompositionVideo, c));
  }

  it("has an overlay that runs to the end, and not one that ends before it", async () => {
    expect(await htmlAt(30, composition(1010))).toContain("<video");
    expect(await htmlAt(29, composition(1000))).toContain("<video");
    expect(await htmlAt(30, composition(1000))).not.toContain("<video");
  });
  it("times its exit from its own length", async () => {
    const exit = { type: "fade", durationMs: 300 };
    expect(await htmlAt(29, composition(1010, { exit }))).toBe(await htmlAt(29, composition(1000, { exit })));
    expect(await htmlAt(30, composition(1010, { exit }))).toMatch(/opacity:0[;"]/);
  });
});

describe("ContinuousVideo — motion blur on a push and a slide", () => {
  const timings = [
    { startMs: 0, endMs: 2000 },
    { startMs: 2000, endMs: 4000 },
  ];
  const withEnter = (enter: Record<string, unknown>) => [
    { src: "a.mp4", layout: "full", sourceStartMs: 0 },
    { src: "b.mp4", layout: "full", sourceStartMs: 2000, enter },
  ];

  async function htmlAt(frame: number, enter: Record<string, unknown>): Promise<string> {
    rig.frame = frame;
    const { ContinuousVideo } = await import("../src/renderer/components/ContinuousVideo");
    return renderToStaticMarkup(
      React.createElement(ContinuousVideo, { segments: withEnter(enter), segmentTimings: timings }),
    );
  }
  const sigmaX = (html: string): number => {
    const m = /<feGaussianBlur stdDeviation="([\d.]+) ([\d.]+)">/.exec(html);
    return m ? parseFloat(m[1]) : 0;
  };

  // cut at frame 60, window 55–64; the shots move fastest at the cut
  it("blurs a push along its direction while it moves, and not a frame before or after", async () => {
    const push = { type: "push", durationMs: 300, dir: "left" };
    expect(await htmlAt(54, push)).not.toContain("feGaussianBlur");
    expect(sigmaX(await htmlAt(56, push))).toBeGreaterThan(0);
    expect(sigmaX(await htmlAt(60, push))).toBeGreaterThan(sigmaX(await htmlAt(56, push)));
    expect(await htmlAt(65, push)).not.toContain("feGaussianBlur");
    // vertical push: y only
    const up = await htmlAt(60, { type: "push", durationMs: 300, dir: "up" });
    expect(up).toMatch(/<feGaussianBlur stdDeviation="0\.00 [1-9][\d.]*">/);
  });

  it("blurs both shots of a push as one layer, and only the incoming shot of a slide", async () => {
    // push: the filter sits on the container of both runs, so there is one filter and one svg
    const push = await htmlAt(60, { type: "push", durationMs: 300, dir: "left" });
    expect(push.match(/<feGaussianBlur /g)).toHaveLength(1);
    expect(push).toMatch(/^<div style="filter:url\(#mb[A-Za-z0-9]+\)"><svg/);
    // slide: the filter sits on the incoming run's own layer, next to its translate
    const slide = await htmlAt(60, { type: "slide", durationMs: 300, dir: "left" });
    expect(slide.match(/<feGaussianBlur /g)).toHaveLength(1);
    expect(slide).not.toMatch(/^<div style="filter/);
    expect(slide).toMatch(/<div style="transform:translateX\([-\d.]+%\);filter:url\(#mb[A-Za-z0-9]+\)">/);
  });

  it("`blur: false` on the transition turns it off", async () => {
    expect(await htmlAt(60, { type: "push", durationMs: 300, dir: "left", blur: false })).not.toContain(
      "feGaussianBlur",
    );
    expect(await htmlAt(60, { type: "slide", durationMs: 300, dir: "left", blur: false })).not.toContain(
      "feGaussianBlur",
    );
  });
});

describe("usePanelVelocity", () => {
  const Probe: React.FC<{ durationMs: number }> = ({ durationMs }) => {
    const v = usePanelVelocity(durationMs);
    return React.createElement("i", null, v.toFixed(4));
  };
  const at = (frame: number): number => {
    rig.frame = frame;
    return parseFloat(renderToStaticMarkup(React.createElement(Probe, { durationMs: 5000 })).replace(/<[^>]+>/g, ""));
  };

  it("moves while the spring settles and is zero once the panel rests", () => {
    expect(at(1)).toBeGreaterThan(0);
    expect(at(60)).toBe(0);
    expect(at(100)).toBe(0);
  });
});

describe("planner — an overlay across a camera switch", () => {
  const overlay = (startMs: number, extra: Partial<FlatAction> = {}): FlatAction =>
    ({ verb: "overlay", startMs, src: "labels/l1.png", pos: "full", ...extra }) as FlatAction;
  const overlays = (c: Composition) =>
    c.layers
      .flatMap((l) => l.entries)
      .filter((e) => e.component === "overlay")
      .map((e) => [e.startMs, e.endMs]);

  it("lasts its dur= through an active switch (the Temporal showcase's labels were cut 47 ms in)", () => {
    const c = plan([cutToHead(0), overlay(3000, { dur: 2500 }), cutToMain(3047), cutToHead(8000)]);
    expect(overlays(c)).toEqual([[3000, 5500]]);
  });

  it("lasts its dur= through a cut from the deck (camera in a slide's hole) to the camera full frame", () => {
    // the Temporal showcase's l2.png: `overlay … dur=15.0` on the cut from the hook slide to `active head`
    const c = plan([
      { verb: "slide", startMs: 0, slideName: "hook" } as FlatAction,
      cutToMain(0, { pip: "head", pipPos: "region:host" }),
      overlay(3000, { dur: 2500 }),
      cutToHead(3047),
      cutToMain(8000),
    ]);
    expect(overlays(c)).toEqual([[3000, 5500]]);
  });

  it("with dur= still ends at a slide change with the camera in the slide's hole", () => {
    const c = plan([
      { verb: "slide", startMs: 0, slideName: "a" } as FlatAction,
      cutToMain(0, { pip: "head", pipPos: "region:host" }),
      overlay(3000, { dur: 2500 }),
      { verb: "slide", startMs: 4000, slideName: "b" } as FlatAction,
    ]);
    expect(overlays(c)).toEqual([[3000, 4000]]);
  });

  it("without dur= still ends at the switch", () => {
    const c = plan([cutToHead(0), overlay(3000, { endMs: 4800 }), cutToMain(4000), cutToHead(8000)]);
    expect(overlays(c)).toEqual([[3000, 4000]]);
  });
});

describe("planner — type ending on a hard cut", () => {
  const typeAt = (startMs: number, extra: Partial<FlatAction> = {}): FlatAction =>
    ({ verb: "type", startMs, lines: ["1,205"], style: "front", hero: [0], by: "word", ...extra }) as FlatAction;
  const typeEntry = (c: Composition) => c.layers.flatMap((l) => l.entries).find((e) => e.component === "type")!;

  it("ends on the cut with no fade: the Temporal showcase's 1,205 ghosted a frame into the next shot", () => {
    const e = typeEntry(plan([cutToHead(0), typeAt(3000, { endMs: 6000 }), cutToMain(5000), cutToHead(8000)]));
    expect(e.endMs).toBe(5000);
    expect(typeExit(e, 4990)).toBe(1);
    expect(typeExit(e, 4999)).toBe(1);
  });

  it("still fades out over 0.15 s when it ends on its own, or at an animated switch", () => {
    const own = typeEntry(plan([cutToHead(0), typeAt(3000, { dur: 1000 }), cutToMain(8000)]));
    expect(own.endMs).toBe(4000);
    expect(typeExit(own, 3925)).toBeCloseTo(0.5, 2);
    const pushed = typeEntry(
      plan([cutToHead(0), typeAt(3000, { endMs: 6000 }), cutToMain(5000, { switchAnim: "push" })]),
    );
    expect(typeExit(pushed, pushed.endMs - 75)).toBeCloseTo(0.5, 2);
  });
});
