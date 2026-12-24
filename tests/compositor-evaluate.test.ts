/**
 * evaluate(composition, tMs) → DrawList (src/compositor/): the renderer's layout as flat draw ops. These frames
 * are small enough to work out by hand from the components' CSS; the check against real Remotion frames is
 * renderer/tools/compositor-validate.py (it needs footage).
 */
import { describe, it, expect } from "vitest";
import { Easing, interpolate } from "remotion";
import {
  audioTracks,
  drawListHeader,
  evaluate,
  evaluateFrame,
  mediaTimeMs,
  srcFrameAt,
} from "../src/compositor/evaluate";
import { easeInCubic, easeInOutCubic, easeOutCubic, ramp } from "../src/compositor/ease";
import { clipTo, cornerRadii, fit, parsePosition, rect, scaleAbout } from "../src/compositor/rect";
import { compositionFrames } from "../src/compositor/frames";
import { pipPhaseAt } from "../src/compositor/pip-geometry";
import type { Composition, Layer } from "../src/types/composition";
import type { BlurEffect, DrawOp, Sources } from "../src/compositor/types";

const theme = {
  fg: "#fff",
  bg: "#121212",
  accent: "#000",
  secondary: "#000",
  primary: "#000",
  panelBg: "#000",
  titleBg: "#000",
  titleText: "#fff",
  font: "Inter",
};
const sources: Sources = {
  "head.mp4": { width: 1920, height: 1080, fps: 30000 / 1001, frames: 83351 },
  "deck.mp4": { width: 1920, height: 1080, fps: 30, frames: 3000 },
  "over.webm": { width: 1920, height: 1080, fps: 30, alpha: true },
  "b.mp4": { width: 1920, height: 1080, fps: 30 },
};
const ctx = { sources };
const comp = (layers: Layer[], extra: Partial<Composition> = {}): Composition => ({
  durationMs: 100_000,
  width: 1920,
  height: 1080,
  theme,
  layers,
  ...extra,
});
const face = { x: 0.38, y: 0.26, width: 0.24, height: 0.42 }; // centre 50%, 47%
const box = (x: number, y: number, w: number, h: number, r: string | number = 0, o = 1) => ({ x, y, w, h, r, o });
const videoLayer = (entries: Layer["entries"]): Layer => ({ name: "video", zIndex: 0, continuous: true, entries });
const deck = (startMs: number, endMs: number, props: Record<string, unknown> = {}): Layer["entries"][number] => ({
  startMs,
  endMs,
  component: "video",
  props: { src: "deck.mp4", layout: "full", sourceStartMs: startMs, ...props },
});
const blurOf = (effects: unknown[]): BlurEffect | undefined => (effects as BlurEffect[]).find((e) => e.type === "blur");

describe("easings match Remotion's", () => {
  it("cubic in, out, inOut and a clamped interpolate", () => {
    const cubic = (t: number) => t * t * t;
    for (let i = -2; i <= 12; i++) {
      const t = i / 10;
      const c = Math.min(1, Math.max(0, t));
      expect(easeInCubic(c)).toBeCloseTo(Easing.in(cubic)(c), 12);
      expect(easeOutCubic(c)).toBeCloseTo(Easing.out(cubic)(c), 12);
      expect(easeInOutCubic(c)).toBeCloseTo(Easing.inOut(cubic)(c), 12);
      const clamp = { extrapolateLeft: "clamp", extrapolateRight: "clamp" } as const;
      expect(ramp(t * 9, [0, 9], [0, 1], easeOutCubic)).toBeCloseTo(
        interpolate(t * 9, [0, 9], [0, 1], { ...clamp, easing: Easing.out(cubic) }),
        12,
      );
      expect(ramp(t * 9, [3, 9], [1, 0], easeInCubic)).toBeCloseTo(
        interpolate(t * 9, [3, 9], [1, 0], { ...clamp, easing: Easing.in(cubic) }),
        12,
      );
    }
  });
});

