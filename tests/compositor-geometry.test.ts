/**
 * The geometry lifted out of the React components into src/compositor/ (spring, transition, caption, stack, shot,
 * PiP motion, the full-frame camera), and the ops evaluate() makes from it for captions and the image stack. The
 * components import the same functions, so these numbers are the renderer's.
 */
import { describe, it, expect } from "vitest";
import { interpolate, measureSpring as remotionMeasureSpring, spring as remotionSpring } from "remotion";
import { SPRING } from "../src/planner/policy";
import { measureSpring, spring } from "../src/compositor/spring";
import { transitionAt } from "../src/compositor/transition";
import {
  BOX_HEIGHT,
  CAPTION_STYLES,
  captionColors,
  captionEntrance,
  captionPageWindow,
  captionPlacement,
  captionRegion,
  parseTextShadow,
  tokenState,
} from "../src/compositor/caption";
import {
  stackBackground,
  stackCardAt,
  stackCards,
  stackCardSize,
  stackOpacity,
  stackRevealFrame,
} from "../src/compositor/stack-geometry";
import { shotClock, shotFade, shotFocus, shotSlideX, shotZoomScale } from "../src/compositor/shot-geometry";
import {
  MOVE_S,
  pipCorner,
  pipMotionAt,
  pipObjectPosition,
  pipShapeRadius,
  pipSize,
  pipZoomFor,
  regionBlur,
  SCALE_FROM,
} from "../src/compositor/pip-geometry";
import { fullFrameCamera } from "../src/compositor/video-geometry";
import { evaluateFrame, sourcesIn } from "../src/compositor/evaluate";
import { entryFrames } from "../src/compositor/frames";
import type { Composition, Layer } from "../src/types/composition";
import type { CaptionOp, DrawOp, FillOp, Op, Sources } from "../src/compositor/types";

const FPS = 30;
const theme = {
  fg: "#fff",
  bg: "#121212",
  accent: "#A78BFA",
  secondary: "#000",
  primary: "#000",
  panelBg: "rgba(20, 30, 50, 0.92)",
  titleBg: "#000",
  titleText: "#fff",
  font: "Inter",
};
const comp = (layers: Layer[], extra: Partial<Composition> = {}): Composition => ({
  durationMs: 100_000,
  width: 1920,
  height: 1080,
  theme,
  layers,
  ...extra,
});
const pictures = (ops: Op[]): DrawOp[] => ops.filter((o): o is DrawOp => o.kind === undefined || o.kind === "picture");
const fills = (ops: Op[]): FillOp[] => ops.filter((o): o is FillOp => o.kind === "fill");
const captions = (ops: Op[]): CaptionOp[] => ops.filter((o): o is CaptionOp => o.kind === "caption");

describe("spring", () => {
  it("is Remotion's spring, for every config the renderer uses, with and without a duration", () => {
    const configs = [SPRING.captionPop, SPRING.panel, SPRING.pop, { damping: 12, stiffness: 180, mass: 0.7 }, {}];
    for (const config of configs) {
      expect(measureSpring(FPS, config)).toBe(remotionMeasureSpring({ fps: FPS, config }));
      for (const durationInFrames of [undefined, 5, 15]) {
        for (let frame = 0; frame <= 40; frame += 0.5) {
          expect(spring({ frame, fps: FPS, config, durationInFrames })).toBeCloseTo(
            remotionSpring({ frame, fps: FPS, config, durationInFrames }),
            12,
          );
        }
      }
    }
  });

  it("an underdamped spring overshoots; past its duration it is exactly 1", () => {
    const config = { damping: 12, stiffness: 180, mass: 0.7 };
    const peak = Math.max(
      ...Array.from({ length: 16 }, (_x, f) => spring({ frame: f, fps: FPS, config, durationInFrames: 15 })),
    );
    expect(peak).toBeGreaterThan(1);
    expect(spring({ frame: 16, fps: FPS, config, durationInFrames: 15 })).toBe(1);
    expect(spring({ frame: 0, fps: FPS, config, durationInFrames: 15 })).toBe(0);
  });
});

describe("transitionAt", () => {
  it("enters on the panel spring over 15 frames and fades out linearly into the last frames", () => {
    for (const frame of [0, 3, 14, 15, 16, 100, 110, 119]) {
      const t = transitionAt(frame, FPS, 4000, { exitFrames: 10, minFrames: 0 });
      expect(t.enter).toBeCloseTo(remotionSpring({ frame, fps: FPS, config: SPRING.panel, durationInFrames: 15 }), 12);
      const clamp = { extrapolateLeft: "clamp", extrapolateRight: "clamp" } as const;
      expect(t.exit).toBeCloseTo(interpolate(frame, [110, 120], [1, 0], clamp), 12);
    }
  });

  it("an overlay shorter than minFrames never fades out", () => {
    expect(transitionAt(19, FPS, 660).exit).toBe(1); // 20 frames < 30
    expect(transitionAt(59, FPS, 2000).exit).toBeCloseTo(1 / 15, 12);
  });
});

