// The face box per click as CSS variables (src/deck/face-vars.ts, docs/deck-spec.md § Where the face is).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Sources } from "../src/compositor/types";
import { deckDiff } from "../src/changed";
import { faceBoxes, faceVarSlides, lastFaces, saveFaces, withFaces } from "../src/deck/face-vars";
import { segmentKey, segmentKeyBase, type KeySeg } from "../src/deck/hash";
import type { DeckClick, FaceBox } from "../src/deck/materialize";
import type { RegionBox } from "../src/regions/regions";
import type { Composition, Layer } from "../src/types/composition";
import type { FaceBoundsSample } from "../src/types/timeline";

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
};
const ctx = { sources, fps: 30 };
const deck: Layer = {
  name: "video",
  zIndex: 0,
  continuous: true,
  entries: [
    { startMs: 0, endMs: 10_000, component: "video", props: { src: "out/deck-main/main.mp4", layout: "full" } },
  ],
};
/** The camera in a band hole from 40% down, from 0 to `until` ms. */
const band = (until = 10_000): Layer => {
  const box: RegionBox = { x: 0, y: 0.4, w: 1, h: 0.6, r: 0, o: 1 };
  return {
    name: "pip-region",
    zIndex: 2.5,
    entries: [
      {
        startMs: 0,
        endMs: until,
        component: "pip",
        props: {
          src: "head.mp4",
          startMs: 0,
          atMs: 0,
          pos: "region:host",
          regionKeys: [{ ms: 0, box }],
          regionFromMs: 0,
        },
      },
    ],
  };
};
const comp = (layers: Layer[]): Composition => ({ durationMs: 10_000, width: 1080, height: 1920, theme, layers });
/** The face at x 45%, y 20% of the recording, 10% × 20% of it, until 5 s; then 10 points to the right. */
const faces: Record<string, FaceBoundsSample[]> = {
  "head.mp4": Array.from({ length: 20 }, (_, i) => ({
    timeMs: i * 500,
    faces: [{ x: i * 500 < 5000 ? 0.45 : 0.55, y: 0.2, width: 0.1, height: 0.2 }],
  })),
};
const click = (atMs: number, slide: number, k = 0): DeckClick => ({ atMs, slide, click: k });