describe("rect arithmetic", () => {
  it("cover in a narrower box crops the sides around object-position", () => {
    const b = rect(100, 0, 960, 1080);
    const p = clipTo(fit(1920, 1080, b, "cover", { x: 0.25, y: 0.5 }), b)!;
    expect(p.dst).toEqual(b);
    expect(p.crop).toEqual(rect(240, 0, 960, 1080)); // (1920 − 960) × 0.25
  });
  it("contain letterboxes, scale keeps the origin fixed, radii clamp like CSS", () => {
    const letterboxed = fit(1920, 1080, rect(0, 0, 1000, 1000), "contain").dst;
    expect(letterboxed.y).toBeCloseTo(218.75, 9);
    expect(letterboxed.h).toBeCloseTo(562.5, 9);
    expect(letterboxed.w).toBeCloseTo(1000, 9);
    expect(scaleAbout(rect(0, 0, 1920, 1080), 1.25, rect(0, 0, 1920, 1080), { x: 0.5, y: 0.4 })).toEqual(
      rect(-240, -108, 2400, 1350),
    );
    expect(cornerRadii("6.3%", 400, 200)).toEqual({ rx: 25.2, ry: 12.6 });
    expect(cornerRadii("50%", 300, 300)).toEqual({ rx: 150, ry: 150 });
    expect(cornerRadii(400, 300, 100)).toEqual({ rx: 50, ry: 50 });
    expect(parsePosition("center 40%")).toEqual({ x: 0.5, y: 0.4 });
  });
});

describe("source time", () => {
  it("a cut 29.97 recording under a 30 fps output: exact time, the frame at or before it", () => {
    // the piece sits at 3933 ms and shows 1 847 550 ms there; Remotion mounts it on frame 118
    const c = comp([
      videoLayer([deck(0, 100_000)]),
      {
        name: "pip",
        zIndex: 2,
        entries: [
          {
            startMs: 3933,
            endMs: 8193,
            component: "pip",
            props: { src: "head.mp4", startMs: 1_847_550, atMs: 3933, pos: "tr" },
          },
        ],
      },
    ]);
    const at = (f: number) => evaluateFrame(c, f, ctx).ops.find((o) => o.component === "pip");
    expect(at(117)).toBeUndefined();
    const first = at(118)!;
    // frame 118 is 3933.33 ms: a third of a ms after the entry's start, and so is the source
    expect(first.srcTimeMs).toBeCloseTo(1_847_550 + (118 / 30) * 1000 - 3933, 2);
    expect(first.srcFrame).toBe(Math.floor((first.srcTimeMs / 1000) * (30000 / 1001)));
    expect(at(119)!.srcTimeMs - first.srcTimeMs).toBeCloseTo(1000 / 30, 2);
    expect(at(245)).toBeDefined(); // 8166 ms, the last frame before 8193 rounds to 246
    expect(at(246)).toBeUndefined();
  });
  it("srcFrameAt picks a millisecond late, as Remotion does", () => {
    // slice A of the Temporal video, output frame 514: the 29.97 fps head's media time is 0.17 ms short of source
    // frame 55815's own time, and Remotion shows 55815
    const head = { width: 1, height: 1, fps: 30000 / 1001, frames: 83351 };
    expect(srcFrameAt(1862360.333, head)).toBe(55815);
    expect(srcFrameAt(1862327, head)).toBe(55814); // frame 513, well inside 55814
    expect(srcFrameAt(1862393.667, head)).toBe(55816); // frame 515
    // up to a millisecond short of a frame's time shows it; more does not
    const t = (55815 * 1001) / 30;
    expect(srcFrameAt(t - 0.9, head)).toBe(55815);
    expect(srcFrameAt(t - 1.1, head)).toBe(55814);
    // a 30 fps file under a 30 fps output is untouched: frame n at n/30 s
    const thirty = { width: 1, height: 1, fps: 30 };
    for (const n of [0, 1, 7, 2999, 14980]) expect(srcFrameAt((n / 30) * 1000, thirty)).toBe(n);
  });
  it("srcFrameAt holds the last frame", () => {
    const thirty = { width: 1, height: 1, fps: 30, frames: 10 };
    expect(srcFrameAt(0, thirty)).toBe(0);
    expect(srcFrameAt(33.3333, thirty)).toBe(1);
    expect(srcFrameAt(33, thirty)).toBe(1);
    expect(srcFrameAt(32, thirty)).toBe(0);
    expect(srcFrameAt(5000, thirty)).toBe(9);
    expect(mediaTimeMs(-2.5, 10, 12, 30)).toBeNull(); // a negative trim starts 3 frames later
    expect(mediaTimeMs(-2.5, 10, 13, 30)).toBeCloseTo((0.5 / 30) * 1000, 6);
  });
});

