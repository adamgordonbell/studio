/**
 * Effects on a recording's picture (docs/effects.md): the studio.yaml block, the mouth track's opening, smoothing
 * and lookup, and what evaluate() puts on the picture op. The shaders themselves are renderer/src/effects.rs.
 */
import { describe, expect, it } from "vitest";
import { applyEffects, effectsByPath, lookOf, parseEffects } from "../src/effects";
import { mouthAt, mouthOutline, mouthSampleAt, type MouthTrack } from "../src/compositor/mouth";
import { mergeRanges, missingRanges } from "../src/lib/ranges";
import { openingOf, smoothSamples } from "../src/tools/mouth";
import { evaluate } from "../src/compositor/evaluate";
import type { Composition } from "../src/types/composition";
import type { DrawOp, TeethEffect } from "../src/compositor/types";

describe("studio.yaml effects:", () => {
  it("reads flow maps and lines under an effect, per recording", () => {
    const yaml = [
      "name: x",
      "effects:",
      "  host:   # the camera",
      "    grade: { exposure: 0.1, contrast: 1.05, saturation: 1.1, temperature: -0.05, lut: brand/looks/warm.cube }",
      "    teeth: { strength: 0.6 }",
      "  launch/screen:",
      "    grade:",
      "      balance: off",
      "      lift: [0.01, 0, -0.01]",
      "      gamma: 1.1",
      "recordings:",
      "  launch/head: camera",
    ].join("\n");
    expect(parseEffects(yaml)).toEqual({
      host: {
        grade: { exposure: 0.1, contrast: 1.05, saturation: 1.1, temperature: -0.05, lut: "brand/looks/warm.cube" },
        teeth: { strength: 0.6 },
      },
      "launch/screen": { grade: { balance: "off", lift: [0.01, 0, -0.01], gamma: [1.1, 1.1, 1.1] } },
    });
  });

  it("refuses what it does not know, and numbers out of range", () => {
    expect(() => parseEffects("effects:\n  host:\n    glow: { amount: 1 }")).toThrow(/no effect "glow"/);
    expect(() => parseEffects("effects:\n  host:\n    teeth: { strenght: 1 }")).toThrow(/no "strenght"/);
    expect(() => parseEffects("effects:\n  host:\n    teeth: { strength: 2 }")).toThrow(/0..1/);
    expect(() => parseEffects("effects:\n  host:\n    teeth: { lift: 2 }")).toThrow(/needs a strength/);
    expect(() => parseEffects("effects:\n  host:\n    grade: { lut: warm.png }")).toThrow(/\.cube/);
    expect(parseEffects("name: x\n")).toEqual({});
  });

  it("teeth neutral: 0..1, and only there when set (a project without it stamps what it did before)", () => {
    expect(parseEffects("effects:\n  host:\n    teeth: { strength: 1, neutral: 1 }")).toEqual({
      host: { teeth: { strength: 1, neutral: 1 } },
    });
    expect(() => parseEffects("effects:\n  host:\n    teeth: { strength: 1, neutral: 2 }")).toThrow(/0..1/);
    expect(parseEffects("effects:\n  host:\n    teeth: { strength: 1 }").host.teeth).not.toHaveProperty("neutral");
  });

  it("a grade with only balance draws no look", () => {
    expect(lookOf({ balance: "off" })).toBeUndefined();
    expect(lookOf({ balance: "auto", saturation: 1.2 })).toEqual({ saturation: 1.2 });
  });

  it("keys are VIDEO names or recordings, resolved to the composition's paths", () => {
    const videos = [
      { name: "head", src: "media/launch/head.mp4" },
      { name: null, src: "media/launch/screen.mp4" },
    ];
    const by = effectsByPath(
      { head: { teeth: { strength: 1 } }, "launch/screen": { grade: { saturation: 0 } } },
      videos,
      (n) => `media/${n}.mp4`,
    );
    expect(Object.keys(by).sort()).toEqual(["media/launch/head.mp4", "media/launch/screen.mp4"]);
  });

  it("stamps pictures, not sound", () => {
    const comp = {
      layers: [
        {
          entries: [
            { component: "video", props: { src: "a.mp4" } },
            { component: "audio", props: { src: "a.mp4" } },
            { component: "video", props: { src: "b.mp4" } },
          ],
        },
      ],
    };
    const out = applyEffects(comp, { "a.mp4": { look: { contrast: 1.1 } } });
    expect(out.layers[0].entries.map((e) => (e.props as { look?: unknown }).look)).toEqual([
      { contrast: 1.1 },
      undefined,
      undefined,
    ]);
  });
});