describe("caption geometry", () => {
  const pages = [
    { tokens: [], text: "a", startMs: 1000, endMs: 1900, longestWordText: "a" },
    { tokens: [], text: "b", startMs: 2000, endMs: 2700, longestWordText: "b" },
  ];

  it("a page is up from its start through the next page's start, both included; the last through its own end", () => {
    expect(captionPageWindow(pages, 0, 1000, FPS)).toEqual({ startFrame: 0, endFrame: 30 });
    expect(captionPageWindow(pages, 1, 1000, FPS)).toEqual({ startFrame: 30, endFrame: 51 });
  });

  it("the pop is SPRING.captionPop over 5 frames: scale 0.8 → 1, 50 px up; the fade takes 4 frames", () => {
    const at = (f: number) => remotionSpring({ frame: f, fps: FPS, config: SPRING.captionPop, durationInFrames: 5 });
    expect(captionEntrance("spring", 0, FPS)).toEqual({ opacity: 1, scale: 0.8, translateY: 50 });
    const mid = captionEntrance("spring", 2, FPS);
    expect(mid.scale).toBeCloseTo(0.8 + 0.2 * at(2), 12);
    expect(mid.translateY).toBeCloseTo(50 - 50 * at(2), 12);
    expect(captionEntrance("spring", 6, FPS)).toEqual({ opacity: 1, scale: 1, translateY: 0 });
    expect(captionEntrance("fade", 0, FPS).opacity).toBe(0);
    expect(captionEntrance("fade", 1, FPS).opacity).toBe(0.25);
    expect(captionEntrance("fade", 9, FPS)).toEqual({ opacity: 1, scale: 1, translateY: 0 });
  });

  it("colours: the theme's accent on the spoken word; a plate flips the type and replaces the stroke", () => {
    expect(captionColors("tiktok", undefined, "#A78BFA")).toEqual({
      base: "white",
      active: "#A78BFA",
      accent: "#A78BFA",
    });
    expect(captionColors("subtitle", "dark", "#A78BFA")).toEqual({
      base: "white",
      active: "#A78BFA",
      accent: "#A78BFA",
      plateBackground: "rgba(10, 10, 14, 0.8)",
    });
    const light = captionColors("subtitle", "light", "#c9b8ff");
    expect(light.base).toBe("#111");
    expect(light.active).toMatch(/^rgb\(/); // darkened until it reads on white
    expect(captionColors("clean", "light", "#A78BFA").active).toBe("#000");
    expect(captionColors("clean", undefined, "#A78BFA")).toEqual({
      base: "rgba(255, 255, 255, 0.6)",
      active: "white",
      accent: "#A78BFA",
    });
    expect(light.accent).toBe(light.active); // a keyword is darkened on a light plate as the spoken word is
  });

  it("placement: the style's place above the bottom edge, a box centred on y, or the slide's region", () => {
    const subtitle = CAPTION_STYLES.subtitle;
    const tiktok = CAPTION_STYLES.tiktok;
    // wide frame, subtitle: 70 px above the bottom edge, 70% wide, 56 px type
    expect(captionPlacement({ config: subtitle, width: 1920, height: 1080, box: null })).toEqual({
      box: { x: 0, y: 1080 - 70 - BOX_HEIGHT, w: 1920, h: BOX_HEIGHT },
      maxWidth: 1920 * 0.7,
      maxFontSize: 56,
    });
    // tiktok has no place of its own: 275 px up, 85% wide, type capped at 12% of the width
    expect(captionPlacement({ config: tiktok, width: 1080, height: 1920, box: null })).toEqual({
      box: { x: 0, y: 1920 - 275 - BOX_HEIGHT, w: 1080, h: BOX_HEIGHT },
      maxWidth: 1080 * 0.85,
      maxFontSize: 120,
    });
    expect(captionPlacement({ config: tiktok, width: 720, height: 1280, box: null }).box.y).toBe(
      1280 - Math.round(1280 * 0.12) - BOX_HEIGHT, // a narrow frame: 12% of the height up
    );
    expect(captionPlacement({ config: tiktok, width: 720, height: 1280, box: null }).maxFontSize).toBeCloseTo(86.4, 10);
    // y=, size=, width=
    expect(
      captionPlacement({ config: subtitle, width: 1080, height: 1920, box: null, y: 83, size: 58, widthPct: 80 }),
    ).toEqual({
      box: { x: 0, y: Math.round(1920 * 0.83) - 150, w: 1080, h: BOX_HEIGHT },
      maxWidth: 864,
      maxFontSize: 58,
    });
    // a region: centred in it, as wide as it, type no taller than two lines fit
    const region = { x: 0.1, y: 0.8, w: 0.8, h: 0.05, r: 0, o: 1 };
    const p = captionPlacement({
      config: subtitle,
      width: 1080,
      height: 1920,
      box: region,
      y: 83,
      size: 58,
      widthPct: 80,
    });
    expect(p.box).toEqual({ x: 108, y: Math.round(0.825 * 1920) - 150, w: 864, h: BOX_HEIGHT });
    expect(p.maxWidth).toBeCloseTo(864, 10);
    expect(p.maxFontSize).toBeCloseTo((0.05 * 1920) / (2 * 1.25), 10); // 38.4 < 58
  });

  it("a region holds the captions only while it is more there than not", () => {
    const box = { x: 0, y: 0, w: 1, h: 1, r: 0, o: 0.5 };
    expect(captionRegion(box)).toBeNull();
    expect(captionRegion({ ...box, o: 0.51 })).not.toBeNull();
    expect(captionRegion(null)).toBeNull();
  });

  it("a token is active from its start up to its end, past from its end", () => {
    const t = { text: "x", startMs: 100, endMs: 200 };
    expect([99, 100, 199, 200].map((ms) => tokenState(t, ms))).toEqual(["upcoming", "active", "active", "past"]);
    // a rewritten token of no length is past the moment it starts
    expect(tokenState({ text: "x", startMs: 100, endMs: 100 }, 100)).toBe("past");
  });

  it("parses a text-shadow", () => {
    expect(parseTextShadow("0 2px 8px rgba(0, 0, 0, 0.8)")).toEqual({
      dx: 0,
      dy: 2,
      blur: 8,
      color: "rgba(0, 0, 0, 0.8)",
    });
  });
});

describe("caption ops", () => {
  const tok = (text: string, startMs: number, endMs: number, extra: Record<string, unknown> = {}) => ({
    text,
    startMs,
    endMs,
    ...extra,
  });
  const pages = [
    {
      tokens: [
        tok("Deploy", 1000, 1300),
        tok("it", 1300, 1500, { emphasis: true }),
        tok("um", 1500, 1600, { displayText: "" }),
      ],
      text: "Deploy it",
      startMs: 1000,
      endMs: 1900,
      longestWordText: "Deploy",
    },
    {
      tokens: [
        tok("VRAM", 2000, 2400, { code: true }),
        tok("Pulumi", 2400, 2700, { badge: "media/logo.png", displayText: "Pulumi!" }),
      ],
      text: "VRAM Pulumi",
      startMs: 2000,
      endMs: 2700,
      longestWordText: "Pulumi!",
    },
  ];
  const layer = (props: Record<string, unknown>): Layer => ({
    name: "captions",
    zIndex: 7,
    entries: [
      { startMs: 1000, endMs: 2700, component: "caption", props: { pages, ...props } } as Layer["entries"][number],
    ],
  });
  const sources: Sources = { "media/logo.png": { width: 100, height: 100, fps: 0, frames: 1, still: true } };
  const at = (c: Composition, frame: number) => captions(evaluateFrame(c, frame, { sources }).ops);

  it("tiktok: everything a renderer needs to lay the page out and light the words", () => {
    const c = comp([layer({ style: "tiktok" })], { width: 1080, height: 1920 });
    const [op] = at(c, 30 + 10); // 10 frames into the entry: 1333 ms
    expect(op).toMatchObject({
      kind: "caption",
      z: 7,
      layer: "captions",
      component: "caption",
      entry: 0,
      page: 0,
      box: { x: 0, y: 1920 - 275 - 300, w: 1080, h: 300 },
      maxWidth: 918,
      maxFontSize: 120,
      longestWord: "Deploy",
      fontFamily: "Montserrat",
      fontWeight: 900,
      fontFile: "src/renderer/fonts/Montserrat-Black.ttf",
      fitFontWeight: 400,
      fitFontFile: "src/renderer/fonts/Montserrat-Regular.ttf",
      lineHeight: 1.2,
      strokeRatio: 0.18,
      opacity: 1,
      scale: 1,
      translateY: 0,
      entrance: "spring",
      pageFrame: 10,
      pageStartMs: 1000,
      pageEndMs: 2000,
      baseColor: "white",
      activeColor: "#A78BFA",
      transitionMs: 80,
    });
    expect(op.tMs).toBeCloseTo(1333.333, 2);
    expect(op.plate).toBeUndefined();
    expect(op.textShadow).toBeUndefined();
    // the hidden token is left out; the emphasised word is being spoken: accent, bumped, underlined
    expect(op.tokens).toEqual([
      { text: "Deploy", color: "white", state: "past", startMs: 1000, endMs: 1300 },
      {
        text: "it",
        color: "#A78BFA",
        state: "active",
        startMs: 1300,
        endMs: 1500,
        emphasis: true,
        scale: 1.08,
        underline: { color: "#A78BFA", shown: true },
      },
    ]);
  });

  it("an emphasised word's underline is there but not drawn before it is spoken, and stays once it has been", () => {
    const c = comp([layer({ style: "tiktok" })], { width: 1080, height: 1920 });
    expect(at(c, 30 + 3)[0].tokens[1]).toMatchObject({
      state: "upcoming",
      color: "white",
      underline: { shown: false },
    });
    expect(at(c, 30 + 3)[0].tokens[1].scale).toBeUndefined();
    expect(at(c, 30 + 20)[0].tokens[1]).toMatchObject({ state: "past", color: "white", underline: { shown: true } });
  });

  it("on the frame a page starts the one before is still up; the pop starts small and low", () => {
    const c = comp([layer({ style: "tiktok" })], { width: 1080, height: 1920 });
    const ops = at(c, 30 + 30);
    expect(ops.map((o) => o.page)).toEqual([0, 1]);
    expect(ops[1]).toMatchObject({ opacity: 1, scale: 0.8, translateY: 50, pageFrame: 0 });
    expect(ops[1].tokens).toMatchObject([
      { text: "VRAM", code: true, state: "active" },
      { text: "Pulumi!", badge: "media/logo.png", state: "upcoming" },
    ]);
    expect(at(c, 30 + 31).map((o) => o.page)).toEqual([1]);
    // the last page shows through its own end frame, while the entry is mounted
    expect(at(c, 30 + 50).map((o) => o.page)).toEqual([1]);
    expect(at(c, 30 + 51)).toEqual([]);
  });

  it("subtitle with a plate in a region: the fade entrance, no stroke, the plate's colour, the region's box", () => {
    const regionKeys = [
      { ms: 0, box: null },
      { ms: 1500, box: { x: 0.1, y: 0.8, w: 0.8, h: 0.1, r: 0, o: 1 } },
    ];
    const c = comp(
      [layer({ style: "subtitle", y: 83, size: 58, width: 80, plate: "dark", regionKeys, regionFromMs: 1000 })],
      {
        width: 1080,
        height: 1920,
      },
    );
    // frame 0 of the page: opacity 0, nothing to draw
    expect(at(c, 30)).toEqual([]);
    const before = at(c, 30 + 2)[0];
    expect(before).toMatchObject({
      opacity: 0.5,
      entrance: "fade",
      box: { x: 0, y: Math.round(1920 * 0.83) - 150, w: 1080, h: 300 },
      maxWidth: 864,
      maxFontSize: 58,
      plate: { color: "rgba(10, 10, 14, 0.8)" },
      fontWeight: 700,
      fontFile: "src/renderer/fonts/Montserrat-Bold.ttf",
      transitionMs: 100,
    });
    expect(before.strokeRatio).toBeUndefined();
    // once the slide shows the region (1500 ms = frame 15 of the entry) the captions sit in it
    expect(at(c, 30 + 15)[0]).toMatchObject({
      box: { x: 108, y: Math.round(0.85 * 1920) - 150, w: 864, h: 300 },
      maxWidth: 864,
      maxFontSize: 58, // two lines of 58 px fit in 192 px
    });
  });

  it("a page that starts as a slide crossfade moves the captions' region starts in the new region", () => {
    // the slide's fade puts its captions region (B, mid-frame) over the old one (A, low) 100 ms into the page: the
    // page used to fade in at A and jump to B, so it showed in both places
    const A = { x: 0.04, y: 0.71, w: 0.92, h: 0.075, r: 0, o: 1 };
    const B = { x: 0.04, y: 0.435, w: 0.92, h: 0.065, r: 0, o: 1 };
    const regionKeys = [
      { ms: 0, box: A },
      { ms: 1100, box: B },
    ];
    const c = comp([layer({ style: "subtitle", plate: "dark", regionKeys, regionFromMs: 1000 })], {
      width: 1080,
      height: 1920,
    });
    const inB = Math.round((B.y + B.h / 2) * 1920) - 150;
    for (const f of [1, 2, 3, 10]) expect(at(c, 30 + f)[0].box.y).toBe(inB);
  });

  it("clean: a text shadow, the dimmed base colour", () => {
    const c = comp([layer({ style: "clean" })]);
    expect(at(c, 30 + 10)[0]).toMatchObject({
      textShadow: { dx: 0, dy: 2, blur: 8, color: "rgba(0, 0, 0, 0.8)" },
      baseColor: "rgba(255, 255, 255, 0.6)",
      activeColor: "white",
      fontWeight: 600,
      box: { x: 0, y: 1080 - 275 - 300, w: 1920, h: 300 },
      maxWidth: 1920 * 0.85,
      maxFontSize: 100,
    });
  });

  it("a badge is one of the composition's stills", () => {
    const c = comp([layer({ style: "tiktok" })]);
    expect(sourcesIn(c).stills).toEqual(["media/logo.png"]);
    expect(sourcesIn(c).video).toEqual(["media/logo.png"]);
  });
});

describe("image stack geometry", () => {
  it("cards are dealt evenly across the duration, 16:9 at 78% of the narrower side", () => {
    expect([0, 1, 6].map((i) => stackRevealFrame(i, 7, 4000, FPS))).toEqual([0, 17, 103]);
    expect(stackRevealFrame(0, 1, 4000, FPS)).toBe(0);
    expect(stackCardSize(1080, 1920)).toEqual({ cardW: 842.4, cardH: 842.4 * (9 / 16) });
    const wide = stackCardSize(1920, 1080);
    expect(wide.cardW).toBeCloseTo(1080 * 0.78 * (16 / 9), 10);
    expect(wide.cardH).toBeCloseTo(1080 * 0.78, 10);
  });

  it("the layout is seeded: the same pile every render, alternating sides and cascading down", () => {
    const cards = stackCards(7);
    expect(cards).toEqual(stackCards(7));
    expect(stackCards(3)).toEqual(cards.slice(0, 3));
    cards.forEach((c, i) => {
      expect(Math.abs(c.rotation)).toBeLessThanOrEqual(8);
      expect(c.offsetX - (i % 2 === 0 ? -40 : 40)).toBeGreaterThanOrEqual(-60);
      expect(c.offsetX - (i % 2 === 0 ? -40 : 40)).toBeLessThanOrEqual(60);
      expect(c.offsetY - i * 20).toBeGreaterThanOrEqual(-40);
      expect(c.offsetY - i * 20).toBeLessThanOrEqual(40);
    });
    // mulberry32(7): pinned, so a change to the generator shows
    expect(cards[0].rotation).toBeCloseTo(-7.8127, 3);
  });

  it("a card pops in on a spring: 0.85 → 1, 80 px up, and is not there before its turn", () => {
    const card = { rotation: 3, offsetX: 10, offsetY: 20 };
    expect(stackCardAt(1, card, 7, 16, 4000, FPS)).toBeNull();
    const first = stackCardAt(1, card, 7, 17, 4000, FPS)!;
    expect(first).toMatchObject({ x: 10, y: 100, rotate: 3, scale: 0.85, entrance: 0 });
    expect(first.shadowAlpha).toBeCloseTo(0.48, 12);
    const e = remotionSpring({
      frame: 5,
      fps: FPS,
      config: { damping: 12, stiffness: 180, mass: 0.7 },
      durationInFrames: 15,
    });
    const mid = stackCardAt(1, card, 7, 22, 4000, FPS)!;
    expect(mid.entrance).toBeCloseTo(e, 12);
    expect(mid.scale).toBeCloseTo(0.85 + 0.15 * e, 12);
    expect(mid.y).toBeCloseTo(20 + (1 - e) * 80, 12);
    expect(stackCardAt(1, card, 7, 60, 4000, FPS)).toMatchObject({ y: 20, scale: 1, entrance: 1 });
  });

  it("the stack fades in on the panel spring and out over its last 10 frames; its backdrop is the panel, opaque", () => {
    expect(stackOpacity(0, 4000, FPS)).toBe(0);
    expect(stackOpacity(60, 4000, FPS)).toBe(1);
    expect(stackOpacity(115, 4000, FPS)).toBeCloseTo(0.5, 12);
    expect(stackBackground(undefined, "rgba(20, 30, 50, 0.92)")).toBe("rgba(20, 30, 50, 1)");
    expect(stackBackground("blur", "rgba(20, 30, 50, 0.92)")).toBe("rgba(0, 0, 0, 0.3)");
    expect(stackBackground("none", "rgba(20, 30, 50, 0.92)")).toBeNull();
  });
});

describe("image stack ops", () => {
  const images = ["a.jpg", "b.jpg", "c.jpg"];
  const sources: Sources = {
    "a.jpg": { width: 1280, height: 720, fps: 0, frames: 1, still: true },
    "b.jpg": { width: 1280, height: 720, fps: 0, frames: 1, still: true },
    "c.jpg": { width: 800, height: 800, fps: 0, frames: 1, still: true },
  };
  const c = comp(
    [
      {
        name: "stack",
        zIndex: 3,
        entries: [{ startMs: 1000, endMs: 5000, component: "stack", props: { images, durationMs: 4000 } }],
      },
    ],
    { width: 1080, height: 1920 },
  );
  const at = (frame: number) => evaluateFrame(c, 30 + frame, { sources }).ops;

  it("at rest: the backdrop, then per card its fill under the border, the padding box with the ring, the picture", () => {
    const ops = at(100);
    expect(ops.map((o) => o.kind ?? "picture")).toEqual([
      "fill",
      "fill",
      "fill",
      "picture",
      "fill",
      "fill",
      "picture",
      "fill",
      "fill",
      "picture",
    ]);
    const [backdrop, under, ring] = fills(ops);
    expect(backdrop).toMatchObject({ dst: { x: 0, y: 0, w: 1080, h: 1920 }, color: "rgba(20, 30, 50, 1)", opacity: 1 });
    expect(backdrop.layers).toEqual([{ id: "stack:0:stack", opacity: 1 }]);
    const card = stackCards(3)[0];
    const { cardW, cardH } = stackCardSize(1080, 1920);
    // the card: centred in the frame, moved by its offset, turned about its own centre
    expect(under.dst.x).toBeCloseTo(540 + card.offsetX - cardW / 2, 2);
    expect(under.dst.y).toBeCloseTo(960 + card.offsetY - cardH / 2, 2);
    expect(under.dst.w).toBeCloseTo(cardW, 2);
    expect(under).toMatchObject({
      color: "#111",
      cornerRadius: { rx: 16, ry: 16 },
      shadow: { dx: 0, dy: 12, blur: 50, color: "rgba(0, 0, 0, 0.4)" },
    });
    expect(under.rotation).toBeCloseTo(card.rotation, 3);
    expect(under.layers).toEqual([
      { id: "stack:0:stack", opacity: 1 },
      { id: "stack:0:card0", opacity: 1 },
    ]);
    // the padding box, 3 px in, with the translucent ring around it
    expect(ring.dst.x).toBeCloseTo(under.dst.x + 3, 2);
    expect(ring.dst.w).toBeCloseTo(cardW - 6, 2);
    expect(ring).toMatchObject({
      cornerRadius: { rx: 13, ry: 13 },
      border: { width: 3, color: "rgba(255, 255, 255, 0.1)" },
    });
    // the picture: contained in the padding box, clipped to its corners, turned with the card
    const [pic, , square] = pictures(ops);
    expect(pic).toMatchObject({
      src: "a.jpg",
      still: true,
      srcFrame: 0,
      srcTimeMs: 0,
      crop: { x: 0, y: 0, w: 1280, h: 720 },
    });
    expect(pic.rotation).toBeCloseTo(card.rotation, 3);
    expect(pic.clip).toMatchObject({ rx: 13, ry: 13 });
    expect(pic.clip!.x).toBeCloseTo(ring.dst.x, 2);
    // 16:9 in a box a little wider than 16:9: full height, centred
    expect(pic.dst.h).toBeCloseTo(cardH - 6, 2);
    expect(pic.dst.x + pic.dst.w / 2).toBeCloseTo(under.dst.x + under.dst.w / 2, 2);
    // a square picture is pillarboxed on the card's fill
    expect(square.dst.w).toBeCloseTo(cardH - 6, 2);
    expect(square.dst.h).toBeCloseTo(cardH - 6, 2);
  });

  it("the entrance: the stack's and the card's opacity as layers, the card small and low", () => {
    const ops = at(5);
    const under = fills(ops)[1];
    const whole = stackOpacity(5, 4000, FPS);
    const e = remotionSpring({
      frame: 5,
      fps: FPS,
      config: { damping: 12, stiffness: 180, mass: 0.7 },
      durationInFrames: 15,
    });
    expect(under.layers![0].opacity).toBeCloseTo(whole, 5);
    expect(under.layers![1].opacity).toBeCloseTo(Math.min(1, e), 5);
    expect(under.opacity).toBe(1);
    const { cardW } = stackCardSize(1080, 1920);
    expect(under.dst.w).toBeCloseTo(cardW * (0.85 + 0.15 * e), 2);
    expect(under.cornerRadius.rx).toBeCloseTo(16 * (0.85 + 0.15 * e), 2);
    // only the first card is dealt
    expect(pictures(ops).map((o) => o.src)).toEqual(["a.jpg"]);
    // frame 0: the stack's opacity is 0, nothing is drawn
    expect(at(0)).toEqual([]);
  });

  it("the stack's pictures are stills in the composition's sources", () => {
    expect(sourcesIn(c).stills).toEqual(images);
  });
});

describe("shot geometry", () => {
  it("focus: the shot's own, then each cue's from its word on, sliding over 700 ms", () => {
    expect(shotFocus({}, 0)).toBeUndefined();
    expect(shotFocus({ focus: "26% 50%" }, 500)).toBe("26% 50%");
    const props = { focus: "0% 50%", focusKeys: [{ atMs: 900, focus: "80% 50%" }] };
    expect(shotFocus(props, 900)).toBe("0.00% 50.00%");
    expect(shotFocus(props, 900 + 350)).toBe("40.00% 50.00%"); // half way through a cubic in-out
    expect(shotFocus(props, 900 + 700)).toBe("80.00% 50.00%");
    expect(shotFocus({ focusKeys: [{ atMs: 0, focus: "80% 20%" }] }, 5000)).toBe("80.00% 20.00%"); // from the middle
  });

  it("clock: 1x from the start; frozen frames when a sync point holds it; held on the last whole frame; looped", () => {
    expect(shotClock({}, 30, FPS)).toEqual({ msIn: 1000, srcMs: 1000, mode: "play" });
    // one sync point at the start, the clip's length known: the clip from 11.2 s, as freeze frames
    const sync = { sync: [{ atMs: 0, srcMs: 11200 }], srcDurationMs: 60000 };
    expect(shotClock(sync, 30, FPS)).toMatchObject({ srcMs: 12200, mode: "freeze", freezeFrame: 366 });
    // without a length it is a live shot: trimmed, moved on by the lip-sync shift as part of a frame
    expect(shotClock({ sync: [{ atMs: 0, srcMs: 11200 }] }, 30, FPS)).toMatchObject({ mode: "trim", trimBefore: 336 });
    expect(shotClock({ sync: [{ atMs: 0, srcMs: 11200 }], pictureShiftMs: 20 }, 0, FPS).trimBefore).toBeCloseTo(
      335 + 0.6 + 0.6 - 0.2,
      0,
    );
    // past the clip's end: its last whole frame
    const held = shotClock({ srcDurationMs: 2000 }, 90, FPS);
    expect(held.srcMs).toBeCloseTo(2000 - 1000 / 30, 10);
    expect(held).toMatchObject({ mode: "freeze", freezeFrame: 59 });
    // loop: starts over at the end; the first pass plays
    expect(shotClock({ srcDurationMs: 2000, loop: true }, 30, FPS).mode).toBe("play");
    const looped = shotClock({ srcDurationMs: 2000, loop: true }, 90, FPS);
    expect(looped.srcMs).toBeCloseTo(3000 % (2000 - 1000 / 30), 10);
    expect(looped.mode).toBe("freeze");
  });

  it("push-in on the clip's clock over 900 ms; the crossfade's settle; the slide", () => {
    expect(shotZoomScale({}, 1000)).toBeUndefined();
    expect(shotZoomScale({ zoom: 1.8, zoomAtMs: 2000 }, 2000)).toBe(1);
    expect(shotZoomScale({ zoom: 1.8, zoomAtMs: 2000 }, 2450)).toBeCloseTo(1.4, 12);
    expect(shotZoomScale({ zoom: 1.8, zoomAtMs: 2000 }, 9000)).toBe(1.8);
    expect(shotFade({}, 0)).toEqual({ opacity: 1, settle: undefined });
    expect(shotFade({ fadeInMs: 400 }, 0)).toEqual({ opacity: 0, settle: 1.03 });
    expect(shotFade({ fadeInMs: 400 }, 200).opacity).toBeCloseTo(0.875, 12);
    expect(shotFade({ fadeInMs: 400 }, 200).settle).toBeCloseTo(1.03 - 0.03 * 0.875, 12);
    expect(shotFade({ fadeInMs: 400 }, 400)).toEqual({ opacity: 1, settle: 1 });
    expect(shotSlideX({}, 100)).toBe(0);
    expect(shotSlideX({ slideInMs: 400 }, 0)).toBe(100);
    expect(shotSlideX({ slideInMs: 400 }, 200)).toBe(50);
    expect(shotSlideX({ slideInMs: 400 }, 400)).toBe(0);
    expect(shotSlideX({ slideOutAtMs: 1000, slideOutMs: 400 }, 900)).toBe(-0);
    expect(shotSlideX({ slideOutAtMs: 1000, slideOutMs: 400 }, 1200)).toBe(-50);
    expect(shotSlideX({ slideOutAtMs: 1000, slideOutMs: 400 }, 2000)).toBe(-100);
  });

  it("a freeze frame past the composition's last frame is clamped to it, as Remotion's timeline is", () => {
    const sources: Sources = { "clip.mp4": { width: 1920, height: 1080, fps: 30 } };
    const shot = (startMs: number): Layer => ({
      name: "shot",
      zIndex: 2,
      entries: [
        {
          startMs,
          endMs: 10_000,
          component: "shot",
          props: { src: "clip.mp4", sync: [{ atMs: 0, srcMs: 20_000 }], srcDurationMs: 60_000 },
        },
      ],
    });
    // 10 s composition = 300 frames; the shot starts at frame 240 and wants clip frame 600 + its own
    const c = comp([shot(8000)], { durationMs: 10_000 });
    const [op] = pictures(evaluateFrame(c, 250, { sources }).ops);
    // frozen at min(610, 299 − 240) = 59
    expect(op.srcTimeMs).toBeCloseTo((59 / 30) * 1000, 2);
    // a long composition leaves it alone
    const [free] = pictures(evaluateFrame(comp([shot(8000)]), 250, { sources }).ops);
    expect(free.srcTimeMs).toBeCloseTo((610 / 30) * 1000, 2);
  });
});

describe("PiP geometry", () => {
  const base = {
    fps: FPS,
    durationInFrames: 90,
    enter: undefined,
    exit: undefined,
    pos: "br",
    moveFrom: undefined,
    pipW: 403,
    pipH: 403,
    outW: 1920,
    outH: 1080,
    region: null,
  };

  it("size, corners and framing", () => {
    expect(pipSize(null, "wide", 1920, 1080)).toEqual({ pipW: 403, pipH: 227 });
    expect(pipSize(null, "circle", 1920, 1080)).toEqual({ pipW: 403, pipH: 403 });
    expect(pipSize({ w: 0.3334, h: 0.5 }, "circle", 1920, 1080)).toEqual({ pipW: 640, pipH: 540 });
    expect(["wide", "square", "circle"].map((s) => pipShapeRadius(s as "wide"))).toEqual(["6.3%", "12%", "50%"]);
    expect(pipObjectPosition(undefined)).toBe("center 20%");
    expect(pipObjectPosition({ x: 0.38, y: 0.26, width: 0.24, height: 0.42 })).toBe("50.0% 47.0%");
    // the theme's zoom is for a PiP-sized camera: all of it at 21% of the width, none at full frame
    expect(pipZoomFor(1.3, null)).toBe(1.3);
    expect(pipZoomFor(1.3, { w: 0.21 })).toBeCloseTo(1.3, 12);
    expect(pipZoomFor(1.3, { w: 1 })).toBe(1);
    expect(pipZoomFor(1.3, { w: 0.605 })).toBeCloseTo(1.15, 12);
    expect(regionBlur(0.005, 1920, 400, 300)).toEqual({ px: 9.6, scale: 1 + 38.4 / 300 });
  });

  it("still: no opacity, no scale, no velocity", () => {
    expect(pipMotionAt({ ...base, frame: 30 })).toEqual({
      scale: 1,
      origin: { x: 0.5, y: 0.5 },
      slideX: 0,
      glide: null,
      velocity: { dx: 0, dy: 0 },
      blur: true,
    });
  });

  it("scale entrance: grows from 0.85 about its corner (its centre, in a region), fading up, its free corner moving", () => {
    const enter = { type: "scale" as const, durationMs: 300 };
    const m = pipMotionAt({ ...base, enter, frame: 3 });
    const t = 1 - (1 - 3 / 9) ** 3;
    expect(m.scale).toBeCloseTo(SCALE_FROM + (1 - SCALE_FROM) * t, 12);
    expect(m.opacity).toBeCloseTo(t, 12);
    expect(m.origin).toEqual({ x: 1, y: 1 });
    expect(pipMotionAt({ ...base, enter, frame: 3, pos: "tl" }).origin).toEqual({ x: 0, y: 0 });
    expect(m.velocity.dx).toBeGreaterThan(0);
    expect(m.velocity.dx).toBeCloseTo(m.velocity.dy, 12); // a square box
    const box = { x: 0.1, y: 0.1, w: 0.2, h: 0.4 };
    expect(
      pipMotionAt({ ...base, enter, frame: 3, pos: "region:host", region: { box, prev: box, next: box } }).origin,
    ).toEqual({ x: 0.5, y: 0.5 });
    // arrived: untouched
    expect(pipMotionAt({ ...base, enter, frame: 9 }).opacity).toBeUndefined();
    expect(pipMotionAt({ ...base, enter: { ...enter, blur: false }, frame: 3 }).blur).toBe(false);
  });

  it("exit: the same, backwards into the last frames", () => {
    const exit = { type: "scale" as const, durationMs: 300 };
    const m = pipMotionAt({ ...base, exit, frame: 87 });
    const t = 1 - (6 / 9) ** 3;
    expect(m.opacity).toBeCloseTo(t, 12);
    expect(m.scale).toBeCloseTo(SCALE_FROM + (1 - SCALE_FROM) * t, 12);
  });

  it("slide: in from its own side edge, just past the frame", () => {
    const enter = { type: "slide" as const, durationMs: 300 };
    expect(pipMotionAt({ ...base, enter, frame: 0 }).slideX).toBeCloseTo(403 * 1.35, 10);
    expect(pipMotionAt({ ...base, enter, frame: 0, pos: "bl" }).slideX).toBeCloseTo(-403 * 1.35, 10);
    expect(pipMotionAt({ ...base, enter, frame: 0 }).opacity).toBeUndefined();
    expect(pipMotionAt({ ...base, enter, frame: 3 }).velocity.dy).toBe(0);
  });

  it("a corner change glides from the old corner over MOVE_S, eased, and blurs by its average speed × 1.5", () => {
    const from = pipCorner("bl", 1920, 1080, 403, 403);
    const to = pipCorner("br", 1920, 1080, 403, 403);
    const start = pipMotionAt({ ...base, moveFrom: "bl", frame: 0 });
    expect(start.glide).toEqual({ x: from.x - to.x, y: 0 });
    const frames = Math.round(MOVE_S * FPS);
    expect(start.velocity.dx).toBeCloseTo(((to.x - from.x) / frames) * 1.5, 10);
    const mid = pipMotionAt({ ...base, moveFrom: "bl", frame: 7 });
    expect(Math.abs(mid.glide!.x)).toBeLessThan(Math.abs(start.glide!.x));
    expect(pipMotionAt({ ...base, moveFrom: "bl", frame: frames }).glide).toBeNull();
    expect(pipMotionAt({ ...base, moveFrom: "br", frame: 0 }).glide).toBeNull(); // the same corner
    // a region's box moves with its slide instead
    const box = { x: 0.1, y: 0.1, w: 0.2, h: 0.4 };
    expect(
      pipMotionAt({ ...base, moveFrom: "bl", frame: 0, pos: "region:host", region: { box, prev: box, next: box } })
        .glide,
    ).toBeNull();
  });

  it("a region moving or reshaping: the mean speed of its two edges along each axis", () => {
    const box = { x: 0.2, y: 0.1, w: 0.4, h: 0.5 };
    const prev = { x: 0.1, y: 0.1, w: 0.5, h: 0.5 }; // the left edge moves 0.1 a frame, the right edge stays
    const next = { x: 0.3, y: 0.1, w: 0.3, h: 0.5 };
    const m = pipMotionAt({ ...base, frame: 30, pos: "region:host", region: { box, prev, next } });
    // over two frames the left edge moves 0.2 and the right 0: (0.2 + 0) / 2 / 2 per frame
    expect(m.velocity.dx).toBeCloseTo(0.05 * 1920, 8);
    expect(m.velocity.dy).toBe(0);
  });
});

describe("full-frame camera", () => {
  it("the directive's zoom about its origin, the default origin a little above the middle", () => {
    expect(fullFrameCamera({}, 0, undefined)).toEqual({ scale: 1, originX: 50, originY: 40 });
    expect(fullFrameCamera({ camera: { preset: "static", zoom: 1.25, origin: "57% 43%" } }, 0, undefined)).toEqual({
      scale: 1.25,
      originX: 57,
      originY: 43,
    });
    expect(fullFrameCamera({ camera: { preset: "static", origin: "center" } }, 0, undefined)).toMatchObject({
      originX: 50,
      originY: 40,
    });
  });

  it("the script's zoom, times the seam punch; it yields to the camera's region while that is on screen", () => {
    const zoomSegments = [{ type: "jump", startMs: 0, endMs: 10_000, amount: 0.2 }];
    expect(fullFrameCamera({ zoomSegments }, 1000, undefined).scale).toBeCloseTo(1.2, 12);
    expect(fullFrameCamera({ zoomSegments, seamsMs: [500] }, 1000, 0.12).scale).toBeCloseTo(1.2 * 1.12, 12);
    expect(fullFrameCamera({ zoomSegments, seamsMs: [500, 900] }, 1000, 0.12).scale).toBeCloseTo(1.2, 12);
    const pipRegionKeys = [
      { ms: 0, box: { x: 0, y: 0, w: 0.3, h: 0.3, r: 0, o: 1 } },
      { ms: 2000, box: null },
    ];
    expect(fullFrameCamera({ zoomSegments, pipRegionKeys }, 1000, undefined).scale).toBe(1);
    expect(fullFrameCamera({ zoomSegments, pipRegionKeys }, 3000, undefined).scale).toBeCloseTo(1.2, 12);
  });

  it("a recording wider than the frame is held on the face", () => {
    const faceBounds = { x: 0.6, y: 0.2, width: 0.2, height: 0.4 };
    // face centre 0.7 in a 0.3165-wide window: (0.7 − 0.5 × 0.3165) / (1 − 0.3165)
    expect(fullFrameCamera({ coverFrac: 0.3165, faceBounds }, 0, undefined).objectPosition).toBe("79.3% 50%");
    expect(fullFrameCamera({ faceBounds }, 0, undefined).objectPosition).toBeUndefined();
  });
});

describe("the frames an entry is on (every engine's, entryFrames)", () => {
  const on = (startMs: number, endMs: number, durationMs: number) => entryFrames({ startMs, endMs }, durationMs, FPS);
  it("carries one that reaches the composition's end onto its last frame, and keeps its length", () => {
    expect(on(100, 340, 340)).toEqual({ startFrame: 3, endFrame: 11, lengthFrames: 7 });
    expect(on(100, 339, 340)).toEqual({ startFrame: 3, endFrame: 10, lengthFrames: 7 });
    expect(on(100, 900, 340)).toEqual({ startFrame: 3, endFrame: 27, lengthFrames: 24 });
  });
  it("changes nothing where the composition's end rounds up, or is a whole frame", () => {
    expect(on(0, 33066, 33066)).toEqual({ startFrame: 0, endFrame: 992, lengthFrames: 992 });
    expect(on(0, 1000, 1000)).toEqual({ startFrame: 0, endFrame: 30, lengthFrames: 30 });
  });
  it("gives an entry too short for a frame none, at the end too", () => {
    expect(on(330, 340, 340)).toBeNull();
    expect(on(100, 110, 340)).toBeNull();
  });
});
