// A deck's behind pass (<Behind>) and holes drawn as cut-outs (<Hole cutout>): docs/deck-spec.md § Layers in a hole.
import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import { blankPng } from "../src/deck/browser";
import { evaluateFrame } from "../src/compositor/evaluate";
import type { MatteIndex } from "../src/compositor/matte";
import type { DrawOp, OccluderOp, Op, Sources } from "../src/compositor/types";
import { attachDeckBehind, attachDeckOver, BEHIND_Z } from "../src/deck/over";
import { holeCutWindows, type RegionBox } from "../src/regions/regions";
import type { Composition, Layer } from "../src/types/composition";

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
  "out/deck-main/main.mp4": { width: 1080, height: 1920, fps: 30, frames: 3000 },
  "out/deck-main/main.behind.webm": { width: 1080, height: 1920, fps: 30, frames: 3000 },
};
const INDEX = "out/analysis/abc.person.json";
const index: MatteIndex = {
  version: 1,
  analyser: "test",
  name: "person",
  video: "head.mp4",
  hash: "abc",
  size: [1920, 1080],
  ranges: [[9500, 20500]],
  chunks: [{ file: "abc.person.0.mp4", rate: 30, t: Array.from({ length: 300 }, (_, i) => 10000 + (i * 1000) / 30) }],
};
const ctx = { sources, mattes: { [INDEX]: index } };
const comp = (layers: Layer[]): Composition => ({ durationMs: 10_000, width: 1080, height: 1920, theme, layers });
const deck: Layer = {
  name: "video",
  zIndex: 0,
  continuous: true,
  entries: [
    { startMs: 0, endMs: 10_000, component: "video", props: { src: "out/deck-main/main.mp4", layout: "full" } },
  ],
};
/** The camera in the deck's hole: a bottom band from 40%, `cut` its cut-out line. */
const hole = (cut?: number, mattes = true): Layer => {
  const box: RegionBox = { x: 0, y: 0.4, w: 1, h: 0.6, r: 0, o: 1, ...(cut ? { cut } : {}) };
  return {
    name: "pip-region",
    zIndex: 2.5,
    entries: [
      {
        startMs: 0,
        endMs: 10_000,
        component: "pip",
        props: {
          src: "head.mp4",
          startMs: 10_000,
          atMs: 0,
          pos: "region:host",
          regionKeys: [{ ms: 0, box }],
          regionFromMs: 0,
          ...(mattes ? { mattes: { person: INDEX } } : {}),
        },
      },
    ],
  };
};
const kinds = (ops: Op[]) => ops.map((o) => `${o.kind ?? "picture"}${(o as DrawOp).decodeOnly ? "(decode)" : ""}`);

describe("the deck's behind pass", () => {
  it("is laid just above the camera in its hole, marked behind the person; the over pass stays at z 6", () => {
    const c = comp([structuredClone(deck)]);
    attachDeckOver(c, { "out/deck-main/main.mp4": "out/deck-main/main.over.webm" });
    attachDeckBehind(c, { "out/deck-main/main.mp4": "out/deck-main/main.behind.webm" });
    expect(c.layers.map((l) => [l.name, l.zIndex])).toEqual([
      ["video", 0],
      ["deck-behind", BEHIND_Z],
      ["deck-over", 6],
    ]);
    const behind = c.layers[1].entries[0];
    expect(behind.props).toMatchObject({ src: "out/deck-main/main.behind.webm", behind: ["person"] });
    expect(c.layers[2].entries[0].props.behind).toBeUndefined();
  });

  it("the person is drawn again over it", () => {
    const c = comp([structuredClone(deck), hole()]);
    attachDeckBehind(c, { "out/deck-main/main.mp4": "out/deck-main/main.behind.webm" });
    const ops = evaluateFrame(c, 30, ctx).ops;
    expect(kinds(ops)).toEqual(["picture", "picture", "picture", "occluder"]);
    expect((ops[3] as OccluderOp).src).toBe("head.mp4");
  });
});

