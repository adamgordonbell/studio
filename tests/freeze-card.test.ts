// Freeze cards (docs/photo-cards.md § Freeze cards): `photo-card @freeze`, a photo card made from the camera's own
// frame, which starts as the live picture, punches into the card and returns to the live picture at its end.
import { describe, it, expect } from "vitest";
import { VERB_REGISTRY, parseCueArgs, FREEZE_SRC } from "../src/verb-registry";
import type { AnchorRef, Timeline } from "../src/types/timeline";
import type { ShapedLine } from "../src/compositor/type-layout";
import {
  FREEZE,
  CARD_THEME,
  cameraAt,
  liveCam,
  photoCardOps,
  towards,
  type LiveView,
  type PhotoCardProps,
} from "../src/compositor/photo-card";
import { validateAssets } from "../src/pipeline";
import type { Composition, LayerEntry } from "../src/types/composition";
import { cameraPictureAt, ensureFreezeFrame } from "../src/tools/freeze-frame";
import { storeDir } from "../src/store";
import { matteIndexFile } from "../src/tools/matte";
import { pictureHash } from "../src/lib/cache";
import { execFileSync } from "node:child_process";
import { applyPhotoCards } from "../src/photo-cards";
import { sourcesIn } from "../src/compositor/evaluate";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DrawOp, LookEffect, OccluderOp, TextOp } from "../src/compositor/types";

const anchor = { phrase: 0, index: 0 } as unknown as AnchorRef;
const W = 1920;
const H = 1080;
/** a 4K webcam frame, as the kubecon-promo take */
const IW = 3840;
const IH = 2160;

function shaped(text: string): ShapedLine {
  let x = 0;
  const glyphs = Array.from(text).map((ch, i) => {
    const g =
      ch === " " ? { id: 3, x } : { id: 40 + i, x, ink: [0, 0.7, 0.7, 0.7] as [number, number, number, number] };
    x += ch === " " ? 0.25 : 0.72;
    return g;
  });
  return { text, font: "Montserrat-Black.ttf", capEm: 0.7, glyphs };
}

/** A talking head over card space: a head and shoulders, centred. */
function head() {
  const cell = 10;
  const w = W / cell;
  const h = H / cell;
  const px = new Uint8Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const X = x * cell + 5;
      const Y = y * cell + 5;
      if ((X - 960) ** 2 + (Y - 480) ** 2 < 220 ** 2 || (Y > 700 && Math.abs(X - 960) < 520)) px[y * w + x] = 255;
    }
  return { w, h, cell, px: Buffer.from(px).toString("base64") };
}

describe("photo-card @freeze, the verb", () => {
  const card = (raw: string) =>
    VERB_REGISTRY["photo-card"].toAction(anchor, parseCueArgs(raw)) as unknown as Record<string, unknown>;

  it("takes @freeze for the image: in=freeze, out=unfreeze, the frame at the cue's start", () => {
    const a = card('@freeze "ADAM / GORDON BELL" big=2');
    expect(a.src).toBe(FREEZE_SRC);
    expect(a.lines).toEqual(["ADAM", "GORDON BELL"]);
    expect(a.in).toBe("freeze");
    expect(a.out).toBe("unfreeze");
    expect(a.freeze).toEqual({ atMs: 0 });
  });
  it("reads at= as seconds after the cue's start, and lets the other moves stand in", () => {
    expect(card('@freeze "A / B" at=0.4').freeze).toEqual({ atMs: 400 });
    expect(card('@freeze "A / B" at=-0.25').freeze).toEqual({ atMs: -250 });
    const whip = card('@freeze "A / B" out=whip in=zoom');
    expect(whip.out).toBe("whip");
    expect(whip.in).toBe("zoom");
  });
  it("refuses the freeze's arguments on a photo, and a bad at=", () => {
    expect(() => card('p.jpg "A / B" at=1')).toThrow(/at= is for @freeze/);
    expect(() => card('p.jpg "A / B" in=freeze')).toThrow(/@freeze/);
    expect(() => card('p.jpg "A / B" out=unfreeze')).toThrow(/@freeze/);
    expect(() => card('@freeze "A / B" at=soon')).toThrow(/at=/);
    expect(() => card('@freeze "A / B" in=unfreeze')).toThrow(/in=/);
  });
  it("is not a missing asset: compile reads the frame from the camera", () => {
    const timeline = {
      videos: {},
      actions: [{ verb: "photo-card", src: FREEZE_SRC }],
    } as unknown as Timeline;
    expect(() => {
      validateAssets(timeline, "/nowhere");
    }).not.toThrow();
  });
});

