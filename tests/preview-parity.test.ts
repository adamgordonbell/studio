/**
 * The native preview draws what the export draws (src/render/draw-context.ts): for the same composition, the
 * preview's draw list (PreviewList, what studio-preview plays) and the export's (writeDrawList, what studio-render
 * draws for render, still and clip) are the same, frame for frame. The only allowed differences are the quality
 * knobs in QUALITY, which act before the list (which file a recording is read from, which matte level is made) or in
 * the window (--scale, --preview-proxy).
 *
 * The composition is a camera move with depth (docs/parallax.md): the person matte, the clean plate and a motion
 * blurred punch, the ops the preview once drew differently. Its matte index sits in a temporary public folder, as
 * compile leaves it, so both lists must load it themselves.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { MatteIndex } from "../src/compositor/matte";
import type { Sources } from "../src/compositor/types";
import { QUALITY } from "../src/render/draw-context";
import { writeDrawList } from "../src/render/native";
import { PreviewList } from "../src/render/preview-list";
import type { Composition } from "../src/types/composition";
import type { ZoomSegment } from "../src/types/timeline";

const dir = mkdtempSync(path.join(os.tmpdir(), "preview-parity-"));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const INDEX = "out/analysis/abc.person.balanced.json";
const index: MatteIndex = {
  version: 1,
  analyser: "test",
  quality: "balanced",
  name: "person",
  video: "head.mp4",
  hash: "abc",
  size: [1920, 1080],
  ranges: [[9500, 16500]],
  chunks: [
    { file: "abc.person.balanced.0.mp4", rate: 30, t: Array.from({ length: 210 }, (_, i) => 9500 + (i * 1000) / 30) },
  ],
};
const sources: Sources = {
  "head.mp4": { width: 3840, height: 2160, fps: 30, frames: 90000 },
  "out/analysis/abc.plate.png": { width: 1920, height: 1080, fps: 0, still: true },
};

/** A push with depth and a room going soft (0–4 s), then a punch: fast, parallax 1.5, motion blurred (4–6 s). */
function composition(): Composition {
  const push: ZoomSegment = {
    type: "breathe",
    startMs: 0,
    endMs: 4000,
    amount: 0.15,
    periodMs: 4000,
    initialPhase: 0,
    push: { startMs: 0, endMs: 4000 },
    depth: { parallax: 1, dof: 5, rackS: 2 },
    windowStartMs: 0,
  };
  const punch: ZoomSegment = {
    type: "breathe",
    startMs: 4000,
    endMs: 6000,
    amount: 0.35,
    periodMs: 270,
    initialPhase: 0,
    push: { startMs: 4000, endMs: 4270, ease: "out" },
    depth: { parallax: 1.5, mblur: 1, room: [1.21, 1] },
    windowStartMs: 4000,
  };
  return {
    durationMs: 6000,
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
        name: "video",
        zIndex: 0,
        continuous: true,
        entries: [
          {
            startMs: 0,
            endMs: 6000,
            component: "video",
            props: {
              src: "head.mp4",
              layout: "full",
              sourceStartMs: 10_000,
              zoomSegments: [push, punch],
              mattes: { person: INDEX },
              plate: { src: "out/analysis/abc.plate.png", gain: [1.02, 1, 0.98] },
            },
          },
        ],
      },
    ],
  };
}

const framesOf = (file: string) =>
  readFileSync(file, "utf-8")
    .split("\n")
    .slice(1)
    .filter(Boolean)
    .map(
      (l) => JSON.parse(l) as { frame: number; ops: { kind?: string; plane?: string; effects?: { type: string }[] }[] },
    );

