/**
 * The 2.5D camera move (docs/parallax.md): the markup (`camera push parallax= dof= rack= drift=`), the zoom split into
 * a room plane and a person plane, the three ops evaluate() draws, and what compile asks for.
 */
import { describe, it, expect } from "vitest";
import { evaluateFrame } from "../src/compositor/evaluate";
import type { MatteIndex } from "../src/compositor/matte";
import { EDGES, shiftCovering } from "../src/compositor/parallax";
import { cameraDepth } from "../src/compositor/video-geometry";
import { resolve } from "../src/compiler/resolve";
import { VERB_REGISTRY } from "../src/verb-registry";
import { depthWindows } from "../src/parallax";
import { planZoomTrack, stampZoom } from "../src/planner/zoom";
import { fillFailedWarning, flatReason, matchFor, sampleTimes, windowTimes, type PlateMeta } from "../src/tools/plate";
import { parseDepthMove, type ZoomSegment } from "../src/types/timeline";
import { zoomPartsAt } from "../src/zoom";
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
  "plate.png": { width: 1920, height: 1080, fps: 0, still: true },
  "text.png": { width: 1920, height: 1080, fps: 0, still: true },
  "far.png": { width: 1920, height: 1080, fps: 0, still: true },
  "near.png": { width: 1920, height: 1080, fps: 0, still: true },
};
const INDEX = ".studio/analysis/abc.person.balanced.json";
const index: MatteIndex = {
  version: 1,
  analyser: "test",
  name: "person",
  video: "head.mp4",
  hash: "abc",
  size: [1920, 1080],
  ranges: [[9500, 20500]],
  chunks: [{ file: "abc.person.0.mp4", rate: 30, t: Array.from({ length: 330 }, (_, i) => 9500 + (i * 1000) / 30) }],
};
const PUSH: ZoomSegment = {
  type: "breathe",
  startMs: 0,
  endMs: 10_000,
  amount: 0.06,
  periodMs: 10_000,
  initialPhase: 0,
  push: { startMs: 0, endMs: 10_000 },
  depth: { parallax: 0.3, dof: 5, rackS: 2 },
  windowStartMs: 0,
};
const camera = (props: Record<string, unknown> = {}): Layer => ({
  name: "video",
  zIndex: 0,
  continuous: true,
  entries: [
    {
      startMs: 0,
      endMs: 10_000,
      component: "video",
      props: {
        src: "head.mp4",
        layout: "full",
        sourceStartMs: 10_000,
        zoomSegments: [PUSH],
        mattes: { person: INDEX },
        plate: { src: "plate.png", gain: [1.02, 1, 0.98] },
        ...props,
      },
    },
  ],
});
const comp = (layers: Layer[]): Composition => ({ durationMs: 10_000, width: 1920, height: 1080, theme, layers });
const ctx = { sources, mattes: { [INDEX]: index } };
const kinds = (ops: Op[]) =>
  ops.map((o) => (o.kind ?? "picture") + (o.kind !== "caption" && "plane" in o && o.plane ? `:${o.plane}` : ""));