// Vision's order: inner lip upper edge left → right, then lower right → left; outer lip from the left corner round
const inner = [0.45, 0.55, 0.47, 0.545, 0.49, 0.55, 0.49, 0.57, 0.47, 0.575, 0.45, 0.57];
const outer = [0.42, 0.56, 0.45, 0.53, 0.5, 0.53, 0.52, 0.56, 0.5, 0.6, 0.45, 0.6];

describe("the mouth opening", () => {
  it("takes its corners from the outer lip, its edges from the inner lip", () => {
    const m = openingOf(inner, outer)!;
    expect(m).toHaveLength(16);
    // left corner: 10% of the way from the outer lip's left corner to the inner lip's centre
    expect(m[0]).toBeCloseTo(0.42 + 0.1 * (0.47 - 0.42), 5);
    expect(m.slice(2, 8)).toEqual(inner.slice(0, 6));
    expect(m[8]).toBeCloseTo(0.52 - 0.1 * (0.52 - 0.47), 5);
    expect(m.slice(10, 16)).toEqual(inner.slice(6, 12));
  });

  it("a corner out on the cheek (a turned head) is brought in", () => {
    const far = [...outer];
    far[6] = 0.6; // the right corner, 0.11 past the inner lip's end where the left is 0.03 short of it
    const m = openingOf(inner, far)!;
    const reachR = m[8] - 0.49;
    expect(reachR).toBeLessThan(1.6 * 0.03 + 0.006);
    expect(m[0]).toBeCloseTo(0.42 + 0.1 * (0.47 - 0.42), 5); // the left one as it was
  });

  it("a closed mouth has none", () => {
    const shut = inner.map((v, i) => (i % 2 ? 0.555 : v));
    expect(openingOf(shut, outer)).toBeUndefined();
  });

  it("smoothing is centred, and stops at frames with no mouth", () => {
    const at = (t: number, y: number) => ({ t, m: new Array(16).fill(0).map((_, i) => (i % 2 ? y : 0.5)) });
    const s = smoothSamples([at(0, 0.5), at(33, 0.6), at(67, 0.5), { t: 100 }, at(133, 0.9)]);
    expect(s[1].m![1]).toBeLessThan(0.6);
    expect(s[1].m![1]).toBeCloseTo((0.6 + 2 * Math.exp(-0.5) * 0.5) / (1 + 2 * Math.exp(-0.5)), 4);
    expect(s[3].m).toBeUndefined();
    expect(s[4].m![1]).toBeCloseTo(0.9, 5); // alone in its run
  });

  it("ranges: merged, and what is still to analyse", () => {
    expect(
      mergeRanges([
        [5, 9],
        [0, 3],
        [3, 4],
      ]),
    ).toEqual([
      [0, 4],
      [5, 9],
    ]);
    expect(
      missingRanges(
        [[0, 100]],
        [
          [10, 20],
          [50, 60],
        ],
      ),
    ).toEqual([
      [0, 10],
      [20, 50],
      [60, 100],
    ]);
    expect(missingRanges([[10, 20]], [[0, 30]])).toEqual([]);
  });
});

const square = [0.4, 0.5, 0.45, 0.48, 0.5, 0.48, 0.55, 0.48, 0.6, 0.5, 0.55, 0.52, 0.5, 0.52, 0.45, 0.52];
const track: MouthTrack = {
  version: 1,
  analyser: "test",
  video: "head.mp4",
  hash: "h",
  ranges: [[1000, 1100]],
  samples: [{ t: 1000, m: square }, { t: 1033.367 }, { t: 1066.733, m: square.map((v, i) => (i % 2 ? v + 0.01 : v)) }],
};

