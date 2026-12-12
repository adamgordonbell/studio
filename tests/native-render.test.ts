import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  chooseEngine,
  nativeBinary,
  parseEngine,
  unsupportedComponents,
  writeDrawList,
  type ChooseEngineOptions,
} from "../src/render/native";
import type { Composition } from "../src/types/composition";

const dir = mkdtempSync(path.join(tmpdir(), "native-render-"));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const composition = {
  durationMs: 2000,
  width: 1920,
  height: 1080,
  theme: {
    fg: "#fff",
    bg: "#121212",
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
      name: "audio",
      zIndex: -1,
      entries: [{ component: "audio", startMs: 0, endMs: 2000, props: { src: "a.wav", channels: 1 } }],
    },
    {
      name: "video",
      zIndex: 0,
      continuous: true,
      entries: [
        {
          component: "video",
          startMs: 0,
          endMs: 2000,
          props: { src: "deck.mp4", sourceStartMs: 0, layout: "full", zoomSegments: [] },
        },
      ],
    },
  ],
} as unknown as Composition;
const sources = { "deck.mp4": { width: 1920, height: 1080, fps: 30, frames: 60 } };

describe("the native engine", () => {
  it("--engine names remotion or native; the environment stands in for the flag", () => {
    expect(parseEngine(undefined, {})).toBe("native");
    expect(parseEngine("remotion", {})).toBe("remotion");
    expect(parseEngine(undefined, { STUDIO_ENGINE: "remotion" })).toBe("remotion");
    expect(parseEngine("native", { STUDIO_ENGINE: "remotion" })).toBe("native");
    expect(() => parseEngine("skia", {})).toThrow(/remotion or native/);
  });

  it("says how to build the renderer when it is not built", () => {
    expect(() => nativeBinary("/nowhere", {})).toThrow(/cargo build --release/);
    expect(() => nativeBinary("/nowhere", { STUDIO_RENDER_BIN: "/nowhere/bin" })).toThrow(/\/nowhere\/bin/);
  });

  it("a run of frames is a header with its window, then a line per frame", () => {
    const file = path.join(dir, "run.jsonl");
    writeDrawList(composition, dir, [30, 31, 32], file, sources);
    const lines = readFileSync(file, "utf-8").trimEnd().split("\n");
    expect(lines).toHaveLength(4);
    const header = JSON.parse(lines[0]) as Record<string, unknown>;
    // the window is what the renderer mixes the sound for
    expect(header).toMatchObject({ width: 1920, height: 1080, fps: 30, fromFrame: 30, toFrame: 33 });
    expect(header.audio).toMatchObject([{ src: "a.wav", startMs: 0, endMs: 2000, gain: Math.SQRT1_2 }]);
    const frames = lines.slice(1).map((l) => JSON.parse(l) as { frame: number; ops: { src: string }[] });
    expect(frames.map((f) => f.frame)).toEqual([30, 31, 32]);
    expect(frames[0].ops).toMatchObject([{ src: "deck.mp4", srcTimeMs: 1000 }]);
  });

  it("scattered frames (stills) carry no window", () => {
    const file = path.join(dir, "stills.jsonl");
    writeDrawList(composition, dir, [3, 40], file, sources);
    const header = JSON.parse(readFileSync(file, "utf-8").split("\n")[0]) as Record<string, unknown>;
    expect(header.fromFrame).toBeUndefined();
    expect(header.toFrame).toBeUndefined();
  });
});