describe("markup", () => {
  it("parallax=, dof=, rack= and drift= make a depth move; bad values stop the compile", () => {
    const get = (m: Record<string, string>) => (k: string) => m[k];
    expect(parseDepthMove(get({}))).toBeUndefined();
    expect(parseDepthMove(get({ parallax: "0.3" }))).toEqual({ parallax: 0.3 });
    expect(parseDepthMove(get({ dof: "on" }))).toEqual({ parallax: 0, dof: 5 });
    expect(parseDepthMove(get({ parallax: "0.3", dof: "8", rack: "2", drift: "0.02" }))).toEqual({
      parallax: 0.3,
      dof: 8,
      rackS: 2,
      drift: [0.02, 0],
    });
    expect(parseDepthMove(get({ dof: "off", parallax: "1" }))).toEqual({ parallax: 1 });
    expect(parseDepthMove(get({ parallax: "1.5" }))).toEqual({ parallax: 1.5 });
    expect(() => parseDepthMove(get({ parallax: "2.5" }))).toThrow(/parallax=/);
    expect(() => parseDepthMove(get({ parallax: "30%" }))).toThrow(/parallax=/);
    expect(() => parseDepthMove(get({ rack: "2" }))).toThrow(/rack= racks the focus/);
    expect(parseDepthMove(get({ parallax: "0.3", near: "off" }))).toEqual({ parallax: 0.3, near: false });
    expect(parseDepthMove(get({ parallax: "0.3", near: "auto" }))).toEqual({ parallax: 0.3 });
    expect(() => parseDepthMove(get({ near: "yes" }))).toThrow(/near=/);
  });

  it("`camera push` is a slowZoom push of 15% (docs/parallax.md § Moves), as a directive and as a cue", () => {
    const LOC = { start: { offset: 0, line: 1, column: 1 }, end: { offset: 0, line: 1, column: 1 } };
    const ast = {
      videos: [{ name: null, src: "host.mp4" }],
      blocks: [
        {
          items: [
            { type: "cue", anchor: "^", verb: "camera", rawArgs: "push parallax=0.3 dof=on", location: LOC },
            { type: "row", segments: [{ type: "text", value: "Hello world" }], cues: [] },
          ],
        },
      ],
    };
    const words = ["Hello", "world"].map((text, i) => ({
      text,
      startMs: i * 200,
      endMs: i * 200 + 190,
      timestampMs: i * 200,
      confidence: 0.99,
    }));
    const tl = resolve(ast as never, words);
    expect(tl.phrases[0].directives.camera).toEqual({
      preset: "slowZoom",
      amount: 0.15,
      breathe: false,
      depth: { parallax: 0.3, dof: 5 },
      move: "push",
      ease: "in",
      aim: true,
    });
    const cue = VERB_REGISTRY.camera.toAction({ type: "word", index: 0 } as never, {
      _target: "push",
      amount: "0.04",
      parallax: "0.5",
    });
    expect(cue).toMatchObject({ preset: "slowZoom", amount: 0.04, breathe: false, depth: { parallax: 0.5 } });
  });
});

describe("the planes", () => {
  it("the planner carries the depth onto the zoom track, and a change of depth starts a new push", () => {
    const w = (startMs: number, endMs: number, depth?: { parallax: number }) => ({
      startMs,
      endMs,
      camera: { preset: "slowZoom" as const, amount: 0.06, breathe: false, ...(depth ? { depth } : {}) },
    });
    const track = planZoomTrack([], 20_000, [w(0, 10_000, { parallax: 0.3 }), w(10_000, 20_000)] as never);
    expect(track).toHaveLength(2);
    expect(track[0]).toMatchObject({ depth: { parallax: 0.3 }, windowStartMs: 0 });
    expect(track[1]).not.toHaveProperty("depth");
  });

  it("the person takes the whole push, the room 1 − parallax of it; punch-ins are shared", () => {
    const end = zoomPartsAt(10_000, [PUSH]);
    expect(end.breath).toBeCloseTo(1.06);
    expect(end.depth?.progress).toBeCloseTo(1);
    const d = cameraDepth(end.breath, end.depth!, 1.1);
    expect(d.bgScale).toBeCloseTo((1 + 0.06 * 0.7) * 1.1);
    // the rack: sharp at the start, the whole blur after rack= seconds
    expect(cameraDepth(1, { ...end.depth!, sinceMs: 0 }, 1).blur).toBe(0);
    expect(cameraDepth(1, { ...end.depth!, sinceMs: 1000 }, 1).blur).toBeCloseTo(2.5);
    expect(cameraDepth(1, { ...end.depth!, sinceMs: 2000 }, 1).blur).toBe(5);
    // drift: the room travels 1 − parallax as far
    const drift = cameraDepth(1.06, { move: { parallax: 0.5, drift: [0.02, 0] }, progress: 1, sinceMs: 0 }, 1);
    expect(drift.personShift).toEqual([0.02, 0]);
    expect(drift.bgShift).toEqual([0.01, 0]);
    // the near layer: as far past the person as the room falls short
    expect(drift.nearShift[0]).toBeCloseTo(0.03);
    expect(d.nearScale).toBeCloseTo((1 + 0.06 * 1.3) * 1.1);
  });

  it("a plane shifted past the frame's edge is held back so it still covers the frame", () => {
    const r = { x: -20, y: -10, w: 1960, h: 1100 };
    expect(shiftCovering(r, 100, 0, 1920, 1080).x).toBe(0);
    expect(shiftCovering(r, -100, 0, 1920, 1080).x).toBe(-40);
    expect(shiftCovering(r, 5, 5, 1920, 1080)).toEqual({ x: -15, y: -5, w: 1960, h: 1100 });
  });
});