describe("photo-card @freeze, the live framing", () => {
  const card = { x: 0, y: 0, w: IW, h: IH };
  const full: LiveView = { crop: card, dst: { x: 0, y: 0, w: W, h: H } };

  it("maps card space onto the frame through the camera's crop and box", () => {
    // the card shows the whole frame and so does the camera: the identity
    const id = liveCam(full, card, W);
    expect(id.s).toBeCloseTo(1, 9);
    expect(id.d).toEqual([0, 0]);
    // the camera zoomed in 1.15 about the middle: card px land where the camera's picture puts them
    const zw = IW / 1.15;
    const zh = IH / 1.15;
    const zoomed: LiveView = { crop: { x: (IW - zw) / 2, y: (IH - zh) / 2, w: zw, h: zh }, dst: full.dst };
    const c = liveCam(zoomed, card, W);
    expect(c.s).toBeCloseTo(1.15, 9);
    expect(c.d[0] + 960 * c.s).toBeCloseTo(960, 6);
    // a card cropped to the right half: its left edge is the frame's middle under the full camera
    const half = liveCam(full, { x: IW / 2, y: 0, w: IW / 2, h: IH / 2 }, W);
    expect(half.s).toBeCloseTo(0.5, 9);
    expect(half.d[0]).toBeCloseTo(960, 9);
  });
  it("pulls one transform towards another, the scale in log space", () => {
    const a = { o: [960, 540] as [number, number], s: 1.2, d: [10, 0] as [number, number] };
    const b = { o: [0, 0] as [number, number], s: 1, d: [0, 0] as [number, number] };
    expect(towards(a, b, 0)).toBe(a);
    expect(towards(a, b, 1)).toBe(b);
    expect(towards(a, b, 0.5).s).toBeCloseTo(Math.sqrt(1.2), 9);
  });
});