describe("video layer", () => {
  it("one full-frame run: the whole picture on the whole frame, on the deck's own frame", () => {
    const d = evaluate(comp([videoLayer([deck(0, 50_000), deck(50_000, 100_000)])]), 60_000, ctx);
    expect(d.frame).toBe(1800);
    expect(d.ops).toHaveLength(1);
    expect(d.ops[0]).toMatchObject({
      z: 0,
      component: "video",
      entry: 1,
      src: "deck.mp4",
      srcFrame: 1800,
      alpha: false,
      crop: rect(0, 0, 1920, 1080),
      dst: rect(0, 0, 1920, 1080),
      cornerRadius: { rx: 0, ry: 0 },
      opacity: 1,
      effects: [],
    });
  });
  it("a camera zoom scales the frame about its origin", () => {
    const c = comp([videoLayer([deck(0, 100_000, { camera: { preset: "static", zoom: 1.25, origin: "59% 53%" } })])]);
    const { dst, crop } = evaluate(c, 1000, ctx).ops[0];
    expect(crop).toEqual(rect(0, 0, 1920, 1080));
    expect(dst.w).toBeCloseTo(2400, 3);
    expect(dst.x).toBeCloseTo(1920 * 0.59 * (1 - 1.25), 3);
    expect(dst.y).toBeCloseTo(1080 * 0.53 * (1 - 1.25), 3);
  });
  it("a cut to another source makes two runs; the grade rides on the op", () => {
    const grade = { gain: [1.02, 1, 0.98], black: 8.87, scale: 1.04 };
    const c = comp([
      videoLayer([
        {
          startMs: 0,
          endMs: 240,
          component: "video",
          props: { src: "head.mp4", layout: "full", sourceStartMs: 1_840_100, grade },
        },
        deck(240, 100_000),
      ]),
    ]);
    const a = evaluateFrame(c, 6, ctx).ops;
    expect(a).toHaveLength(1);
    expect(a[0].src).toBe("head.mp4");
    expect(a[0].srcTimeMs).toBeCloseTo(1_840_300, 3);
    expect(a[0].effects).toEqual([{ type: "grade", ...grade }]);
    const b = evaluateFrame(c, 7, ctx).ops; // 240 ms rounds to frame 7
    expect(b).toHaveLength(1);
    expect(b[0]).toMatchObject({ src: "deck.mp4", srcFrame: 7 });
  });
  it("a side split crops around the face; the change from full takes 15 frames", () => {
    const c = comp([
      videoLayer([
        deck(0, 1000, { faceBounds: face }),
        deck(1000, 100_000, { layout: { side: "right", widthFrac: 0.5 }, faceBounds: face }),
      ]),
    ]);
    const settled = evaluateFrame(c, 60, ctx).ops[0];
    expect(settled.dst).toEqual(rect(960, 0, 960, 1080));
    // faceObjectPosition: (0.5 − 0.5 × 0.5) / (1 − 0.5) = 50.0%
    expect(settled.crop).toEqual(rect(480, 0, 960, 1080));
    const mid = evaluateFrame(c, 30 + 5, ctx).ops[0] as DrawOp; // a third of the way: width 1 − 0.5/3
    expect(mid.dst.w).toBeCloseTo(1920 * (1 - 0.5 / 3), 2);
    expect(mid.dst.x + mid.dst.w).toBeCloseTo(1920, 6);
  });
  it("a push switch moves both shots together and blurs them as one group", () => {
    const c = comp([
      videoLayer([
        deck(0, 2000),
        {
          startMs: 2000,
          endMs: 100_000,
          component: "video",
          props: {
            src: "b.mp4",
            layout: "full",
            sourceStartMs: 5000,
            enter: { type: "push", durationMs: 400, dir: "left" },
          },
        },
      ]),
    ]);
    const ops = evaluateFrame(c, 60, ctx).ops; // the cut frame: half way
    expect(ops.map((o) => o.src)).toEqual(["deck.mp4", "b.mp4"]);
    expect(ops[0].dst.x).toBeCloseTo(-960, 3);
    expect(ops[1].dst.x).toBeCloseTo(960, 3);
    // the incoming shot started half the window early, from that much earlier in its source
    expect(ops[1].srcTimeMs).toBeCloseTo(5000, 3);
    const blurs = ops.map((o) => blurOf(o.effects)!);
    expect(blurs[0]).toMatchObject({ stage: "layer", group: "video:push", sigmaY: 0 });
    expect(blurs[0].sigmaX).toBeGreaterThan(10);
    expect(blurs[1]).toEqual(blurs[0]);
    expect(evaluateFrame(c, 53, ctx).ops).toHaveLength(1); // before the window
    expect(evaluateFrame(c, 66, ctx).ops.map((o) => o.src)).toEqual(["b.mp4"]); // after it
  });
});

