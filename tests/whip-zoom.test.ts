/**
 * Whip and zoom switches (docs/transitions.md § Whip and zoom): notation → the planner's switch enter → the
 * draw list's smear (src/compositor/whip.ts, evaluate.ts), and caption keywords (`*word*`, keywords=).
 */
import { describe, it, expect } from "vitest";
import { parseSwitchAnim, parseSwitchSpec, VERB_REGISTRY, WHIP_DEFAULT_MS } from "../src/verb-registry";
import { buildDirectiveIndex } from "../src/planner/directives";
import { resolveSwitchEnter } from "../src/planner/video";
import { evaluateFrame } from "../src/compositor/evaluate";
import {
  flashShape,
  incomingOpacity,
  smearBell,
  smearEffect,
  smearPlace,
  smearProgress,
  smearStrength,
} from "../src/compositor/whip";
import { planSwitches, type SwitchPhase } from "../src/renderer/switch-runs";
import { isKeyword, keywordScale, KEYWORD_POP } from "../src/compositor/caption";
import { parse } from "../src/compiler/parse";
import { keywordStars, resolve, type TranscriptCaption } from "../src/compiler/resolve";
import type { Composition, Layer } from "../src/types/composition";
import type { CaptionOp, DrawOp, Sources } from "../src/compositor/types";
import type { CaptionPage, Token } from "../src/types/timeline";

describe("whip and zoom notation", () => {
  it("parses `> switch whip|zoom` with their own default lengths and flash=", () => {
    expect(parseSwitchSpec("whip")).toEqual({ type: "whip", durationMs: WHIP_DEFAULT_MS });
    expect(parseSwitchSpec("zoom 320 flash=0.5")).toEqual({ type: "zoom", durationMs: 320, flash: 0.5 });
    expect(parseSwitchSpec("whip flash=off")).toEqual({ type: "whip", durationMs: WHIP_DEFAULT_MS, flash: 0 });
    expect(() => parseSwitchSpec("whip flash=2")).toThrow(/0..1/);
  });

  it("parses anim=whip-<dir> and anim=zoom; zoom takes no direction", () => {
    expect(parseSwitchAnim("whip-up:240")).toEqual({ type: "whip", dir: "up", durationMs: 240 });
    expect(parseSwitchAnim("zoom")).toEqual({ type: "zoom" });
    expect(() => parseSwitchAnim("zoom-left")).toThrow(/zoom takes no direction/);
  });

  it("a bare whip picks its direction as a push does; anim= under a standing fade takes the whip's own length", () => {
    const at = { phraseIdx: 0, wordIdx: 0 };
    const sw = { ...VERB_REGISTRY.switch.toAction(at, { _target: "fade 500", flash: "0.4" }), startMs: 0, endMs: 9e9 };
    const act = (startMs: number, anim: string) => ({
      ...VERB_REGISTRY.active.toAction(at, { _target: "b", anim }),
      startMs,
      endMs: 9e9,
    });
    const idx = buildDirectiveIndex([sw, act(1000, "whip")] as never, 10_000);
    expect(resolveSwitchEnter(idx, 1000, false)).toEqual({
      type: "whip",
      durationMs: WHIP_DEFAULT_MS,
      dir: "left",
      flash: 0.4,
    });
    expect(resolveSwitchEnter(idx, 1000, true)?.dir).toBe("right");
    const zoom = buildDirectiveIndex([sw, act(1000, "zoom:400")] as never, 10_000);
    expect(resolveSwitchEnter(zoom, 1000, false)).toEqual({ type: "zoom", durationMs: 400, flash: 0.4 });
  });
});

