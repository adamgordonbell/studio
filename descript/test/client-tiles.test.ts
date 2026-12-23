/**
 * client-tiles.test.ts — which audio tiles a stretch needs, how each is asked for, and which part
 * of it is drawn; plus the painter's stand-in tile and the colours it mixes.
 */
import { beforeEach, describe, it, expect, vi } from "vitest";
import { binRange, blendColour, parseHex, peakWithin, SPECTRO_LUT, tilePieces, tileUrl } from "../client/tile-math.js";
import { invalidate, putTile, tileKey, tileSec } from "../client/peaks.js";
import { createTilePainter } from "../client/tile-painter.js";
import { freeEdge } from "../lib/edge-freedom.js";
import type { EdgeKind } from "../lib/tiling.js";
import { labelColour } from "../client/layers.js";
import type { PeakBin } from "../lib/audio/buffer-math.js";

describe("tile requests", () => {
  it("each kind reads its own route, on its own clock", () => {
    expect(tileUrl("p", "seq", "", 0, 1, "p", "")).toBe("/peaks?s0=512&s1=1024&n=512&ref=seq");
    expect(tileUrl("b", "seq", "", 0, 0, "r", "")).toBe("/blendpeaks?s0=0&s1=512&n=512&ref=seq&mode=rms");
    expect(tileUrl("s", "seq", "1", 9, 3, "p", "")).toBe("/peaks?s0=3&s1=4&n=512&track=1&ref=seq");
    expect(tileUrl("sr", "", "0", 9, 0, "p", "")).toBe("/peaks?s0=0&s1=1&n=512&track=0&raw=1");
    expect(tileUrl("S", "seq", "0", 9, 0, 64, "")).toBe("/spectro?s0=0&s1=1&n=512&bands=64&track=0&ref=seq");
    expect(tileUrl("p", "", "", 0, 0, "p", "cut & run")).toBe("/peaks?s0=0&s1=512&n=512&comp=cut%20%26%20run");
  });
});

describe("the tiles under a stretch", () => {
  it("covers it exactly, piece by piece", () => {
    expect(tilePieces(0.5, 2.25, 9)).toEqual([{ index: 0, a: 0.5, b: 1 }, { index: 1, a: 1, b: 2 }, { index: 2, a: 2, b: 2.25 }]);
  });

  it("does not ask for the tile that starts where the stretch ends", () => {
    expect(tilePieces(0, 1, 9)).toEqual([{ index: 0, a: 0, b: 1 }]);
    expect(tilePieces(1, 1, 9)).toEqual([]);
  });

  it("counts bins from the tile's own start, so a coarser tile lines up", () => {
    expect(binRange({ start: 0, sec: 4, bins: 512 }, 3, 3.5)).toEqual([384, 448]);
  });

  it("the peak ignores what is outside the stretch", () => {
    const bins: PeakBin[] = [[-0.9, 0.9], [-0.1, 0.2], [-0.3, 0.1], [-1, 1]];
    expect(peakWithin(bins, 10, 4, 11, 13)).toBe(0.3);
    expect(peakWithin(bins, 10, 4, 0, 99)).toBe(1);
    expect(peakWithin(bins, 10, 4, 20, 30)).toBe(0);
  });
});