describe("the preview's draw list is the export's", () => {
  mkdirSync(path.join(dir, "out", "analysis"), { recursive: true });
  writeFileSync(path.join(dir, INDEX), JSON.stringify(index));
  const total = 180;
  const preview = path.join(dir, "preview.drawlist.jsonl");
  const exported = path.join(dir, "export.drawlist.jsonl");
  new PreviewList(preview, dir, sources).update({ composition: composition(), decks: {} });
  writeDrawList(
    composition(),
    dir,
    Array.from({ length: total }, (_, i) => i),
    exported,
    sources,
  );
  const p = framesOf(preview);
  const e = framesOf(exported);

  it("frame for frame, a camera move with depth included", () => {
    expect(p.length).toBe(total);
    expect(e.length).toBe(total);
    for (let f = 0; f < total; f++) expect(p[f], `frame ${f}`).toEqual(e[f]);
  });

  it("draws the planes and the punch's motion blur (the test covers what it claims to)", () => {
    const planes = (f: (typeof p)[number]) => f.ops.map((o) => o.plane ?? o.kind ?? "picture");
    expect(planes(p[30])).toEqual(["room", "plate", "person"]);
    // a frame inside the punch's eight: every plane zoom-blurred by its change of scale, the room and the plate
    // over it as one layer, the person as another
    const punch = p[123];
    expect(planes(punch)).toEqual(["room", "plate", "person"]);
    const groups = punch.ops.map((o) => o.effects?.find((x) => x.type === "zoomBlur")?.group);
    expect(groups).toEqual(["video:zoom:room", "video:zoom:room", "video:zoom:person"]);
  });

  it("differs from a still's only by the knobs QUALITY names, and from a render's by what it reads and the matte level", () => {
    expect(QUALITY.preview).toEqual(QUALITY.still);
    expect(Object.keys(QUALITY.preview).sort()).toEqual(Object.keys(QUALITY.render).sort());
  });
});

/**
 * While the analysis store's worker is still making the person matte (docs/architecture.md § The analysis store), the
 * preview never waits for it: a frame whose matte is not made yet draws the plain picture (the layer marked behind
 * the person in front of it, no cut-out). When the worker adds a piece, only the frames that draw through a matte
 * are evaluated again, and once the matte is complete the preview's list is the export's again.
 */
describe("the preview while the matte is being made", () => {
  const PARTIAL = "out/analysis/def/person.balanced.json";
  const frames = (from: number, to: number) =>
    Array.from({ length: (to - from) * 30 }, (_, i) => from * 1000 + (i * 1000) / 30);
  const indexOver = (t: number[]): MatteIndex => ({
    ...index,
    hash: "def",
    ranges: [[t[0] - 1, t.at(-1)! + 34]],
    chunks: [{ file: "person.balanced.0.mp4", rate: 30, t }],
  });
  const behind = (): Composition => {
    const c = composition();
    const cam = c.layers[0].entries[0];
    cam.props = { src: "head.mp4", layout: "full", sourceStartMs: 10_000, mattes: { person: PARTIAL } };
    c.layers.push({
      name: "overlay4",
      zIndex: 4,
      entries: [
        { startMs: 0, endMs: 6000, component: "overlay", props: { src: "text.png", pos: "full", behind: ["person"] } },
      ],
    });
    return c;
  };
  const srcs: Sources = { ...sources, "text.png": { width: 1920, height: 1080, fps: 0, still: true } };
  mkdirSync(path.join(dir, "out", "analysis", "def"), { recursive: true });
  // the first 3 s of the 6 made so far
  writeFileSync(path.join(dir, PARTIAL), JSON.stringify(indexOver(frames(10, 13))));
  const file = path.join(dir, "partial.drawlist.jsonl");
  const list = new PreviewList(file, dir, srcs);
  list.update({ composition: behind(), decks: {} });
  const kindsAt = (f: number) =>
    (JSON.parse(list.frames()[f]) as { ops: { kind?: string }[] }).ops.map((o) => o.kind ?? "picture");

  it("draws the plain picture where the matte is not made, the cut-out where it is", () => {
    expect(kindsAt(30)).toEqual(["picture", "picture", "occluder"]);
    expect(kindsAt(120)).toEqual(["picture", "picture"]);
  });

  it("re-evaluates only the frames that draw through the matte as it fills in, and then matches the export", () => {
    writeFileSync(path.join(dir, PARTIAL), JSON.stringify(indexOver(frames(10, 16))));
    const u = list.update({ composition: behind(), decks: {} });
    expect(u.kind).toBe("patch");
    expect(u.changed).toBeGreaterThanOrEqual(89);
    expect(kindsAt(120)).toEqual(["picture", "picture", "occluder"]);
    const exported = path.join(dir, "partial.export.jsonl");
    writeDrawList(
      behind(),
      dir,
      Array.from({ length: 180 }, (_, i) => i),
      exported,
      srcs,
    );
    const e = framesOf(exported);
    const p = list.frames().map((l) => JSON.parse(l) as unknown);
    for (let f = 0; f < 180; f++) expect(p[f], `frame ${f}`).toEqual(e[f]);
  });
});