describe("which engine a render uses", () => {
  // a title pill from 1 s to 1.5 s: no native ops
  const withPill = {
    ...composition,
    layers: [
      ...composition.layers,
      {
        name: "overlay",
        zIndex: 5,
        entries: [{ component: "title-pill", startMs: 1000, endMs: 1500, props: { text: "hi" } }],
      },
    ],
  } as unknown as Composition;

  /** A checkout under the test dir, with or without a built renderer; what chooseEngine said and did. */
  function setup(name: string, built: boolean) {
    const root = path.join(dir, name);
    const bin = path.join(root, "renderer", "target", "release", "studio-render");
    mkdirSync(path.dirname(bin), { recursive: true });
    if (built) writeFileSync(bin, "");
    const warnings: string[] = [];
    const builds: string[] = [];
    const o = (extra: Partial<ChooseEngineOptions> = {}): ChooseEngineOptions => ({
      root,
      env: {},
      hasCargo: () => false,
      build: (d) => {
        builds.push(d);
      },
      warn: (l) => warnings.push(l),
      log: () => undefined,
      ...extra,
    });
    return { root, bin, warnings, builds, o };
  }

  it("native when nothing is asked for and the renderer is built", () => {
    const { warnings, o } = setup("built", true);
    expect(chooseEngine(undefined, composition, o())).toBe("native");
    expect(chooseEngine("remotion", composition, o())).toBe("remotion");
    expect(warnings).toEqual([]);
  });

  it("a component with no native ops: Remotion by default, left out under an explicit native", () => {
    const { warnings, o } = setup("pill", true);
    expect(unsupportedComponents(withPill)).toEqual({ "title-pill": 1 });
    expect(chooseEngine(undefined, withPill, o())).toBe("remotion");
    expect(warnings).toEqual([expect.stringMatching(/title-pill × 1: rendering with Remotion/)]);
    expect(chooseEngine("native", withPill, o())).toBe("native");
    // only the frames drawn count: a still or clip away from the pill stays native
    expect(chooseEngine(undefined, withPill, o({ windows: [{ fromMs: 0, toMs: 1000 }] }))).toBe("native");
    expect(chooseEngine(undefined, withPill, o({ windows: [{ fromMs: 1400, toMs: 1433 }] }))).toBe("remotion");
  });

  it("an output spliced into keeps its engine unless asked", () => {
    const { o } = setup("preferred", true);
    expect(chooseEngine(undefined, composition, o({ preferred: "remotion" }))).toBe("remotion");
    expect(chooseEngine("native", composition, o({ preferred: "remotion" }))).toBe("native");
    expect(chooseEngine(undefined, withPill, o({ preferred: "native" }))).toBe("remotion");
  });

  it("not built, cargo on PATH: built once, then native", () => {
    const { root, bin, builds, warnings, o } = setup("cargo", false);
    const build = (d: string) => {
      builds.push(d);
      writeFileSync(bin, "");
    };
    expect(chooseEngine(undefined, composition, o({ hasCargo: () => true, build }))).toBe("native");
    expect(builds).toEqual([path.join(root, "renderer")]);
    expect(warnings).toEqual([]);
  });

  it("not built, cargo on PATH, the build fails: Remotion", () => {
    const { warnings, o } = setup("cargo-fails", false);
    const build = () => {
      throw new Error("could not compile `skia-bindings`\nmore");
    };
    expect(chooseEngine(undefined, composition, o({ hasCargo: () => true, build }))).toBe("remotion");
    expect(warnings).toEqual([expect.stringMatching(/did not build \(could not compile `skia-bindings`\)/)]);
  });

  it("not built, no cargo: Remotion with how to build it; an explicit native fails with it", () => {
    const { builds, warnings, o } = setup("no-cargo", false);
    expect(chooseEngine(undefined, composition, o())).toBe("remotion");
    expect(builds).toEqual([]);
    expect(warnings).toEqual([expect.stringMatching(/cargo is not on PATH.*cargo build --release/)]);
    expect(() => chooseEngine("native", composition, o())).toThrow(/cargo build --release/);
  });

  it("STUDIO_RENDER_BIN naming a missing file: Remotion, no build", () => {
    const { builds, warnings, o } = setup("env-bin", true);
    const env = { STUDIO_RENDER_BIN: path.join(dir, "nowhere") };
    expect(chooseEngine(undefined, composition, o({ env, hasCargo: () => true }))).toBe("remotion");
    expect(builds).toEqual([]);
    expect(warnings).toEqual([expect.stringMatching(/STUDIO_RENDER_BIN/)]);
  });
});