describe("photo-card @freeze, the move", () => {
  const zw = IW / 1.1;
  const zh = IH / 1.1;
  const liveIn: LiveView = { crop: { x: (IW - zw) / 2, y: 0, w: zw, h: zh }, dst: { x: 0, y: 0, w: W, h: H } };
  const liveOut: LiveView = { crop: { x: 0, y: 0, w: IW, h: IH }, dst: { x: 0, y: 0, w: W, h: H } };
  const props = (over: Partial<PhotoCardProps> = {}): PhotoCardProps => ({
    src: "freeze.png",
    lines: ["ADAM", "GORDON BELL"],
    backLines: [0],
    big: [1],
    in: "freeze",
    out: "unfreeze",
    freeze: {
      atMs: 0,
      live: { in: liveIn, out: liveOut },
      effects: [{ type: "grade", gain: [1, 1, 1], black: 0, scale: 1 }],
    },
    shaped: [shaped("ADAM"), shaped("GORDON BELL")],
    matte: { src: "m.png", size: [IW, IH], person: [1000, 400, 1840, 1760], faces: [[1500, 500, 840, 840]] },
    grid: head(),
    plate: { src: "plate.png", how: "gemini" },
    vignette: { src: "v.png", size: [480, 270] },
    ...over,
  });
  const ctx = {
    width: W,
    height: H,
    fps: 30,
    sources: { "freeze.png": { width: IW, height: IH, fps: 0, still: true } },
  };
  const DUR = 2200;
  const entry = (p: PhotoCardProps): LayerEntry =>
    ({ startMs: 0, endMs: DUR, component: "photo-card", props: p }) as unknown as LayerEntry;
  const where = { z: 8, layer: "cards", entry: 0 };
  const looks = (o: DrawOp | OccluderOp) => o.effects.filter((e): e is LookEffect => e.type === "look");

  it("starts as the live picture: the frozen frame where the camera had it, its own grade, no lines", () => {
    const ops = photoCardOps(entry(props()), where, 0, ctx);
    expect(ops.some((o) => o.kind === "text")).toBe(false);
    const [frozen, plate] = ops as DrawOp[];
    // the frame whole under the plate, which is not yet shown
    expect(frozen.src).toBe("freeze.png");
    expect(plate.src).toBe("plate.png");
    expect(plate.opacity).toBe(0);
    // where the camera's crop puts the image: 1.1× about the middle, top-aligned
    const want = { x: -(IW - zw) / 2 / (zw / W), y: 0, w: W * 1.1, h: H * 1.1 };
    expect(frozen.dst.x).toBeCloseTo(want.x, 1);
    expect(frozen.dst.y).toBeCloseTo(want.y, 1);
    expect(frozen.dst.w).toBeCloseTo(want.w, 1);
    // the person at exactly the same place
    const person = ops.find((o) => o.kind === "occluder")!;
    expect(person.dst).toEqual(frozen.dst);
    // the picture's own grade and nothing of the card's look; no vignette yet
    expect(frozen.effects.map((e) => e.type)).toEqual(["grade"]);
    expect(ops.some((o) => o.kind !== "occluder" && o.kind !== "text" && (o as DrawOp).src === "v.png")).toBe(false);
  });
  it("flashes with the colour drained on the next frames, then regrades to the card's look", () => {
    const flash = photoCardOps(entry(props({ blur: false })), where, 1000 / 30, ctx);
    const [l] = looks(flash[0] as DrawOp);
    expect(l.exposure).toBeGreaterThan(0.5);
    expect(l.saturation).toBeLessThan(0.5);
    // and a white wash over the frame
    expect(flash.at(-1)).toMatchObject({ kind: "fill", color: "#FFFFFF" });
    expect(photoCardOps(entry(props()), where, 0, ctx).some((o) => o.kind === "fill")).toBe(false);
    const hold = photoCardOps(entry(props({ blur: false })), where, 1100, ctx);
    const plate = hold.find((o) => o.kind !== "text" && (o as DrawOp).src === "plate.png") as DrawOp;
    expect(plate.opacity).toBe(1);
    expect(looks(plate)).toEqual([
      {
        type: "look",
        exposure: CARD_THEME.grade.exposure,
        contrast: CARD_THEME.grade.contrast,
        saturation: CARD_THEME.grade.saturation,
      },
    ]);
    // the frame whole is gone once the layers have parted
    expect(hold.some((o) => o.kind !== "text" && (o as DrawOp).src === "freeze.png" && o.kind !== "occluder")).toBe(
      false,
    );
    const text = hold.filter((o): o is TextOp => o.kind === "text");
    expect(text).toHaveLength(2);
    expect(text.every((t) => t.opacity === 1)).toBe(true);
  });
  it("brings the lines in from bigger, after the flash", () => {
    const id = { o: [0, 0] as [number, number], s: 1, d: [0, 0] as [number, number] };
    const cam = (t: number) => cameraAt(props(), t, DUR / 1000, [960, 540], W, H, { in: id, out: id });
    expect(cam(0).lineOpacity).toBe(0);
    expect(cam(FREEZE.linesAt).lineFx).toBeCloseTo(1 + FREEZE.linesZoom, 6);
    expect(cam(FREEZE.linesAt + 0.05).lineOpacity).toBeCloseTo(0.5, 6);
    expect(cam(FREEZE.linesAt + FREEZE.linesS).lineFx).toBe(1);
    const early = photoCardOps(entry(props({ blur: false })), where, (FREEZE.linesAt + 0.05) * 1000, ctx);
    expect(early.find((o) => o.kind === "text")!.opacity).toBeCloseTo(0.5, 2);
  });
  it("ends where the live picture is at the card's end, in its own grade, dissolving into it", () => {
    const t = DUR - FREEZE.dissolveS * 500;
    const ops = photoCardOps(entry(props({ blur: false })), where, t, ctx);
    expect(ops.some((o) => o.kind === "text")).toBe(false);
    const frozen = ops[0] as DrawOp;
    expect(frozen.src).toBe("freeze.png");
    // the camera's crop at the end is the whole frame
    expect(frozen.dst).toEqual({ x: 0, y: 0, w: W, h: H });
    expect(looks(frozen)).toEqual([]);
    expect(frozen.layers?.[0].opacity).toBeCloseTo(0.5, 2);
    // and nothing after its end
    expect(photoCardOps(entry(props()), where, DUR, ctx)).toEqual([]);
  });
  it("keeps the lines title-safe through the whole hold, not only at its ends", () => {
    const p = props({ blur: false });
    const e = entry(p);
    for (let t = Math.max(FREEZE.inS, FREEZE.linesAt + FREEZE.linesS); t <= DUR / 1000 - FREEZE.outS; t += 1 / 30) {
      for (const o of photoCardOps(e, where, t * 1000, ctx)) {
        if (o.kind !== "text") continue;
        // the test's capitals are 0.7 em tall
        expect(o.y - 0.7 * o.size).toBeGreaterThanOrEqual(FREEZE.margin * H - 0.5);
        expect(o.y).toBeLessThanOrEqual((1 - FREEZE.margin) * H + 0.5);
      }
    }
  });
  it("leaves a photo card's camera alone", () => {
    const c = cameraAt(props({ freeze: undefined, in: "cut", out: "cut" }), 0.1, 2.2, [960, 540], W, H);
    expect(c.live).toBeUndefined();
    expect(c.look).toBeUndefined();
  });
});