describe("evaluate", () => {
  it("draws the room, the plate through the grown matte, and the person through the eroded one", () => {
    const ops = evaluateFrame(comp([camera()]), 150, ctx).ops; // 5 s in: halfway through the push
    expect(kinds(ops)).toEqual(["picture:room", "occluder:plate", "occluder:person"]);
    const [room, plate, person] = ops as [DrawOp, OccluderOp, OccluderOp];
    // the person is bigger than the room: it has come forward
    expect(person.dst.w).toBeGreaterThan(room.dst.w);
    expect(person.src).toBe("head.mp4");
    expect(plate).toMatchObject({ src: "plate.png", still: true, srcTimeMs: 0, dst: room.dst });
    // the plate's crop is the room's, in the plate's pixels (half the recording's)
    expect(plate.crop.w).toBeCloseTo(room.crop.w / 2, 2);
    expect(plate.matte.grow).toBeGreaterThan(EDGES.plateGrow);
    expect(person.matte.grow).toBeLessThan(0);
    expect(person.matte.src).toBe(".studio/analysis/abc.person.0.mp4");
    // the room is blurred (the rack is done at 5 s), the person is not
    expect(room.effects.some((e) => e.type === "blur")).toBe(true);
    expect(person.effects.some((e) => e.type === "blur")).toBe(false);
    // the plate's match gain is a grade on it
    expect(plate.effects.find((e) => e.type === "grade")).toMatchObject({ gain: [1.02, 1, 0.98], black: 6, scale: 1 });
  });

  it("is the slow zoom's one op without a plate, without a matte frame, or mid-analysis gap", () => {
    expect(kinds(evaluateFrame(comp([camera({ plate: undefined })]), 150, ctx).ops)).toEqual(["picture"]);
    expect(kinds(evaluateFrame(comp([camera({ mattes: undefined })]), 150, ctx).ops)).toEqual(["picture"]);
    // 9 s in plays the recording at 19 s… analysed to 20.5 s; at a time outside it there is no matte frame
    const later = camera({ sourceStartMs: 30_000 });
    expect(kinds(evaluateFrame(comp([later]), 150, ctx).ops)).toEqual(["picture"]);
  });

  it("a layer behind the person sits between the room and the person, cut out at the person's plane", () => {
    const text: Layer = {
      name: "overlay",
      zIndex: 4,
      entries: [
        {
          startMs: 0,
          endMs: 10_000,
          component: "overlay",
          props: { src: "text.png", pos: "full", behind: ["person"] },
        },
      ],
    };
    const ops = evaluateFrame(comp([camera(), text]), 150, ctx).ops;
    expect(kinds(ops)).toEqual(["picture:room", "occluder:plate", "occluder:person", "picture", "occluder:person"]);
    const person = ops[2] as OccluderOp;
    const again = ops[4] as OccluderOp;
    expect(again.dst).toEqual(person.dst);
    expect(again.z).toBe(4);
  });
});

