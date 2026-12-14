import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  chooseEngine,
  encoderFor,
  findCargo,
  cargoEnv,
  nativeBinary,
  nativeOnlyDeckLayers,
  parseEngine,
  unsupportedComponents,
  writeDrawList,
  type Cargo,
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

const homeCargo: Cargo = {
  command: "/h/.cargo/bin/cargo",
  args: [],
  via: "/h/.cargo/bin/cargo",
  pathFirst: "/h/.cargo/bin",
};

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
      cargo: () => undefined,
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

  it("Remotion chosen for a deck with a behind pass or a cut-out hole: a warning that says it draws them wrong", () => {
    const { warnings, o } = setup("behind", true);
    const deck = structuredClone(withPill);
    deck.layers.push({
      name: "deck-behind",
      zIndex: 2.6,
      entries: [
        { startMs: 0, endMs: 2000, component: "deck-over", props: { src: "d.behind.webm", behind: ["person"] } },
      ],
    });
    deck.layers.push({
      name: "pip-region",
      zIndex: 2.5,
      entries: [
        {
          startMs: 0,
          endMs: 2000,
          component: "pip",
          props: {
            src: "head.mp4",
            pos: "region:host",
            regionKeys: [{ ms: 0, box: { x: 0, y: 0, w: 1, h: 1, r: 0, o: 1, cut: 0.3 } }],
          },
        },
      ],
    });
    expect(nativeOnlyDeckLayers(deck)).toEqual(["a <Behind> pass", "a <Hole cutout>"]);
    expect(nativeOnlyDeckLayers(composition)).toEqual([]);
    expect(chooseEngine("native", deck, o())).toBe("native");
    expect(warnings).toEqual([]);
    expect(chooseEngine("remotion", deck, o())).toBe("remotion");
    expect(warnings).toEqual([
      expect.stringMatching(/Remotion does not draw a <Behind> pass or a <Hole cutout>.*--engine=native/),
    ]);
    // unasked, a component only Remotion draws (the pill) still sends it there, and the warning says what is lost
    expect(chooseEngine(undefined, deck, o())).toBe("remotion");
    expect(warnings.at(-1)).toMatch(/Remotion does not draw/);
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
    expect(chooseEngine(undefined, composition, o({ cargo: () => homeCargo, build }))).toBe("native");
    expect(builds).toEqual([path.join(root, "renderer")]);
    expect(warnings).toEqual([]);
  });

  it("not built, cargo on PATH, the build fails: Remotion", () => {
    const { warnings, o } = setup("cargo-fails", false);
    const build = () => {
      throw new Error("could not compile `skia-bindings`\nmore");
    };
    expect(chooseEngine(undefined, composition, o({ cargo: () => homeCargo, build }))).toBe("remotion");
    expect(warnings).toEqual([
      expect.stringMatching(
        /did not build with \/h\/.cargo\/bin\/cargo \(could not compile `skia-bindings`\).*install rustup/,
      ),
    ]);
  });

  it("not built, no cargo: Remotion with how to build it; an explicit native fails with it", () => {
    const { builds, warnings, o } = setup("no-cargo", false);
    expect(chooseEngine(undefined, composition, o())).toBe("remotion");
    expect(builds).toEqual([]);
    expect(warnings).toEqual([expect.stringMatching(/there is no cargo.*install rustup.*cargo build --release/)]);
    expect(() => chooseEngine("native", composition, o())).toThrow(/cargo build --release/);
  });

  it("STUDIO_RENDER_BIN naming a missing file: Remotion, no build", () => {
    const { builds, warnings, o } = setup("env-bin", true);
    const env = { STUDIO_RENDER_BIN: path.join(dir, "nowhere") };
    expect(chooseEngine(undefined, composition, o({ env, cargo: () => homeCargo }))).toBe("remotion");
    expect(builds).toEqual([]);
    expect(warnings).toEqual([expect.stringMatching(/STUDIO_RENDER_BIN/)]);
  });
});

