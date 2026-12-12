import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { nativeBinary, parseEngine, writeDrawList } from "../src/render/native";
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
    expect(parseEngine(undefined, {})).toBe("remotion");
    expect(parseEngine("native", {})).toBe("native");
    expect(parseEngine(undefined, { STUDIO_ENGINE: "native" })).toBe("native");
    expect(parseEngine("remotion", { STUDIO_ENGINE: "native" })).toBe("remotion");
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