describe("pip", () => {
  const pipLayer = (props: Record<string, unknown>, startMs = 0, endMs = 10_000): Layer => ({
    name: "pip-region",
    zIndex: 2.5,
    entries: [{ startMs, endMs, component: "pip", props: { src: "head.mp4", faceBounds: face, startMs: 0, ...props } }],
  });
  const region = (keys: { ms: number; box: ReturnType<typeof box> | null }[]) => ({
    pos: "region:host",
    regionKeys: keys,
    regionFromMs: 0,
  });

  it("in a deck region: the region's box, its elliptical corners and opacity, the face held in the crop", () => {
    const c = comp([
      videoLayer([deck(0, 100_000)]),
      pipLayer(region([{ ms: 0, box: box(0.74151, 0.74638, 0.20992, 0.21014, "6.3%", 0.5) }])),
    ]);
    const [under, pip] = evaluateFrame(c, 30, ctx).ops;
    expect(under.component).toBe("video");
    expect(pip.z).toBe(2.5);
    expect(pip.dst).toEqual(rect(1423.699, 806.09, 403, 227)); // left/top as fractions, size rounded
    expect(pip.cornerRadius).toEqual({ rx: 25.389, ry: 14.301 });
    expect(pip.opacity).toBe(0.5);
    // 16:9 into 403×227 (a shade taller than 16:9): cover is by height, a sliver comes off the sides at 50%
    const cw = (403 / ((227 * 16) / 9)) * 1920;
    expect(pip.crop.h).toBeCloseTo(1080, 2);
    expect(pip.crop.w).toBeCloseTo(cw, 2);
    expect(pip.crop.x).toBeCloseTo((1920 - cw) * 0.5, 2);
  });
  it("fit=frame: a window on the full-frame video; a box larger than the frame clips with its own corners", () => {
    const frameBox = (x: number, y: number, w: number, h: number) => ({ ...box(x, y, w, h, "50%"), fit: "frame" });
    const at = (b: ReturnType<typeof frameBox>) =>
      evaluateFrame(comp([pipLayer(region([{ ms: 0, box: b }]))]), 30, ctx).ops[0] as DrawOp;
    // inside the frame: the picture is the part of the full-frame video under the box, the corners are dst's
    const small = at(frameBox(0.25, 0.25, 0.5, 0.5));
    expect(small.dst).toEqual(rect(480, 270, 960, 540));
    expect(small.crop).toEqual(rect(480, 270, 960, 540));
    expect(small.cornerRadius).toEqual({ rx: 480, ry: 270 });
    expect(small.clip).toBeUndefined();
    // an iris opened past the frame: the whole frame shows, inside the box's ellipse
    const big = at(frameBox(-0.125, -0.5, 1.25, 2));
    expect(big.dst).toEqual(rect(0, 0, 1920, 1080));
    expect(big.crop).toEqual(rect(0, 0, 1920, 1080));
    expect(big.cornerRadius).toEqual({ rx: 0, ry: 0 });
    expect(big.clip).toEqual({ x: -240, y: -540, w: 2400, h: 2160, rx: 1200, ry: 1080 });
  });
  it("off screen while the slide shows no region", () => {
    const c = comp([
      pipLayer(
        region([
          { ms: 0, box: null },
          { ms: 1000, box: box(0, 0, 1, 1) },
        ]),
      ),
    ]);
    expect(evaluateFrame(c, 29, ctx).ops).toHaveLength(0);
    expect(evaluateFrame(c, 30, ctx).ops).toHaveLength(1);
  });
  it("a scale entrance grows from 85% about the region's centre and fades in", () => {
    const c = comp([
      pipLayer({ ...region([{ ms: 0, box: box(0, 0, 1, 1) }]), enter: { type: "scale", durationMs: 300 } }),
    ]);
    expect(evaluateFrame(c, 0, ctx).ops).toHaveLength(0); // opacity 0
    const p = pipPhaseAt(3, { type: "scale", durationMs: 300 }, undefined, 30, 300);
    const o = evaluateFrame(c, 3, ctx).ops[0];
    const s = 0.85 + 0.15 * p.t;
    expect(o.opacity).toBeCloseTo(p.opacity, 9);
    expect(o.dst.w).toBeCloseTo(1920 * s, 2);
    expect(o.dst.x).toBeCloseTo((1920 * (1 - s)) / 2, 2);
    expect(blurOf(o.effects)).toMatchObject({ stage: "layer" });
    expect(blurOf(evaluateFrame(c, 20, ctx).ops[0].effects)).toBeUndefined();
  });
  it("a moving region is motion-blurred by its edges' speed", () => {
    const keys = [0, 1, 2, 3, 4].map((i) => ({ ms: 1000 + (i * 1000) / 30, box: box(0.1 * i, 0, 1 - 0.1 * i, 1) }));
    const c = comp([pipLayer(region([{ ms: 0, box: box(0, 0, 1, 1) }, ...keys.slice(1)]))]);
    const o = evaluateFrame(c, 32, ctx).ops[0];
    // left edge moves 0.2 × 1920 over two frames, the right edge stays: (384 + 0) / 2 / 2 = 96 px a frame
    expect(blurOf(o.effects)).toEqual({ type: "blur", sigmaX: 6.93, sigmaY: 0, stage: "layer" });
    expect(o.dst.x).toBeCloseTo(384, 3);
  });
  it("a corner PiP: 21% wide, inside its 3px border, with the theme's shape; a seam punch tightens the crop", () => {
    const base = comp([pipLayer({ pos: "br", seamsMs: [5000] })], {
      theme: { ...theme, pipShape: "square", seamPunch: 0.12 },
    });
    const before = evaluateFrame(base, 30, ctx).ops[0];
    expect(before.dst).toEqual(rect(1920 - 0.0485 * 1920 - 403 + 3, 1080 - 0.0435 * 1080 - 403 + 3, 397, 397));
    expect(before.cornerRadius.rx).toBeCloseTo(403 * 0.12 - 3, 3);
    expect(before.border).toEqual({ width: 3, color: "rgba(255,255,255,0.15)" });
    expect(before.crop.h).toBeCloseTo(1080, 3);
    const after = evaluateFrame(base, 160, ctx).ops[0];
    expect(after.crop.h).toBeLessThan(before.crop.h * 0.9);
    expect(after.dst).toEqual(before.dst);
  });
});