describe("near", () => {
  const withNear = () =>
    camera({ plate: { src: "far.png", gain: [1, 1, 1], near: { src: "plate.png", mask: "near.png" } } });

  it("hides the room's own picture of a near object and draws it in front of the person, nearer still", () => {
    const ops = evaluateFrame(comp([withNear()]), 150, ctx).ops;
    expect(kinds(ops)).toEqual([
      "picture:room",
      "occluder:plate",
      "occluder:plate",
      "occluder:person",
      "occluder:near",
    ]);
    const [room, hide, plate, person, near] = ops as [DrawOp, OccluderOp, OccluderOp, OccluderOp, OccluderOp];
    // the room behind both is the plate with the near object painted out
    expect(hide).toMatchObject({ src: "far.png", dst: room.dst });
    expect(plate.src).toBe("far.png");
    expect(hide.matte).toMatchObject({ src: "near.png", still: true, srcTimeMs: 0 });
    expect(hide.matte.grow).toBeGreaterThan(0);
    // the near layer is the plate as built, through the mask, bigger than the person
    expect(near).toMatchObject({ src: "plate.png", still: true });
    expect(near.matte).toMatchObject({ src: "near.png", still: true });
    expect(near.matte.grow).toBeLessThan(0);
    expect(near.dst.w).toBeGreaterThan(person.dst.w);
  });

  it("comes in front of a layer behind the person too", () => {
    const text: Layer = {
      name: "overlay",
      zIndex: 4,
      entries: [
        {
          startMs: 0,
          endMs: 10_000,
          component: "overlay",
          props: { src: "text.png", pos: "full", behind: ["person"] },
        },
      ],
    };
    const ops = evaluateFrame(comp([withNear(), text]), 150, ctx).ops;
    expect(kinds(ops).slice(-3)).toEqual(["picture", "occluder:person", "occluder:near"]);
  });
});

describe("compile", () => {
  it("asks for the matte over the windows the move with depth is drawn in", () => {
    expect(depthWindows(comp([camera()]))).toEqual([[0, 10_000]]);
    expect(depthWindows(comp([camera({ zoomSegments: [{ ...PUSH, depth: undefined }] })]))).toEqual([]);
  });

  it("a move with depth never reaches a deck: no plate is made of the slides (a punch held into the deck's stretch)", () => {
    // the punch from 2.34 s held to 26 s, as the camera before `active main` restates it on the deck's stretch
    const track: ZoomSegment[] = [{ ...PUSH, startMs: 2340, endMs: 26_000, windowStartMs: 2340 }];
    const video = (startMs: number, endMs: number, src: string) => ({
      startMs,
      endMs,
      component: "video" as const,
      props: {
        src,
        layout: "full" as const,
        sourceStartMs: startMs,
        camera: { preset: "slowZoom" as const, amount: 0.06, depth: { parallax: 0.3 } },
      },
    });
    const entries = [
      video(2340, 4460, "media/host.mp4"),
      video(4460, 26_000, "out/deck-main@0.6666666666666666x/main.mp4"),
    ];
    stampZoom(entries, track);
    expect(entries[0].props).toHaveProperty("zoomSegments.0.depth");
    expect(JSON.stringify(entries[1].props)).not.toContain("depth");
    const layer: Layer = { name: "video", zIndex: 0, continuous: true, entries };
    expect(depthWindows(comp([layer]))).toEqual([[2340, 4460]]);
  });

  it("samples the whole recording, three frames per window, and finds a stretch's match", () => {
    const s = sampleTimes(600_000);
    expect(s).toHaveLength(60);
    expect(s[0]).toBe(500);
    expect(sampleTimes(30_000)).toHaveLength(24);
    expect(windowTimes([[1000, 2000]])).toEqual([1150, 1500, 1850]);
    const meta = { matches: { "0-5000": [1, 1, 1], "5000-9000": [1.1, 1, 0.9] } } as unknown as PlateMeta;
    expect(matchFor(meta, 6000, 8000)).toEqual([1.1, 1, 0.9]);
    expect(matchFor(meta, 20_000, 21_000)).toBeUndefined();
  });

  it("draws flat, with its own reason, a stretch where the plate is not clean round the person", () => {
    const meta = {
      matches: { "0-5000": [1, 1, 1] },
      moved: ["5000-9000"],
      unusable: ["9000-12000"],
      fillFailed: "402 RESOURCE_EXHAUSTED",
    } as unknown as PlateMeta;
    expect(flatReason(meta, 1000, 4000)).toBeUndefined();
    expect(flatReason(meta, 6000, 8000)).toBe("moved");
    expect(flatReason(meta, 9500, 11_000)).toBe("unusable");
    expect(fillFailedWarning("head.mp4", meta.fillFailed!)).toMatch(/head\.mp4.*generated fill failed \(402/);
  });
});