describe("the mouth track at a time", () => {
  it("is the frame on screen: the last sample a millisecond late, nothing outside what was analysed", () => {
    expect(mouthSampleAt(track, 999.5)?.t).toBe(1000);
    expect(mouthSampleAt(track, 1032.5)?.t).toBe(1033.367);
    expect(mouthSampleAt(track, 1050)?.m).toBeUndefined();
    expect(mouthSampleAt(track, 990)).toBeUndefined();
    expect(mouthSampleAt(track, 5000)).toBeUndefined();
  });

  it("an outline of 32 points through the control points, in the source's pixels", () => {
    const o = mouthOutline(square, 1920, 1080);
    expect(o).toHaveLength(64);
    expect([o[0], o[1]]).toEqual([0.4 * 1920, 0.5 * 1080]);
    expect([o[16], o[17]]).toEqual([0.5 * 1920, 0.48 * 1080]); // control point 4 of 8, 4 points each
    expect([o[32], o[33]]).toEqual([0.6 * 1920, 0.5 * 1080]);
    expect(mouthAt(track, 1050, 1920, 1080)).toBeUndefined();
  });
});

describe("evaluate: effects on the picture op", () => {
  const comp = (props: Record<string, unknown>): Composition => ({
    durationMs: 10_000,
    width: 1920,
    height: 1080,
    theme: {
      fg: "#fff",
      bg: "#000",
      accent: "#000",
      secondary: "#000",
      primary: "#000",
      panelBg: "#000",
      titleBg: "#000",
      titleText: "#fff",
      font: "Inter",
    },
    layers: [
      {
        name: "video",
        zIndex: 0,
        continuous: true,
        entries: [
          {
            startMs: 0,
            endMs: 10_000,
            component: "video",
            props: { src: "head.mp4", layout: "full", sourceStartMs: 1000, ...props },
          },
        ],
      },
    ],
  });
  const sources = { "head.mp4": { width: 3840, height: 2160, fps: 30000 / 1001, frames: 100_000 } };
  const grade = { gain: [1.02, 1, 0.98], black: 8.87, scale: 1.04 };
  const teeth = { strength: 0.6, lift: 12, cavity: 30, feather: 3, track: "analysis/h.mouth.json" };

  it("grade, look and teeth in that order; the mouth in the source's pixels at its source time", () => {
    const ctx = { sources, mouths: { "analysis/h.mouth.json": track } };
    const [op] = evaluate(comp({ grade, look: { saturation: 1.1 }, teeth }), 0, ctx).ops as DrawOp[];
    expect(op.effects.map((e) => e.type)).toEqual(["grade", "look", "teeth"]);
    const t = op.effects[2] as TeethEffect;
    expect(t).toMatchObject({ strength: 0.6, lift: 12, cavity: 30, feather: 3 });
    expect("track" in t).toBe(false);
    expect("neutral" in t).toBe(false);
    const [n] = evaluate(comp({ teeth: { ...teeth, neutral: 1 } }), 0, ctx).ops as DrawOp[];
    expect((n.effects[0] as TeethEffect).neutral).toBe(1);
    expect([t.mouth[0], t.mouth[1]]).toEqual([0.4 * 3840, 0.5 * 2160]);
  });

  it("no outline then (mouth closed, no track, strength 0): no teeth effect", () => {
    const ctx = { sources, mouths: { "analysis/h.mouth.json": track } };
    const at = (tMs: number, p: Record<string, unknown>, c: typeof ctx | { sources: typeof sources } = ctx) =>
      ((evaluate(comp(p), tMs, c).ops as DrawOp[])[0].effects ?? []).map((e) => e.type);
    expect(at(34, { teeth })).toEqual([]); // output frame 1, source 1033.3: the mouth is closed on that frame
    expect(at(0, { teeth }, { sources })).toEqual([]);
    expect(at(0, { teeth: { ...teeth, strength: 0 } })).toEqual([]);
  });
});