describe("deck-over, order and audio", () => {
  const c = comp([
    {
      name: "deck-over",
      zIndex: 6,
      entries: [
        {
          startMs: 240,
          endMs: 100_000,
          component: "deck-over",
          props: { src: "over.webm", fromMs: 240, durMs: 99_760, fadeInMs: 0, fadeOutMs: 0 },
        },
      ],
    },
    {
      name: "audio",
      zIndex: -1,
      entries: [{ startMs: 0, endMs: 100_000, component: "audio", props: { src: "cut.wav", channels: 1 } }],
    },
    {
      name: "titles",
      zIndex: 9,
      entries: [{ startMs: 0, endMs: 1000, component: "title-card", props: { text: "x" } }],
    },
    videoLayer([deck(0, 100_000)]),
  ]);
  it("ops come out in z order, the over pass with alpha on its own frame", () => {
    const ops = evaluateFrame(c, 300, ctx).ops;
    expect(ops.map((o) => [o.component, o.z])).toEqual([
      ["video", 0],
      ["deck-over", 6],
    ]);
    expect(ops[1]).toMatchObject({ alpha: true, srcFrame: 300, dst: rect(0, 0, 1920, 1080), opacity: 1 });
    expect(evaluateFrame(c, 6, ctx).ops).toHaveLength(1); // the over pass starts on frame 7
  });
  it("audio is a track, with the mono level; the header names what is not drawn", () => {
    expect(audioTracks(c)).toEqual([
      { layer: "audio", src: "cut.wav", startMs: 0, endMs: 100_000, srcStartMs: 0, gain: Math.SQRT1_2, channels: 1 },
    ]);
    const h = drawListHeader(c, sources);
    expect(h).toMatchObject({
      width: 1920,
      height: 1080,
      fps: 30,
      renderScale: 1,
      background: "#121212",
      unsupported: { "title-card": 1 },
    });
  });
});