describe("whip geometry", () => {
  const phase: SwitchPhase = { type: "whip", dir: "left", cutFrame: 100, halfFrames: 4 };

  it("samples the window at frame centres, smears hardest at the cut and flashes early", () => {
    expect(smearProgress(phase, 96)).toBeCloseTo(1 / 16, 6);
    expect(smearProgress(phase, 103)).toBeCloseTo(15 / 16, 6);
    expect(smearBell(smearProgress(phase, 96))).toBeGreaterThan(0.3); // strong from the first frame
    expect(smearBell(0.5)).toBe(1);
    const flash = [96, 97, 98, 99, 100, 101, 102, 103].map((f) => flashShape(smearProgress(phase, f)));
    expect(flash.indexOf(Math.max(...flash))).toBe(1); // the second frame, as the reference's
    expect(flash[7]).toBeLessThan(0.1);
  });

  it("the outgoing shot slides out in its direction; the incoming one arrives from behind and fades in at the cut", () => {
    expect(smearPlace(phase, 99, "outgoing").dx).toBeLessThan(0);
    expect(smearPlace(phase, 100, "incoming").dx).toBeGreaterThan(0);
    expect(smearPlace(phase, 103, "incoming").dx).toBeCloseTo(0.12 * (1 - 7 / 8) ** 2, 6);
    expect(incomingOpacity(0.3)).toBe(0);
    expect(incomingOpacity(0.5)).toBeCloseTo(0.5, 6);
    expect(incomingOpacity(0.7)).toBe(1);
  });

  it("states the smear as copies along the direction, more of them at 4K", () => {
    const o = { width: 1920, height: 1080, renderScale: 1, group: "video:smear" };
    const e = smearEffect(phase, 99, o)!;
    expect(e).toMatchObject({ type: "smear", kind: "linear", dy: 0 });
    expect(e.dx!).toBeLessThan(-300);
    // the first frame's shorter smear needs fewer copies, and twice as many at 4K
    const first = smearEffect(phase, 96, o)!.samples;
    expect(first).toBeLessThan(e.samples);
    expect(smearEffect(phase, 96, { ...o, renderScale: 2 })!.samples).toBeGreaterThan(first);
    expect(smearEffect(phase, 95, o)).toBeNull();
    expect(smearEffect(phase, 104, o)).toBeNull();
    // blur=off and flash=0: nothing to draw
    expect(smearEffect({ ...phase, blur: false, flash: 0 }, 99, o)).toBeNull();
    expect(smearEffect({ ...phase, blur: false }, 99, o)).toMatchObject({ samples: 1 });
  });

  it("a zoom grows the outgoing shot, settles the incoming one, and smears radially about the centre", () => {
    const z: SwitchPhase = { ...phase, type: "zoom", dir: undefined };
    expect(smearPlace(z, 99, "outgoing").scale).toBeGreaterThan(1.3);
    expect(smearPlace(z, 103, "incoming").scale).toBeLessThan(1.01);
    const e = smearEffect(z, 100, {
      width: 1920,
      height: 1080,
      renderScale: 1,
      group: "g",
      centre: { x: 900, y: 400 },
    });
    expect(e).toMatchObject({ kind: "radial", cx: 900, cy: 400 });
    expect(e!.amount).toBeGreaterThan(0.15);
  });

  it("the crossfade at the cut is an eighth of the window: no ghost of one shot over the other off the cut", () => {
    expect(incomingOpacity(0.43)).toBe(0);
    expect(incomingOpacity(0.57)).toBe(1);
  });

  it("a zoom to or from a shot with no face (a slide) smears lighter and only about the cut; a whip does not", () => {
    const face = { x: 0.4, y: 0.3, width: 0.2, height: 0.3 };
    const plan = (type: string, aFace?: object, bFace?: object) =>
      planSwitches(
        [
          { src: "a.mp4", sourceStartMs: 0, faceBounds: aFace },
          { src: "b.mp4", sourceStartMs: 0, faceBounds: bFace, enter: { type, durationMs: 300 } },
        ],
        [
          { startMs: 0, endMs: 2000 },
          { startMs: 2000, endMs: 6000 },
        ],
        30,
      ).phases[1]!;
    expect(plan("zoom", face, undefined).text).toBe(true);
    expect(plan("zoom", undefined, face).text).toBe(true);
    expect(plan("zoom", face, face).text).toBeUndefined();
    expect(plan("whip", face, undefined).text).toBeUndefined();
    const z: SwitchPhase = { ...phase, type: "zoom", dir: undefined };
    const t: SwitchPhase = { ...z, text: true };
    expect(smearStrength(t, 0.5)).toBe(1);
    expect(smearStrength(t, 0.2)).toBe(0);
    expect(smearStrength(z, 0.2)).toBeGreaterThan(0.5);
    const o = { width: 1920, height: 1080, renderScale: 1, group: "g" };
    expect(smearEffect(t, 100, o)!.amount).toBeLessThan(smearEffect(z, 100, o)!.amount / 2);
  });

  it("a whip's window is not shortened by a short handle under cuts=: the incoming shot just waits for the cut", () => {
    const seg = (startMs: number, sourceStartMs: number, enter?: object) => ({ src: "b.mp4", sourceStartMs, enter });
    const { phases } = planSwitches(
      [seg(0, 0), { ...seg(2000, 0, { type: "whip", durationMs: 270, dir: "left", handleMs: 0 }), src: "c.mp4" }],
      [
        { startMs: 0, endMs: 2000 },
        { startMs: 2000, endMs: 6000 },
      ],
      30,
    );
    expect(phases[1]).toMatchObject({ type: "whip", halfFrames: 4, handleFrames: 0 });
  });
});

