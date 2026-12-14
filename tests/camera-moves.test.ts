/**
 * The named camera moves (docs/parallax.md § Moves, § Exits): the presets and the one parser for `> camera …` as a
 * block directive and as a cue, the way back out the planner adds, and the framing (aim at the eyes, headroom).
 */
import { describe, it, expect } from "vitest";
import { cameraFromArgs, parseOrigin } from "../src/camera-moves";
import { resolve } from "../src/compiler/resolve";
import { VERB_REGISTRY, parseCueArgs } from "../src/verb-registry";
import { EXIT, planZoomTrack, type CameraCuts } from "../src/planner/zoom";
import { zoomPartsAt } from "../src/zoom";
import { cameraDepth, fullFrameCamera, headroom } from "../src/compositor/video-geometry";
import { parallaxOps } from "../src/compositor/parallax";
import type { BreatheSegment, CameraDirective, ZoomSegment } from "../src/types/timeline";
import type { DrawOp } from "../src/compositor/types";

const cam = (line: string) => cameraFromArgs(parseCueArgs(line));

/** `> camera <line>` as a block directive over "Hello world", through the compiler. */
function directive(line: string): CameraDirective | undefined {
  const LOC = { start: { offset: 0, line: 1, column: 1 }, end: { offset: 0, line: 1, column: 1 } };
  const ast = {
    videos: [{ name: null, src: "host.mp4" }],
    blocks: [
      {
        items: [
          { type: "cue", anchor: "^", verb: "camera", rawArgs: line, location: LOC },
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
  return resolve(ast as never, words).phrases[0].directives.camera;
}

describe("the moves", () => {
  it("push is 15% at parallax 1, aimed at the eyes, the mic arm left in the room", () => {
    expect(cam("push")).toEqual({
      preset: "slowZoom",
      amount: 0.15,
      breathe: false,
      depth: { parallax: 1, near: false },
      move: "push",
      ease: "in",
      aim: true,
    });
    // a small push keeps the near layer; near=auto keeps it on a big one
    expect(cam("push amount=0.06 parallax=0.6").depth).toEqual({ parallax: 0.6 });
    expect(cam("push near=auto").depth).toEqual({ parallax: 1 });
    // parallax=0 is a flat push
    expect(cam("push parallax=0")).not.toHaveProperty("depth");
  });

  it("punch is 35% in 8 frames, eased out and blurred, the room starting big enough to recede and still cover", () => {
    const p = cam("punch");
    expect(p).toMatchObject({ amount: 0.35, over: 0.27, ease: "out", move: "punch" });
    // the room's end, 1 + 0.35 × (1 − 1.5) = 0.825, is brought up to 1
    expect(p.preset === "slowZoom" && p.depth).toEqual({ parallax: 1.5, mblur: 1, room: [1.212, 1], near: false });
  });

  it("vertigo holds the person and brings the room from 1.6 to 1; arc drifts the person one way, the room the other", () => {
    expect(cam("vertigo")).toMatchObject({ amount: 0, depth: { room: [1.6, 1], near: false } });
    expect(cam("arc")).toMatchObject({
      amount: 0.1,
      depth: { room: [1.15, 1.15], drift: [0.12, 0], roomDrift: [-0.06, 0], free: true },
    });
    // the other way: the room follows the line's drift
    expect(cam("arc drift=-0.1")).toMatchObject({ depth: { drift: [-0.1, 0], roomDrift: [0.05, -0] } });
  });

  it("pullout's amount is how far out it starts, either sign", () => {
    expect(cam("pullout")).toMatchObject({ amount: -0.2, ease: "inout", move: "pullout" });
    expect(cam("pullout amount=0.3").amount).toBe(-0.3);
    expect(cam("pullout amount=-0.3").amount).toBe(-0.3);
  });

  it("an unknown move or a bad value stops the compile", () => {
    expect(() => cam("dolly")).toThrow(/camera dolly\?/);
    expect(() => cam("push ease=sideways")).toThrow(/ease=/);
    expect(() => cam("push amount=big")).toThrow(/amount=/);
    expect(() => cam("vertigo room=1.6")).toThrow(/room=/);
  });
});

describe("one parser for the directive and the cue", () => {
  it("a quoted origin in a block directive is the cue's origin (it was NaN, and the renderer crashed)", () => {
    expect(directive('push origin="55% 30%"')).toMatchObject({ origin: "55% 30%" });
    expect(directive("push origin=55%,30%")).toMatchObject({ origin: "55% 30%" });
    expect(directive("static origin=center")).toEqual({ preset: "static", origin: "center" });
    expect(() => directive('push origin="up there"')).toThrow(/origin=/);
    expect(parseOrigin("55 30")).toBe("55% 30%");
  });

  it("a negative amount= in a block directive is kept (the regex dropped it)", () => {
    expect(directive("slowZoom breathe=off amount=-0.2 zoom=1.25")).toMatchObject({ amount: -0.2, zoom: 1.25 });
  });

  it("the directive and the cue build the same camera", () => {
    const line = 'punch origin="50% 35%" parallax=0.8 sfx=off';
    const {
      anchor: _a,
      verb: _v,
      ...cue
    } = VERB_REGISTRY.camera.toAction({ type: "word", index: 0 } as never, {
      ...parseCueArgs(line),
    }) as unknown as Record<string, unknown>;
    const { sfx: _s, ...block } = directive(line)!;
    expect(cue).toEqual(block);
  });
});

// --- the planner's way out ---

const window = (startMs: number, endMs: number, line?: string) => ({
  startMs,
  endMs,
  ...(line ? { camera: cam(line) } : {}),
});
const cuts = (o: Partial<CameraCuts> = {}): CameraCuts => ({ cutsMs: [], coveredMs: [], pausesMs: [], ...o });
const breathes = (track: ZoomSegment[]) => track.filter((z): z is BreatheSegment => z.type === "breathe");

describe("exits", () => {
  it("a push held past its window to the next cut; the next camera starts there", () => {
    const warn: string[] = [];
    const track = breathes(
      planZoomTrack(
        [],
        40_000,
        [window(0, 10_000, "push"), window(10_000, 40_000, "static")] as never,
        cuts({ cutsMs: [14_000] }),
        (m) => warn.push(m),
      ),
    );
    expect(track[0]).toMatchObject({ startMs: 0, endMs: 14_000, push: { startMs: 0, endMs: 10_000 } });
    expect(track[1]).toMatchObject({ startMs: 14_000, amount: 0 });
    // held: still at its end framing just before the cut
    expect(zoomPartsAt(13_900, track).breath).toBeCloseTo(1.15);
    expect(warn).toEqual([]);
  });

  it("a push whose window ends on a cut resets there, as before", () => {
    const track = breathes(
      planZoomTrack(
        [],
        20_000,
        [window(0, 10_000, "push"), window(10_000, 20_000)] as never,
        cuts({ cutsMs: [10_050] }),
      ),
    );
    expect(track[0].endMs).toBe(10_000);
    expect(track).toHaveLength(2);
  });

  it("with no cut within 15 s, eases back out over 1.5 s from the next pause", () => {
    const track = breathes(
      planZoomTrack(
        [],
        60_000,
        [window(0, 10_000, "push"), window(10_000, 60_000, "static")] as never,
        cuts({ cutsMs: [40_000], pausesMs: [[11_200, 11_600]] }),
      ),
    );
    expect(track.map((z) => [z.startMs, z.endMs])).toEqual([
      [0, 11_200],
      [11_200, 11_200 + EXIT.outMs],
      [11_200 + EXIT.outMs, 60_000],
    ]);
    expect(track[1].push).toMatchObject({ ease: "inout", from: 1.15 });
    expect(zoomPartsAt(11_200, track).breath).toBeCloseTo(1.15);
    expect(zoomPartsAt(11_200 + EXIT.outMs / 2, track).breath).toBeCloseTo(1.075);
    expect(zoomPartsAt(11_200 + EXIT.outMs, track).breath).toBeCloseTo(1);
    // the way out keeps the push's planes
    expect(track[1].depth).toEqual({ parallax: 1, near: false });
  });

  it("hold= is how long it waits for a cut; the pause the window ends in starts the way out", () => {
    const track = breathes(
      planZoomTrack(
        [],
        40_000,
        [window(0, 10_000, "push hold=3"), window(10_000, 40_000, "static")] as never,
        // the next cut is 8 s off; the window ends on a paragraph's first word, after a pause
        cuts({ cutsMs: [18_000], pausesMs: [[9300, 9950]] }),
      ),
    );
    expect(track.map((z) => [z.startMs, z.endMs])).toEqual([
      [0, 9300],
      [9300, 9300 + EXIT.outMs],
      [9300 + EXIT.outMs, 40_000],
    ]);
    // the push finishes by the pause, so the way out starts from where it ended: no jump
    expect(track[0].push?.endMs).toBe(9300);
    expect(zoomPartsAt(9299, track).breath).toBeCloseTo(zoomPartsAt(9301, track).breath, 2);
  });

  it("a punch after a move goes on in from the framing it finds, over its own 0.27 s", () => {
    const track = breathes(
      planZoomTrack([], 30_000, [window(0, 10_000, "push"), window(10_000, 30_000, "punch")] as never, cuts()),
    );
    expect(track[1]).toMatchObject({ startMs: 10_000, push: { startMs: 10_000, endMs: 10_270, from: 1.15 } });
    expect(zoomPartsAt(10_000, track).breath).toBeCloseTo(1.15);
    expect(zoomPartsAt(10_270, track).breath).toBeCloseTo(1.35);
  });

  it("over= counts from where the move starts once the move before it lets go", () => {
    const track = breathes(
      planZoomTrack(
        [],
        30_000,
        [window(0, 10_000, "arc"), window(10_000, 30_000, "vertigo over=4")] as never,
        cuts({ cutsMs: [12_000] }),
      ),
    );
    expect(track[1].push).toMatchObject({ startMs: 12_000, endMs: 16_000 });
  });

  it("a pullout after a push starts where the push ended: in, out, in", () => {
    const track = breathes(
      planZoomTrack(
        [],
        30_000,
        [window(0, 10_000, "push"), window(10_000, 20_000, "pullout"), window(20_000, 30_000, "push")] as never,
        cuts(),
      ),
    );
    expect(track).toHaveLength(3);
    expect(zoomPartsAt(10_000, track).breath).toBeCloseTo(1.15);
    expect(zoomPartsAt(20_000, track).breath).toBeCloseTo(1);
    expect(zoomPartsAt(30_000, track).breath).toBeCloseTo(1.15);
  });

  it("an arc's way out brings both drifts and the room back to rest", () => {
    const track = breathes(
      planZoomTrack([], 30_000, [window(0, 10_000, "arc"), window(10_000, 30_000, "pullout")] as never, cuts()),
    );
    expect(track[1].depth).toMatchObject({ room: [1.15, 1], from: { drift: [0.12, 0], roomDrift: [-0.06, 0] } });
    const start = zoomPartsAt(10_000, track);
    const d0 = cameraDepth(start.breath, start.depth!, 1);
    expect(d0.personShift).toEqual([0.12, 0]);
    expect(d0.bgScale).toBeCloseTo(1.15);
    const end = zoomPartsAt(30_000, track);
    const d1 = cameraDepth(end.breath, end.depth!, 1);
    expect(d1.personShift[0]).toBeCloseTo(0);
    expect(d1.bgShift[0]).toBeCloseTo(0);
    expect(d1.bgScale).toBeCloseTo(1);
  });

  it("a camera the hold outlasts never shows, with a warning", () => {
    const warn: string[] = [];
    const track = breathes(
      planZoomTrack(
        [],
        30_000,
        [window(0, 10_000, "push"), window(10_000, 12_000, "static"), window(12_000, 30_000, "slowZoom")] as never,
        cuts({ cutsMs: [13_000] }),
        (m) => warn.push(m),
      ),
    );
    expect(track.map((z) => z.startMs)).toEqual([0, 13_000]);
    expect(warn.join()).toMatch(/camera at 10\.0 s never shows/);
  });

  it("a move that starts magnified off a cut is warned about; on a cut, or a punch, it is not", () => {
    const warn: string[] = [];
    const plan = (line: string, c: CameraCuts) =>
      planZoomTrack([], 20_000, [window(0, 5000), window(5000, 20_000, line)] as never, c, (m) => warn.push(m));
    plan("vertigo", cuts());
    expect(warn).toHaveLength(1);
    expect(warn[0]).toMatch(/camera vertigo at 5\.0 s starts magnified but not on a cut/);
    plan("vertigo", cuts({ cutsMs: [5000] }));
    plan("arc", cuts({ coveredMs: [[3000, 5000]] }));
    plan("punch", cuts());
    expect(warn).toHaveLength(1);
  });

  it("over= makes the push take that long, then hold", () => {
    const track = breathes(planZoomTrack([], 10_000, [window(0, 10_000, "punch")] as never));
    expect(track[0].push).toMatchObject({ startMs: 0, endMs: 270, ease: "out" });
    expect(zoomPartsAt(135, track).breath).toBeGreaterThan(1.3);
    expect(zoomPartsAt(5000, track).breath).toBeCloseTo(1.35);
  });

  it("plain slowZoom pushes are left as they were", () => {
    const track = breathes(
      planZoomTrack([], 20_000, [window(0, 10_000, "slowZoom breathe=off"), window(10_000, 20_000)] as never, cuts()),
    );
    expect(track[0]).toMatchObject({ endMs: 10_000, push: { startMs: 0, endMs: 10_000 } });
    expect(track[0]).not.toHaveProperty("aim");
  });
});

describe("framing", () => {
  const face = { x: 0.466, y: 0.3, width: 0.178, height: 0.316 };
  const props = (track: ZoomSegment[], camera?: CameraDirective) => ({
    zoomSegments: track,
    faceBounds: face,
    ...(camera ? { camera } : {}),
  });

  it("a move scales about the eyes, and keeps that framing while held under the next camera", () => {
    const track = planZoomTrack(
      [],
      20_000,
      [window(0, 10_000, "push"), window(10_000, 20_000, "static")] as never,
      cuts({ cutsMs: [15_000] }),
    );
    const c = fullFrameCamera(props(track, cam("push")), 5000, undefined);
    expect(c.originX).toBeCloseTo(55.5);
    expect(c.originY).toBeCloseTo(39.48);
    // held past its window: the static camera's centre 40% must not take over before the cut
    const held = fullFrameCamera(props(track, cam("static")), 12_000, undefined);
    expect([held.originX, held.originY]).toEqual([c.originX, c.originY]);
    expect(fullFrameCamera(props(track, cam("static")), 16_000, undefined).originY).toBe(40);
  });

  it("origin= on a move wins over the eyes", () => {
    const track = planZoomTrack([], 10_000, [window(0, 10_000, 'push origin="50% 45%"')] as never);
    const c = fullFrameCamera(props(track), 5000, undefined);
    expect([c.originX, c.originY]).toEqual([50, 45]);
  });

  it("headroom: the origin moves up as far as it must for the top of the head to stay in frame", () => {
    // the hair's top: 0.3 − 0.65 × 0.316 = 0.0946; at 1.15 the eyes are low enough already
    expect(headroom(39.48, face, 1.15)).toBeCloseTo(39.48);
    // an origin at 60% would push the head out at 1.6: it goes up to (0.0946 × 1.6 − 0.02) / 0.6
    expect(headroom(60, face, 1.6)).toBeCloseTo(((0.0946 * 1.6 - 0.02) / 0.6) * 100, 1);
    // the head's top, scaled about the clamped origin, lands at the headroom
    const o = headroom(60, face, 1.6) / 100;
    expect(o - (o - 0.0946) * 1.6).toBeCloseTo(0.02, 3);
    // a head already closer to the top than the headroom stays where it is: the move scales about its top
    const high = { ...face, y: 0.21 };
    const top = 0.21 - 0.65 * 0.316;
    const h = headroom(39.48, high, 1.15) / 100;
    expect(h - (h - top) * 1.15).toBeCloseTo(top, 3);
    expect(headroom(60, face, 1)).toBe(60);
  });
});

describe("framing in a 9:16 crop of a 16:9 recording (coverFrac)", () => {
  // the KubeCon desk take's punch segment: its median face box, and where the person matte puts the top of his hair
  // at its highest in that segment (3.5 s): 0.57 face heights above the box (0.53–0.64 over two takes)
  const face = { x: 0.467225, y: 0.292375, width: 0.18825, height: 0.33475 };
  const hairTop = 0.096;
  const vertical = (track: ZoomSegment[]) => ({ zoomSegments: track, faceBounds: face, coverFrac: 0.3164 });

  it("origin= on a punch is the point it scales about", () => {
    const track = planZoomTrack([], 10_000, [window(0, 10_000, 'punch amount=0.2 origin="50% 0%"')] as never);
    const c = fullFrameCamera(vertical(track), 5000, undefined);
    expect([c.originX, c.originY]).toEqual([50, 0]);
  });

  it("a punch keeps the top of the head in frame", () => {
    const track = planZoomTrack([], 10_000, [window(0, 10_000, "punch")] as never);
    const c = fullFrameCamera(vertical(track), 5000, undefined);
    expect(c.scale).toBeCloseTo(1.35);
    const o = c.originY / 100;
    expect(o - (o - hairTop) * c.scale).toBeGreaterThanOrEqual(0.01);
  });

  it("a punch aims at the eyes as the crop shows them, not the recording's middle", () => {
    const track = planZoomTrack([], 10_000, [window(0, 10_000, "punch amount=0.1")] as never);
    const c = fullFrameCamera(vertical(track), 5000, undefined);
    // the crop is the 31.6% of the width around the face: the face's middle is the crop's middle
    expect(c.originX).toBeCloseTo(50, 0);
    expect(c.originY).toBeCloseTo((face.y + face.height * 0.3) * 100, 1);
  });
});

describe("motion blur", () => {
  it("a punch zoom-blurs each plane by its change of scale while it moves, and not at rest", () => {
    const track = planZoomTrack([], 10_000, [window(0, 10_000, "punch")] as never);
    const before = fullFrameCamera(props(track), 0, undefined);
    expect(before.depth?.mblur?.person.zoom ?? 0).toBe(0);
    // strongest as it leaves rest (ease out), fading as it settles, and nothing once it holds
    const zooms = [34, 67, 134, 200].map((t) => fullFrameCamera(props(track), t, undefined).depth!.mblur!.person.zoom);
    expect(zooms[0]).toBeGreaterThan(0.03);
    for (let i = 1; i < zooms.length; i++) expect(zooms[i]).toBeLessThan(zooms[i - 1]);
    const held = fullFrameCamera(props(track), 5000, undefined);
    expect(held.depth?.mblur?.person).toEqual({ zoom: 0, drift: [0, 0] });
    // the room shrinks as the person comes in (parallax 1.5): it streaks too, by its own, smaller change
    const moving = fullFrameCamera(props(track), 34, undefined);
    expect(moving.depth!.mblur!.room.zoom).toBeGreaterThan(0.01);
    expect(moving.depth!.mblur!.room.zoom).toBeLessThan(moving.depth!.mblur!.person.zoom);
    // a punch has no drift: no directional blur
    expect(moving.depth!.mblur!.person.drift).toEqual([0, 0]);
    // with no matte, the person's one op still carries its zoom blur, about the centre it is given
    const person = { kind: undefined, src: "head.mp4", effects: [] } as unknown as DrawOp;
    const ops = parallaxOps({
      person,
      room: { crop: { x: 0, y: 0, w: 1, h: 1 }, dst: { x: 0, y: 0, w: 1, h: 1 } },
      depth: moving.depth!,
      zoomBlur: { cx: 1056, cy: 324, clear: 270, group: "video" },
      props: {},
      sources: {},
      W: 1920,
      H: 1080,
    });
    expect(ops).toHaveLength(1);
    const effects = (ops[0] as DrawOp).effects;
    expect(effects).toContainEqual(
      expect.objectContaining({ type: "zoomBlur", group: "video:zoom:person", cx: 1056, cy: 324, clear: 270 }),
    );
    expect(effects.some((e) => e.type === "blur")).toBe(false);
  });
  function props(track: ZoomSegment[]) {
    return { zoomSegments: track };
  }
});