describe("the cargo that builds the renderer", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "find-cargo-"));
  writeFileSync(path.join(dir, "rust-toolchain.toml"), '[toolchain]\nchannel = "1.100.1"\nprofile = "minimal"\n');
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  /** findCargo on a machine with `path` on PATH and `files` on disk */
  const find = (path_: string[], files: string[], env: NodeJS.ProcessEnv = {}) =>
    findCargo(dir, { env, home: "/h", onPath: (c) => path_.includes(c), exists: (f) => files.includes(f) });

  it("rustup first, running the toolchain renderer/ pins, though Homebrew's cargo is first on PATH", () => {
    expect(find(["cargo", "rustup"], [])).toEqual({
      command: "rustup",
      args: ["run", "--install", "1.100.1", "cargo"],
      via: "rustup run 1.100.1 cargo",
      pathFirst: "/h/.cargo/bin",
    });
    // rustup not on PATH but installed: by its path
    expect(find(["cargo"], ["/h/.cargo/bin/rustup", "/h/.cargo/bin/cargo"])?.command).toBe("/h/.cargo/bin/rustup");
  });

  it("then rustup's cargo proxy in ~/.cargo/bin ($CARGO_HOME/bin), then the cargo on PATH, then none", () => {
    expect(find(["cargo"], ["/h/.cargo/bin/cargo"])).toEqual(homeCargo);
    expect(find([], ["/opt/cargo/bin/cargo"], { CARGO_HOME: "/opt/cargo" })?.command).toBe("/opt/cargo/bin/cargo");
    expect(find(["cargo"], [])).toEqual({ command: "cargo", args: [], via: "the cargo on PATH (not rustup's)" });
    expect(find([], [])).toBeUndefined();
  });

  it("puts rustup's proxies first on PATH for the build, so cargo finds rustup's rustc, not Homebrew's", () => {
    const rustup = find(["cargo", "rustup"], [])!;
    expect(cargoEnv(rustup, { PATH: "/usr/local/bin:/usr/bin" }).PATH).toBe(
      `/h/.cargo/bin${path.delimiter}/usr/local/bin:/usr/bin`,
    );
    const plain = find(["cargo"], [])!;
    const env = { PATH: "/usr/local/bin" };
    expect(cargoEnv(plain, env)).toBe(env);
  });

  it("says which cargo it builds with", () => {
    const root = mkdtempSync(path.join(tmpdir(), "find-cargo-root-"));
    mkdirSync(path.join(root, "renderer"), { recursive: true });
    const logs: string[] = [];
    const composition = { durationMs: 1000, layers: [] } as unknown as Composition;
    chooseEngine(undefined, composition, {
      root,
      env: {},
      cargo: () => homeCargo,
      build: () => undefined,
      warn: () => undefined,
      log: (l) => logs.push(l),
    });
    expect(logs).toEqual([expect.stringMatching(/building it once with \/h\/.cargo\/bin\/cargo/)]);
    rmSync(root, { recursive: true, force: true });
  });
});

describe("encoderFor", () => {
  it("is VideoToolbox on Apple silicon and x264 elsewhere", () => {
    expect(encoderFor({}, "darwin", "arm64")).toBe("vt");
    expect(encoderFor({}, "darwin", "x64")).toBe("x264");
    expect(encoderFor({}, "linux", "x64")).toBe("x264");
  });
  it("takes $STUDIO_ENCODER over the default; an empty one is not set", () => {
    expect(encoderFor({ STUDIO_ENCODER: "x264" }, "darwin", "arm64")).toBe("x264");
    expect(encoderFor({ STUDIO_ENCODER: "vt" }, "linux", "x64")).toBe("vt");
    expect(encoderFor({ STUDIO_ENCODER: "" }, "darwin", "arm64")).toBe("vt");
  });
});
