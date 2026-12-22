/**
 * Layers behind the person (docs/layers.md): `behind=person` on a cue, the matte index lookup, the stretches compile
 * analyses, and the occluder op evaluate() puts over the ops marked behind.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { evaluateFrame } from "../src/compositor/evaluate";
import { matteFrameAt, type MatteIndex } from "../src/compositor/matte";
import { behindOf } from "../src/compiler/resolve";
import { behindWindows, blurBackdropsBehind, sourceRangesUnder, stampMattes } from "../src/layers";
import { isDeckVideo } from "../src/deck/materialize";
import { mergeRanges, missingRanges } from "../src/lib/ranges";
import { atQuality, loadMattes, matteQualityFor } from "../src/tools/matte";
import type { Composition, Layer } from "../src/types/composition";
import type { DrawOp, OccluderOp, Op, Sources } from "../src/compositor/types";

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
  "head.mp4": { width: 3840, height: 2160, fps: 30, frames: 90000 },
  "text.png": { width: 1920, height: 1080, fps: 0, still: true },
  "b.mp4": { width: 1920, height: 1080, fps: 30 },
};
const INDEX = ".studio/analysis/abc.person.json";
const index: MatteIndex = {
  version: 1,
  analyser: "test",
  name: "person",
  video: "head.mp4",
  hash: "abc",
  size: [1920, 1080],
  ranges: [[9500, 20500]],
  // two runs: frames every 1000/30 ms from 10 s, and a later one re-analysing 15 s onwards
  chunks: [
    { file: "abc.person.0.mp4", rate: 30, t: Array.from({ length: 300 }, (_, i) => 10000 + (i * 1000) / 30) },
    { file: "abc.person.1.mp4", rate: 30, t: [15000, 15000 + 1000 / 30] },
  ],
};
const comp = (layers: Layer[]): Composition => ({ durationMs: 100_000, width: 1920, height: 1080, theme, layers });
const camera = (mattes?: Record<string, string>): Layer => ({
  name: "video",
  zIndex: 0,
  continuous: true,
  entries: [
    {
      startMs: 0,
      endMs: 100_000,
      component: "video",
      props: { src: "head.mp4", layout: "full", sourceStartMs: 10_000, ...(mattes ? { mattes } : {}) },
    },
  ],
});
const overlay = (props: Record<string, unknown>, z = 4): Layer => ({
  name: `overlay${z}`,
  zIndex: z,
  entries: [{ startMs: 0, endMs: 10_000, component: "overlay", props: { src: "text.png", pos: "full", ...props } }],
});
const kinds = (ops: Op[]) => ops.map((o) => o.kind ?? "picture");

describe("behind= on a cue", () => {
  it("names mattes, and refuses one Studio cannot make", () => {
    expect(behindOf("img", undefined)).toBeUndefined();
    expect(behindOf("img", "person")).toEqual(["person"]);
    expect(behindOf("overlay", "person,person")).toEqual(["person"]);
    expect(() => behindOf("img", "mic")).toThrow(/no matte "mic"/);
    expect(() => behindOf("img", "")).toThrow();
  });
});

describe("the matte index", () => {
  it("finds the matte frame by the recording's time, a millisecond late, as the picture is picked", () => {
    // 10 s exactly is frame 0 of the first file; its middle is 1/60 s in
    expect(matteFrameAt(index, 10000)).toEqual({ file: "abc.person.0.mp4", timeMs: 16.667 });
    // a hair before frame 1's time still shows frame 1 (the 1 ms lead), as the picture does
    expect(matteFrameAt(index, 10000 + 1000 / 30 - 0.5)?.timeMs).toBe(50);
    // a later run re-analysing a time wins
    expect(matteFrameAt(index, 15000)).toEqual({ file: "abc.person.1.mp4", timeMs: 16.667 });
    // outside what was analysed: none
    expect(matteFrameAt(index, 9000)).toBeUndefined();
    expect(matteFrameAt(index, 25000)).toBeUndefined();
  });
  it("ranges merge and the missing parts are found", () => {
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
      mergeRanges(
        [
          [0, 3],
          [5, 9],
        ],
        2,
      ),
    ).toEqual([[0, 9]]);
    expect(
      missingRanges(
        [[0, 10]],
        [
          [2, 4],
          [6, 8],
        ],
      ),
    ).toEqual([
      [0, 2],
      [4, 6],
      [8, 10],
    ]);
  });
});

describe("matte quality", () => {
  it(".accurate by default on Apple silicon, .balanced elsewhere; the env overrides", () => {
    const intel = (final: boolean, env: NodeJS.ProcessEnv) => matteQualityFor(final, env, "darwin", "x64");
    expect(matteQualityFor(false, {}, "darwin", "arm64")).toBe("accurate");
    expect(matteQualityFor(true, {}, "darwin", "arm64")).toBe("accurate");
    expect(matteQualityFor(false, { STUDIO_MATTE: "balanced" }, "darwin", "arm64")).toBe("balanced");
    expect(intel(false, {})).toBe("balanced");
    expect(intel(true, {})).toBe("balanced");
    expect(intel(true, { STUDIO_MATTE_FINAL: "accurate" })).toBe("accurate");
    expect(intel(false, { STUDIO_MATTE_FINAL: "accurate" })).toBe("balanced");
    expect(intel(true, { STUDIO_MATTE: "fast" })).toBe("fast");
    expect(intel(false, { STUDIO_MATTE: "nonsense" })).toBe("balanced");
    expect(atQuality(".studio/analysis/abc.person.balanced.json", "accurate")).toBe(
      ".studio/analysis/abc.person.accurate.json",
    );
  });
  it("whatever draws takes the best level made that covers the named one", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "mattes-"));
    const at = (q: string, ranges: [number, number][]) => {
      const m = { ...index, quality: q, ranges };
      writeFileSync(path.join(dir, `abc.person.${q}.json`), JSON.stringify(m));
      return m;
    };
    const comp = (p: string) =>
      ({
        layers: [{ entries: [{ component: "video", props: { src: "head.mp4", mattes: { person: p } } }] }],
      }) as unknown as Composition;
    at("balanced", [[10000, 20000]]);
    // an .accurate matte over only part of it: the named .balanced one draws
    at("accurate", [[10000, 15000]]);
    expect(loadMattes(comp("abc.person.balanced.json"), dir)["abc.person.balanced.json"].quality).toBe("balanced");
    // once .accurate covers it, .accurate draws, under the path named
    at("accurate", [[9500, 20500]]);
    expect(loadMattes(comp("abc.person.balanced.json"), dir)["abc.person.balanced.json"].quality).toBe("accurate");
  });
});

describe("compile: what to analyse, and stamping", () => {
  const c = comp([
    camera(),
    {
      name: "pip-region",
      zIndex: 2.5,
      entries: [
        {
          startMs: 20_000,
          endMs: 30_000,
          component: "pip",
          props: { src: "head.mp4", startMs: 500_000, atMs: 20_000 },
        },
        { startMs: 30_000, endMs: 40_000, component: "pip", props: { src: "deck.mp4", startMs: 0 } },
      ],
    },
    overlay({ behind: ["person"] }),
    {
      name: "o2",
      zIndex: 5,
      entries: [
        { startMs: 25_000, endMs: 26_000, component: "overlay", props: { src: "text.png", behind: ["person"] } },
      ],
    },
  ]);
  it("finds the windows marked behind, and the stretches of each recording under them", () => {
    const w = behindWindows(c);
    expect(w).toEqual({
      person: [
        [0, 10_000],
        [25_000, 26_000],
      ],
    });
    expect(sourceRangesUnder(c, w.person)).toEqual({
      "head.mp4": [
        [10_000, 20_000], // the camera under the first window
        [35_000, 36_000], // and under the second
        [505_000, 506_000], // the PiP: 5 s into its entry, which plays from 500 s
      ],
    });
  });
  it("a deck's own rendered video under the window is never matted (it is slides, not a person)", () => {
    const d = comp([
      {
        name: "video",
        zIndex: 0,
        entries: [
          { startMs: 0, endMs: 10_000, component: "video", props: { src: "out/deck-main/main.mp4", sourceStartMs: 0 } },
          {
            startMs: 0,
            endMs: 10_000,
            component: "video",
            props: { src: "out/deck-main@2x/main.mp4", sourceStartMs: 0 },
          },
          {
            startMs: 0,
            endMs: 10_000,
            component: "video",
            props: { src: "media/deck-tour/head.mp4", sourceStartMs: 0 },
          },
        ],
      },
    ]);
    expect(sourceRangesUnder(d, [[0, 1000]])).toEqual({ "media/deck-tour/head.mp4": [[0, 1000]] });
    expect(isDeckVideo("out/deck-main/main.mp4")).toBe(true);
    expect(isDeckVideo("out/deck-main/other.mp4")).toBe(false);
  });
  it("the old cutout's bg=blur entries are behind the person; one that says otherwise keeps it", () => {
    const b = blurBackdropsBehind(
      comp([
        {
          name: "stack",
          zIndex: 3,
          entries: [
            { startMs: 0, endMs: 1000, component: "stack", props: { images: [], bg: "blur" } },
            { startMs: 0, endMs: 1000, component: "stack", props: { images: [], bg: "blur", behind: [] } },
            { startMs: 0, endMs: 1000, component: "stack", props: { images: [] } },
          ],
        },
      ]),
    );
    expect(b.layers[0].entries.map((e) => (e.props as { behind?: string[] }).behind)).toEqual([
      ["person"],
      [],
      undefined,
    ]);
  });
  it("stamps props.mattes on the recording's pictures only", () => {
    const s = stampMattes(c, { "head.mp4": { person: INDEX } });
    const mattes = s.layers.flatMap((l) => l.entries.map((e) => (e.props as { mattes?: unknown }).mattes));
    expect(mattes).toEqual([{ person: INDEX }, { person: INDEX }, undefined, undefined, undefined]);
    expect(behindWindows(comp([camera()]))).toEqual({});
  });
});

describe("evaluate: the occluder", () => {
  const ctx = { sources, mattes: { [INDEX]: index } };
  it("follows the ops marked behind, and is the camera's picture op with the matte's frame and crop", () => {
    const ops = evaluateFrame(comp([camera({ person: INDEX }), overlay({ behind: ["person"] })]), 30, ctx).ops;
    expect(kinds(ops)).toEqual(["picture", "picture", "occluder"]);
    const cam = ops[0] as DrawOp;
    const occ = ops[2] as OccluderOp;
    expect((ops[1] as DrawOp).behind).toEqual(["person"]);
    expect(occ.src).toBe(cam.src);
    expect(occ.srcTimeMs).toBe(cam.srcTimeMs);
    expect(occ.crop).toEqual(cam.crop);
    expect(occ.dst).toEqual(cam.dst);
    expect(occ.effects).toEqual(cam.effects);
    expect(occ.z).toBe(4);
    // 1 s into the composition is 11 s of the recording: frame 30 of the first matte file, at half size
    expect(occ.matte).toEqual({
      name: "person",
      src: ".studio/analysis/abc.person.0.mp4",
      srcTimeMs: 1016.667,
      crop: { x: 0, y: 0, w: 1920, h: 1080 },
    });
  });
  it("draws nothing extra without a matte, outside what was analysed, or with nothing behind", () => {
    expect(kinds(evaluateFrame(comp([camera(), overlay({ behind: ["person"] })]), 30, ctx).ops)).toEqual([
      "picture",
      "picture",
    ]);
    expect(
      kinds(evaluateFrame(comp([camera({ person: INDEX }), overlay({ behind: ["person"] })]), 30, { sources }).ops),
    ).toEqual(["picture", "picture"]);
    const late = comp([
      camera({ person: INDEX }),
      {
        ...overlay({ behind: ["person"] }),
        entries: [
          {
            startMs: 0,
            endMs: 100_000,
            component: "overlay",
            props: { src: "text.png", pos: "full", behind: ["person"] },
          },
        ],
      },
    ]);
    expect(kinds(evaluateFrame(late, 30 * 15, ctx).ops)).toEqual(["picture", "picture"]); // 25 s of the file
    expect(kinds(evaluateFrame(comp([camera({ person: INDEX }), overlay({})]), 30, ctx).ops)).toEqual([
      "picture",
      "picture",
    ]);
  });
  it("one occluder after a run behind the same matte; ops above it stay in front", () => {
    const ops = evaluateFrame(
      comp([
        camera({ person: INDEX }),
        overlay({ behind: ["person"] }, 4),
        overlay({ behind: ["person"] }, 5),
        overlay({}, 6),
      ]),
      30,
      ctx,
    ).ops;
    expect(kinds(ops)).toEqual(["picture", "picture", "picture", "occluder", "picture"]);
  });
  it("an op that names its own behind keeps it (a text block's front lines are `behind: []`)", async () => {
    const { insertOccluders } = await import("../src/compositor/occlude");
    const c = comp([camera({ person: INDEX })]);
    const cam = evaluateFrame(c, 30, ctx).ops[0];
    const line = (behind: string[]): Op => ({
      kind: "fill",
      z: 7,
      layer: "type",
      component: "text",
      entry: 0,
      dst: { x: 0, y: 0, w: 100, h: 100 },
      cornerRadius: { rx: 0, ry: 0 },
      color: "#fff",
      opacity: 1,
      behind,
    });
    expect(kinds(insertOccluders([cam, line(["person"]), line([])], c, ctx))).toEqual([
      "picture",
      "fill",
      "occluder",
      "fill",
    ]);
  });
  it("an opaque cutaway between the camera and the layer hides the person: no occluder", () => {
    const cut: Layer = {
      name: "shot",
      zIndex: 2,
      entries: [{ startMs: 0, endMs: 10_000, component: "shot", props: { src: "b.mp4", pos: "full" } }],
    };
    const ops = evaluateFrame(comp([camera({ person: INDEX }), cut, overlay({ behind: ["person"] })]), 30, ctx).ops;
    expect(kinds(ops)).toEqual(["picture", "picture", "picture"]);
  });
});