describe("photo-card @freeze, which picture it freezes", () => {
  const theme = {
    fg: "#fff",
    bg: "#000",
    accent: "#000",
    secondary: "#000",
    primary: "#000",
    panelBg: "#000",
    titleBg: "#000",
    titleText: "#fff",
    font: "Inter",
  };
  const face = { x: 0.38, y: 0.26, width: 0.24, height: 0.42 };
  // the deck (materialized: an mp4 under out/deck-main/) is the picture, the camera a corner PiP on it
  const deckVideo = "out/deck-main/main.mp4";
  const composition = {
    durationMs: 10_000,
    width: W,
    height: H,
    theme,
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
            props: { src: deckVideo, layout: "full", sourceStartMs: 0 },
          },
        ],
      },
      {
        name: "pip",
        zIndex: 9,
        entries: [
          {
            startMs: 0,
            endMs: 10_000,
            component: "pip",
            props: { src: "head.mp4", faceBounds: face, startMs: 0, pipPos: "br" },
          },
        ],
      },
    ],
  } as unknown as Composition;
  const sources = {
    [deckVideo]: { width: W, height: H, fps: 30, frames: 300 },
    "head.mp4": { width: W, height: H, fps: 30, frames: 300 },
  };

  it("freezes the camera, not the deck that is the picture", () => {
    const pic = cameraPictureAt(composition, 30, { sources, fps: 30 });
    expect(pic?.src).toBe("head.mp4");
  });
});