describe("the painter", () => {
  const rects: number[][] = [];
  const ctx = { fillStyle: "", fillRect: (...r: number[]) => rects.push(r) } as unknown as CanvasRenderingContext2D;
  const src = { ref: "seq", track: "0", bucket: 9 }, box = { x: 0, y: 0, w: 512, h: 100 };
  const flat = (v: number): PeakBin[] => Array.from({ length: 512 }, () => [-v, v]);

  beforeEach(() => { invalidate("all"); rects.length = 0; vi.unstubAllGlobals(); });

  it("fetches what is missing, draws nothing, and repaints once it is in", async () => {
    const asked = vi.fn((_url: string) => Promise.resolve(new Response(JSON.stringify(flat(0.5)))));
    vi.stubGlobal("fetch", asked);
    const painter: { p?: ReturnType<typeof createTilePainter> } = {};
    await new Promise<void>((done) => {
      painter.p = createTilePainter(done);
      painter.p.wave(ctx, "s", src, 0, 1, box, "#fff", 1);
      expect(rects).toEqual([]);
    });
    painter.p!.wave(ctx, "s", src, 0, 1, box, "#fff", 1);
    expect(asked).toHaveBeenCalledTimes(1);
    expect(rects).toHaveLength(512);
    expect(painter.p!.peak("s", src, 0, 1)).toBe(0.5);
  });

  it("a tile asked for before an edit does not come in as the edited audio", async () => {
    const answer: ((v: number) => void)[] = [];
    vi.stubGlobal("fetch", () => new Promise<Response>((ok) => answer.push((v) => ok(new Response(JSON.stringify(flat(v)))))));
    let repaints = 0;
    const painter = createTilePainter(() => { repaints++; });
    const paint = () => painter.wave(ctx, "s", src, 0, 1, box, "#fff", 1);
    paint();
    invalidate({ s0: 0.4, s1: 0.6 }); // the edit, while the tile is on its way
    paint();
    expect(answer, "asked for again").toHaveLength(2);
    answer[0](0.9);
    await new Promise((r) => setTimeout(r));
    paint();
    expect(rects, "nothing drawn from the old audio").toEqual([]);
    expect(answer, "the second is still the one on its way").toHaveLength(2);
    answer[1](0.1);
    await vi.waitFor(() => expect(painter.peak("s", src, 0, 1)).toBe(0.1));
    expect(repaints).toBe(1);
  });

  it("draws the right part of a coarser tile meanwhile", () => {
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    const coarse = 7, bins = flat(0).map((b, i): PeakBin => (i >= 256 && i < 384 ? [-1, 1] : b));   // loud in [2, 3) of its 4 s
    expect(tileSec(coarse)).toBe(4);
    putTile("s", tileKey("s", "seq", "0", coarse, 0, "p"), bins);
    createTilePainter(() => {}).wave(ctx, "s", src, 2, 3, box, "#fff", 1);
    expect(rects).toHaveLength(128);
    expect(rects.every(([, , , h]) => h === 92)).toBe(true);
  });
});

describe("colours", () => {
  const two = ["#ff0000", "#0000ff"].map(parseHex);
  it("mixes the tracks by their share of the sound", () => {
    expect(blendColour([1, 0], two)).toBe("rgb(255,0,0)");
    expect(blendColour([0.5, 0.5], two)).toBe("rgb(128,0,128)");
    expect(blendColour([0, 0], two)).toBe("rgb(255,0,0)");
  });

  it("the spectrogram map only ever gets lighter", () => {
    const light = Array.from({ length: 256 }, (_, i) => 0.2126 * SPECTRO_LUT[i * 3] + 0.7152 * SPECTRO_LUT[i * 3 + 1] + 0.0722 * SPECTRO_LUT[i * 3 + 2]);
    expect(light.slice(1).every((v, i) => v >= light[i])).toBe(true);
    expect(light[0]).toBeLessThan(1);
  });

  it("a label kind keeps its colour, known or not", () => {
    expect(labelColour("word")).toEqual({ line: "#6fce6f", fill: "rgba(111,206,111,0.16)" });
    expect(labelColour("new-kind")).toEqual(labelColour("new-kind"));
  });
});

describe("a free word edge", () => {
  it("by neighbour: what it borders, and its level only when that is unknown", () => {
    const free = (kind?: EdgeKind, db?: number) => freeEdge("neighbour", { kind, db }, 6);
    expect([free("silence", 40), free("word", 0), free(undefined, 6), free(undefined, 7), free()]).toEqual([true, false, true, false, false]);
  });
  it("by level: the sound at it, whatever it borders", () => {
    const free = (kind?: EdgeKind, db?: number) => freeEdge("level", { kind, db }, 10);
    expect([free("silence", 40), free("word", 0), free("silence", 10), free("silence")]).toEqual([false, true, false, false]);
  });
});