describe("whip in the draw list", () => {
  const sources: Sources = {
    "a.mp4": { width: 1920, height: 1080, fps: 30 },
    "b.mp4": { width: 1920, height: 1080, fps: 30 },
  };
  const theme = {
    fg: "#fff",
    bg: "#000",
    accent: "#fc0",
    secondary: "#000",
    primary: "#000",
    panelBg: "#000",
    titleBg: "#000",
    titleText: "#fff",
    font: "Inter",
  };
  const comp = (enter: object): Composition => ({
    durationMs: 10_000,
    width: 1920,
    height: 1080,
    theme,
    layers: [
      {
        name: "video",
        zIndex: 0,
        continuous: true,
        entries: [
          { startMs: 0, endMs: 2000, component: "video", props: { src: "a.mp4", layout: "full", sourceStartMs: 0 } },
          {
            startMs: 2000,
            endMs: 10_000,
            component: "video",
            props: {
              src: "b.mp4",
              layout: "full",
              sourceStartMs: 5000,
              enter,
              faceBounds: { x: 0.25, y: 0.2, width: 0.1, height: 0.2 },
            },
          },
        ],
      } as Layer,
    ],
  });
  const smearOf = (o: DrawOp) => o.effects.find((e) => e.type === "smear");

  it("both shots carry one smear across the cut; the incoming shot shows only from the crossfade", () => {
    const c = comp({ type: "whip", durationMs: 270, dir: "left" });
    const before = evaluateFrame(c, 57, { sources }).ops as DrawOp[];
    expect(before.map((o) => [o.src, o.opacity])).toEqual([["a.mp4", 1]]); // the incoming is still transparent
    expect(before[0].dst.x).toBeLessThan(0);
    expect(smearOf(before[0])).toMatchObject({ kind: "linear", group: "video:smear" });
    const cut = evaluateFrame(c, 60, { sources }).ops as DrawOp[];
    expect(cut.map((o) => o.src)).toEqual(["a.mp4", "b.mp4"]);
    expect(smearOf(cut[0])).toEqual(smearOf(cut[1]));
    expect(cut[1].srcTimeMs).toBeCloseTo(5000, 3); // the incoming keeps its source's timing
    expect(evaluateFrame(c, 64, { sources }).ops.every((o) => !smearOf(o as DrawOp))).toBe(true);
  });

  it("a zoom streaks out from the face of the shot that owns the frame", () => {
    const c = comp({ type: "zoom", durationMs: 300 });
    const after = evaluateFrame(c, 61, { sources }).ops as DrawOp[];
    const e = smearOf(after[after.length - 1])!;
    expect(e.kind).toBe("radial");
    expect(e.cx).toBeCloseTo(0.3 * 1920, 0);
    expect(e.cy).toBeCloseTo(0.3 * 1080, 0);
    expect(after[after.length - 1].dst.w).toBeGreaterThan(1920); // still settling from the punch
  });
});