describe("photo-card @freeze under an overlay that starts with it", () => {
  it("reads the camera's frame: the overlay's image is probed with the rest (compile threw: no source info for the png)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "freeze-overlay-"));
    execFileSync("ffmpeg", [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=3"],
      ...["-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", path.join(dir, "head.mp4")],
    ]);
    fs.mkdirSync(path.join(dir, "labels"));
    execFileSync("ffmpeg", [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", "color=red@0.5:s=200x60,format=rgba"],
      ...["-frames:v", "1", path.join(dir, "labels", "l1.png")],
    ]);
    const card = { startMs: 1000, endMs: 2500, component: "photo-card", props: { src: FREEZE_SRC, lines: ["A"] } };
    const composition = {
      durationMs: 3000,
      width: 320,
      height: 180,
      theme: CARD_THEME,
      layers: [
        {
          name: "video",
          zIndex: 0,
          continuous: true,
          entries: [{ startMs: 0, endMs: 3000, component: "video", props: { src: "head.mp4", sourceStartMs: 0 } }],
        },
        {
          name: "overlay+graphic",
          zIndex: 5,
          entries: [{ startMs: 1000, endMs: 2000, component: "overlay", props: { src: "labels/l1.png", pos: "full" } }],
        },
        { name: "photo-card", zIndex: 8, entries: [card] },
      ],
    } as unknown as Composition;
    const frame = ensureFreezeFrame(composition, card as LayerEntry, 0, {
      projectDir: dir,
      analysisDir: path.join(dir, "analysis"),
    });
    expect(frame?.src).toBe("head.mp4");
    expect(fs.existsSync(frame!.file)).toBe(true);
  }, 30_000);
});

describe("photo-card @freeze with the recording's matte in the analysis store", () => {
  it("reads the matte frame from the store's directory, beside its index (compile threw: no such file)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "freeze-matte-"));
    execFileSync("ffmpeg", [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=3"],
      ...["-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", path.join(dir, "head.mp4")],
    ]);
    const analysisDir = path.join(dir, "analysis");
    const store = storeDir(analysisDir, pictureHash(path.join(dir, "head.mp4")));
    fs.mkdirSync(store, { recursive: true });
    execFileSync("ffmpeg", [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", "color=gray:s=160x90:r=30:d=3"],
      ...["-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", path.join(store, "person.balanced.0.mp4")],
    ]);
    const t = Array.from({ length: 90 }, (_, i) => Math.round((i * 1000) / 30));
    fs.writeFileSync(
      matteIndexFile(store, "balanced"),
      JSON.stringify({
        version: 1,
        analyser: "test",
        quality: "balanced",
        name: "person",
        video: "head.mp4",
        hash: "x",
        size: [160, 90],
        ranges: [[0, 3000]],
        chunks: [{ file: "person.balanced.0.mp4", rate: 30, t }],
      }),
    );
    const card = { startMs: 1000, endMs: 2500, component: "photo-card", props: { src: FREEZE_SRC, lines: ["A"] } };
    const composition = {
      durationMs: 3000,
      width: 320,
      height: 180,
      theme: CARD_THEME,
      layers: [
        {
          name: "video",
          zIndex: 0,
          continuous: true,
          entries: [{ startMs: 0, endMs: 3000, component: "video", props: { src: "head.mp4", sourceStartMs: 0 } }],
        },
        { name: "photo-card", zIndex: 8, entries: [card] },
      ],
    } as unknown as Composition;
    const frame = ensureFreezeFrame(composition, card as LayerEntry, 0, { projectDir: dir, analysisDir });
    expect(frame?.matte).toBeDefined();
    expect(fs.existsSync(frame!.matte!)).toBe(true);
  }, 30_000);
});

describe("photo-card @freeze with no camera on screen", () => {
  it("is left out of the composition, so nothing later reads the literal @freeze as a file (studio still probed it)", () => {
    const composition = {
      durationMs: 10_000,
      width: W,
      height: H,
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
          name: "photo-card",
          zIndex: 8,
          entries: [
            { startMs: 1000, endMs: 3000, component: "photo-card", props: { src: FREEZE_SRC, lines: ["A", "B"] } },
          ],
        },
      ],
    } as unknown as Composition;
    const logs: string[] = [];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "freeze-"));
    const out = applyPhotoCards(composition, {
      projectDir: dir,
      outDir: path.join(dir, "out"),
      log: (s) => logs.push(s),
    });
    expect(out.layers.flatMap((l) => l.entries).filter((e) => e.component === "photo-card")).toEqual([]);
    expect(logs.join("\n")).toMatch(/no camera on screen/);
    expect(sourcesIn(out).video).not.toContain(FREEZE_SRC);
  });
});