describe("the last frame of a composition that ends partway into it", () => {
  // 340 ms is 10.2 frames: the render has 11 (compositionFrames), the last one a fifth of a frame long
  const one = [deck(0, 340)];
  const cut = [deck(0, 200), deck(200, 340, { sourceStartMs: 9000 })];
  const empty = (entries: Layer["entries"], durationMs: number) => {
    const c = comp([videoLayer(entries)], { durationMs });
    const frames = Array.from({ length: compositionFrames(durationMs) }, (_, n) => n);
    return frames.filter((n) => !evaluateFrame(c, n, ctx).ops.length);
  };

  it("has the picture, whether the video is one run or several", () => {
    expect(compositionFrames(340)).toBe(11);
    expect(empty(one, 340)).toEqual([]);
    expect(empty(cut, 340)).toEqual([]);
  });
  it("still has none past a video that ends before the composition does", () => {
    expect(empty(cut, 400)).toEqual([10, 11]);
  });
  it("has the overlays that run to the end, a caption and a sound among them", () => {
    const layers = (c: Composition, n: number) => evaluateFrame(c, n, ctx).ops.map((o) => (o as DrawOp).layer);
    const pages = [{ startMs: 0, endMs: 340, tokens: [], longestWordText: "" }];
    const over = (endMs: number): Layer[] => [
      { name: "pip", zIndex: 2, entries: [{ startMs: 0, endMs, component: "pip", props: { src: "b.mp4" } }] },
      { name: "shot", zIndex: 3, entries: [{ startMs: 0, endMs, component: "shot", props: { src: "b.mp4" } }] },
      { name: "caption", zIndex: 4, entries: [{ startMs: 0, endMs, component: "caption", props: { pages } }] },
      { name: "audio", zIndex: 0, entries: [{ startMs: 0, endMs, component: "audio", props: { src: "cut.wav" } }] },
    ];
    const toEnd = comp([videoLayer(one), ...over(340)], { durationMs: 340 });
    expect(layers(toEnd, 9)).toEqual(["video", "pip", "shot", "caption"]);
    expect(layers(toEnd, 10)).toEqual(["video", "pip", "shot", "caption"]);
    expect(audioTracks(toEnd)[0].endMs).toBeCloseTo(366.667, 3); // 11 frames
    // one that ends any earlier keeps its rounded end
    const before = comp([videoLayer(one), ...over(339)], { durationMs: 340 });
    expect(layers(before, 9)).toEqual(["video", "pip", "shot", "caption"]);
    expect(layers(before, 10)).toEqual(["video"]);
    expect(audioTracks(before)[0].endMs).toBeCloseTo(333.333, 3);
  });

  it("leaves an exit where it was: over on the last frame, not a frame later", () => {
    // 1010 ms is 30.3 frames: 31 rendered; the exit is the 9 frames up to frame 30, as in a video of 1000 ms
    const fading = (durationMs: number) => {
      const props = { src: "b.mp4", exit: { type: "fade", durationMs: 300 } };
      const entries = [{ startMs: 0, endMs: durationMs, component: "pip", props }];
      const c = comp([{ name: "pip", zIndex: 2, entries }], { durationMs });
      return Array.from({ length: compositionFrames(durationMs) }, (_, n) =>
        evaluateFrame(c, n, ctx).ops.map((o) => (o as DrawOp).opacity),
      );
    };
    const held = fading(1010);
    expect(held).toHaveLength(31);
    expect(held.slice(0, 30)).toEqual(fading(1000));
    expect(held[29][0]).toBeGreaterThan(0);
    expect(held[30].filter((o) => o > 0)).toEqual([]);
  });
});