describe("a hole drawn as a cut-out", () => {
  it("all of it: the camera's picture only decodes, and its person is drawn", () => {
    const ops = evaluateFrame(comp([structuredClone(deck), hole(1)]), 30, ctx).ops;
    expect(kinds(ops)).toEqual(["picture", "picture(decode)", "occluder"]);
    const cam = ops[1] as DrawOp;
    expect((ops[2] as OccluderOp).dst).toEqual(cam.dst);
  });

  it("above a line: the picture below it, its top edge faded, and the whole person over it", () => {
    const full = evaluateFrame(comp([structuredClone(deck), hole()]), 30, ctx).ops[1] as DrawOp;
    const ops = evaluateFrame(comp([structuredClone(deck), hole(0.25)]), 30, ctx).ops;
    expect(kinds(ops)).toEqual(["picture", "picture", "occluder"]);
    const below = ops[1] as DrawOp;
    const line = (0.4 + 0.25 * 0.6) * 1920;
    expect(below.dst.y).toBeCloseTo(line, 2);
    expect(below.dst.y + below.dst.h).toBeCloseTo(full.dst.y + full.dst.h, 2);
    // the crop keeps the picture where it was: the same source rows land on the same frame rows
    expect(below.crop.y + below.crop.h).toBeCloseTo(full.crop.y + full.crop.h, 2);
    expect(below.fade?.top).toBeGreaterThan(0);
    expect((ops[2] as OccluderOp).dst).toEqual(full.dst);
  });

  it("follows the region's keys on the composition's clock, for an entry that starts late", () => {
    const late = hole();
    const e = late.entries[0];
    e.startMs = 1000;
    e.props.startMs = 11_000;
    e.props.atMs = 1000;
    e.props.regionFromMs = 1000;
    const box = (cut?: number): RegionBox => ({ x: 0, y: 0.4, w: 1, h: 0.6, r: 0, o: 1, ...(cut ? { cut } : {}) });
    e.props.regionKeys = [
      { ms: 0, box: box() },
      { ms: 1500, box: box(1) },
    ];
    const at = (frame: number) => kinds(evaluateFrame(comp([structuredClone(deck), late]), frame, ctx).ops);
    expect(at(40)).toEqual(["picture", "picture"]);
    expect(at(60)).toEqual(["picture", "picture(decode)", "occluder"]);
  });

  it("without a matte the camera is drawn whole", () => {
    expect(kinds(evaluateFrame(comp([structuredClone(deck), hole(1, false)]), 30, ctx).ops)).toEqual([
      "picture",
      "picture",
    ]);
  });

  it("with a behind pass too: one person, over the pass", () => {
    const c = comp([structuredClone(deck), hole(1)]);
    attachDeckBehind(c, { "out/deck-main/main.mp4": "out/deck-main/main.behind.webm" });
    expect(kinds(evaluateFrame(c, 30, ctx).ops)).toEqual(["picture", "picture(decode)", "picture", "occluder"]);
  });

  it("the windows where some hole is cut out, for the matte", () => {
    const box = (cut?: number): RegionBox => ({ x: 0, y: 0, w: 1, h: 1, r: 0, o: 1, ...(cut ? { cut } : {}) });
    const file = {
      fps: 30,
      keys: [
        { f: 0, regions: { host: box() } },
        { f: 30, regions: { host: box(0.2) } },
        { f: 60, regions: { host: box(1) } },
        { f: 90, regions: {} },
        { f: 120, regions: { host: box(1) } },
      ],
    };
    expect(holeCutWindows({ main: file })).toEqual([
      [1000, 3000],
      [4000, Number.MAX_SAFE_INTEGER],
    ]);
  });
});

describe("an alpha pass's frame with nothing on screen", () => {
  it("is written as a blank PNG of the frame's size, not grabbed", () => {
    const png = blankPng(9, 4);
    expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    // IHDR: 9 × 4, 8-bit RGBA
    expect(png.readUInt32BE(16)).toBe(9);
    expect(png.readUInt32BE(20)).toBe(4);
    expect([png[24], png[25]]).toEqual([8, 6]);
    // every chunk's CRC checks out, and the pixels are all transparent
    let at = 8;
    let idat = Buffer.alloc(0);
    while (at < png.length) {
      const len = png.readUInt32BE(at);
      const body = png.subarray(at + 4, at + 8 + len);
      if (typeof zlib.crc32 === "function") expect(png.readUInt32BE(at + 8 + len)).toBe(zlib.crc32(body));
      if (body.subarray(0, 4).toString("latin1") === "IDAT") idat = Buffer.concat([idat, body.subarray(4)]);
      at += 12 + len;
    }
    const raw = zlib.inflateSync(idat);
    expect(raw.length).toBe((9 * 4 + 1) * 4);
    expect(raw.every((b) => b === 0)).toBe(true);
  });
});