describe("caption keywords", () => {
  it("reads *stars* around one or more words, before closing punctuation", () => {
    expect(keywordStars("*Malcolm*.")).toEqual({ word: "Malcolm.", open: true, close: true });
    expect(keywordStars("*AI")).toEqual({ word: "AI", open: true, close: false });
    expect(keywordStars("coach.*")).toEqual({ word: "coach.", open: false, close: true });
    expect(keywordStars("plain")).toEqual({ word: "plain", open: false, close: false });
  });

  it("compiles *stars* to keyword tokens, with no anchor; a star standing alone is not one", () => {
    const words = "I race my friend Malcolm in Salt Lake City 5 times 3".split(" ");
    const transcript: TranscriptCaption[] = words.map((w, i) => ({
      text: ` ${w}`,
      startMs: i * 400,
      endMs: i * 400 + 300,
      timestampMs: i * 400,
      confidence: 1,
    }));
    const tl = resolve(
      parse("VIDEO main main.mp4\n\nI race my friend *Malcolm* in *Salt Lake City* 5 * times 3\n"),
      transcript,
    );
    const tokens = tl.phrases.flatMap((p) => p.tokens);
    const keywords = tokens.filter((t) => t.keyword).map((t) => t.text.trim());
    expect(keywords).toEqual(["Malcolm", "Salt", "Lake", "City"]);
    expect(tl.phrases.flatMap((p) => p.actions)).toEqual([]);
  });

  it("keywords= adds bold words and numbers", () => {
    const t = (text: string, extra: Partial<Token> = {}): Token => ({ text, startMs: 0, endMs: 100, ...extra });
    expect(isKeyword(t("x", { keyword: true }), undefined)).toBe(true);
    expect(isKeyword(t("x", { emphasis: true }), undefined)).toBe(false);
    expect(isKeyword(t("x", { emphasis: true }), ["bold"])).toBe(true);
    expect(isKeyword(t("4K"), ["numbers"])).toBe(true);
    expect(isKeyword(t("four"), ["numbers"])).toBe(false);
  });

  it("pops up and settles while spoken", () => {
    expect(keywordScale(-1, false)).toBe(1);
    expect(keywordScale(0, true)).toBeGreaterThan(1);
    expect(keywordScale(KEYWORD_POP.rise, true)).toBeCloseTo(1 + KEYWORD_POP.peak, 6);
    expect(keywordScale(30, true)).toBeCloseTo(1 + KEYWORD_POP.hold, 6);
  });

  it("a keyword wears the accent all page long; the page's other words drop the same-coloured highlight", () => {
    const tokens: Token[] = [
      { text: "my", startMs: 0, endMs: 300 },
      { text: "Malcolm", startMs: 300, endMs: 700, keyword: true },
    ];
    const page: CaptionPage = { tokens, text: "my Malcolm", startMs: 0, endMs: 700, longestWordText: "Malcolm" };
    const c: Composition = {
      durationMs: 2000,
      width: 1920,
      height: 1080,
      theme: {
        fg: "#fff",
        bg: "#000",
        accent: "#FFC21A",
        secondary: "#000",
        primary: "#000",
        panelBg: "#000",
        titleBg: "#000",
        titleText: "#fff",
        font: "Inter",
      },
      layers: [
        {
          name: "captions",
          zIndex: 7,
          entries: [{ startMs: 0, endMs: 700, component: "caption", props: { pages: [page], style: "tiktok" } }],
        },
      ],
    };
    const op = (f: number) => evaluateFrame(c, f, { sources: {} }).ops[0] as CaptionOp;
    const first = op(3); // "my" is spoken
    expect(first.tokens.map((t) => t.color)).toEqual(["white", "#FFC21A"]);
    expect(first.tokens[1].scale).toBeUndefined();
    const second = op(12); // "Malcolm" is spoken: it pops
    expect(second.tokens[1]).toMatchObject({ keyword: true, color: "#FFC21A" });
    expect(second.tokens[1].scale).toBeGreaterThan(1);
  });
});