describe("the face box per click", () => {
  it("is the face through the hole's crop, in canvas %, a quarter point at a time", () => {
    const [box] = faceBoxes(comp([structuredClone(deck), band()]), ctx, faces, [click(1000, 2)], () => true);
    // the 16:9 recording covers a 1080 × 1152 band: scale 1152/2160, its middle 2025 px wide shown
    const k = 1152 / 2160;
    const crop = (3840 - 1080 / k) / 2;
    expect(box).toBeDefined();
    expect(box!.x).toBeCloseTo((((0.45 * 3840 - crop) * k) / 1080) * 100, 0);
    expect(box!.y).toBeCloseTo(((768 + 0.2 * 2160 * k) / 1920) * 100, 0);
    expect(box!.w).toBeCloseTo(((0.1 * 3840 * k) / 1080) * 100, 0);
    expect(box!.h).toBeCloseTo(((0.2 * 2160 * k) / 1920) * 100, 0);
    for (const v of Object.values(box!)) expect(v * 4).toBe(Math.round(v * 4));
  });

  it("each click samples the face as it starts; only the slides that ask get one; none without a camera", () => {
    const clicks = [click(0, 1), click(1000, 2), click(6000, 2, 1), click(8000, 3)];
    const boxes = faceBoxes(comp([structuredClone(deck), band(7000)]), ctx, faces, clicks, (n) => n === 2);
    expect(boxes[0]).toBeUndefined();
    expect(boxes[1]).toBeDefined();
    expect(boxes[2]!.x).toBeGreaterThan(boxes[1]!.x);
    expect(boxes[2]!.y).toBe(boxes[1]!.y);
    // slide 3 isn't asked; asked, there is no camera on screen at 8 s
    expect(boxes[3]).toBeUndefined();
    expect(faceBoxes(comp([structuredClone(deck), band(7000)]), ctx, faces, clicks, () => true)[3]).toBeUndefined();
  });

  it("is measured on the slide when the camera goes full frame less than a second after the click", () => {
    // the deck (and the camera in its band) until 6 s, then `active head`: the camera itself, full frame
    const deckTo6 = structuredClone(deck);
    deckTo6.entries[0].endMs = 6000;
    deckTo6.entries.push({
      startMs: 6000,
      endMs: 10_000,
      component: "video",
      props: { src: "head.mp4", layout: "full", sourceStartMs: 6000 },
    });
    const layers = [deckTo6, band(6000)];
    const [late] = faceBoxes(comp(layers), ctx, faces, [click(5500, 2)], () => true, "out/deck-main/main.mp4");
    // in the band, as the first test: not the full frame's 20%
    const k = 1152 / 2160;
    expect(late!.y).toBeCloseTo(((768 + 0.2 * 2160 * k) / 1920) * 100, 0);
    expect(late!.h).toBeCloseTo(((0.2 * 2160 * k) / 1920) * 100, 0);
  });

  it("goes in the click's segment key, and the next one's (it starts from that state): no other key moves", () => {
    const base = segmentKeyBase(undefined, 1080, 1920, "", 30);
    const segs = (face?: FaceBox): KeySeg[] => [
      { click: { slide: 1, click: 0 }, frames: ["a"], settled: true },
      { click: { slide: 2, click: 0, ...(face ? { face } : {}) }, frames: ["b"], settled: true },
      { click: { slide: 2, click: 1 }, frames: ["c"], settled: true },
      { click: { slide: 3, click: 0 }, frames: ["d"], settled: true },
    ];
    const keys = (s: KeySeg[]) => s.map((_, i) => segmentKey(base, s, i));
    const none = keys(segs());
    const a = keys(segs({ x: 40, y: 52, w: 19, h: 12 }));
    const b = keys(segs({ x: 45, y: 52, w: 19, h: 12 }));
    expect(a[0]).toBe(none[0]);
    expect(a[1]).not.toBe(none[1]);
    expect(b[1]).not.toBe(a[1]);
    expect(b[2]).not.toBe(a[2]);
    expect(b[3]).toBe(a[3]);
    expect(keys(segs({ x: 40, y: 52, w: 19, h: 12 }))).toEqual(a);
  });

  it("a moved box is a change for --changed, over that click's stretch", () => {
    const a = [click(0, 1), click(1000, 2), click(3000, 3)];
    const b = withFaces(a, [undefined, { x: 40, y: 52, w: 19, h: 12 }, undefined]);
    expect(deckDiff(a, b, 5000)).toEqual([[1000, 5000]]);
    expect(deckDiff(b, b, 5000)).toEqual([]);
  });

  it("is kept for the next compile by state and occurrence, so a retimed click keeps its box", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "face-vars-"));
    const video = path.join(dir, "main.mp4");
    const clicks = [click(0, 1), click(1000, 2), click(2000, 1), click(3000, 2)];
    const one = { x: 1, y: 2, w: 3, h: 4 };
    const two = { x: 5, y: 6, w: 7, h: 8 };
    expect(lastFaces(video, clicks)).toEqual([undefined, undefined, undefined, undefined]);
    saveFaces(video, clicks, [undefined, one, undefined, two]);
    const retimed = clicks.map((c) => ({ ...c, atMs: c.atMs + 250 }));
    expect(lastFaces(video, retimed)).toEqual([undefined, one, undefined, two]);
    expect(withFaces(retimed, lastFaces(video, retimed))[3]).toEqual({ ...retimed[3], face: two });
    fs.rmSync(dir, { recursive: true });
  });
});

describe("which slides get a face box", () => {
  const deckDir = (files: Record<string, string>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "face-slides-"));
    for (const [f, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      fs.writeFileSync(path.join(dir, f), body);
    }
    return path.join(dir, "slides.md");
  };
  const slides =
    "# One\n\n---\n\n# Two\n\n<style>\n.card { top: calc(var(--face-y, 30%) - 24%); }\n</style>\n\n---\n\n# Three\n";

  it("those whose own text uses a face variable; none when no slide does", () => {
    const wants = faceVarSlides(deckDir({ "slides.md": slides, "style.css": ".x { color: red }" }));
    expect([1, 2, 3].map((n) => wants?.(n))).toEqual([false, true, false]);
    expect(faceVarSlides(deckDir({ "slides.md": "# One\n\n---\n\n# Two\n" }))).toBeUndefined();
  });

  it("every slide, when a shared file (style.css, a component) uses one", () => {
    const wants = faceVarSlides(
      deckDir({ "slides.md": "# One\n\n---\n\n# Two\n", "style.css": ".above { top: var(--face-y); }" }),
    );
    expect([1, 2].map((n) => wants?.(n))).toEqual([true, true]);
    const viaComponent = faceVarSlides(
      deckDir({
        "slides.md": "# One\n",
        "components/Above.vue": "<template><div :style=\"{ top: 'var(--face-y)' }\" /></template>",
      }),
    );
    expect(viaComponent?.(1)).toBe(true);
  });
});
