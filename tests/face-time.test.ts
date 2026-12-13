/**
 * Face samples are measured in recording time and looked up in output time, so compile maps them through the cut.
 * A cut can play the recording out of order (a later take first) and can play a stretch twice; the mapped samples
 * must come out in output order, one per time each stretch plays, with the cut-away parts gone. A lookup near a seam
 * takes its face from the take on screen, never from the take across the cut.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { EditMap } from "../src/compiler/edit-map";
import { faceSamplesToOutputTime, loadFaceSamples } from "../src/pipeline";
import { detectFaceJumps, faceMotionMedian } from "../src/planner/lint";
import { getFaceBoundsAtTime, getFaceBoundsOver } from "../src/planner/video";
import type { Composition } from "../src/types/composition";
import type { FaceBoundsSample } from "../src/types/timeline";

const LEFT = { x: 0.1, y: 0.3, width: 0.2, height: 0.3 };
const RIGHT = { x: 0.7, y: 0.3, width: 0.2, height: 0.3 };

/** One sample every `stepMs` over [fromMs, toMs) of the recording, the face at `face`. */
function take(fromMs: number, toMs: number, face: typeof LEFT, stepMs = 1000): FaceBoundsSample[] {
  const out: FaceBoundsSample[] = [];
  for (let t = fromMs; t < toMs; t += stepMs) out.push({ timeMs: t, faces: [face] });
  return out;
}

const times = (s: FaceBoundsSample[]) => s.map((x) => x.timeMs);

describe("faceSamplesToOutputTime", () => {
  // the later take (50–60 s, face right) plays first, then the earlier one (10–20 s, face left)
  const reordered = new EditMap([
    { sourceStartMs: 50_000, sourceEndMs: 60_000 },
    { sourceStartMs: 10_000, sourceEndMs: 20_000 },
  ]);
  const recording = [...take(0, 30_000, LEFT), ...take(30_000, 70_000, RIGHT)];

  it("puts the samples of a reordered cut in output order", () => {
    const out = faceSamplesToOutputTime(recording, reordered);
    expect(times(out)).toEqual([...times(out)].sort((a, b) => a - b));
    expect(times(out)).toEqual(Array.from({ length: 20 }, (_, i) => i * 1000));
    // the first ten seconds of output are the later take
    expect(out.slice(0, 10).every((s) => s.faces[0] === RIGHT)).toBe(true);
    expect(out.slice(10).every((s) => s.faces[0] === LEFT)).toBe(true);
  });

  it("drops the samples in the parts of the recording the cut leaves out", () => {
    const out = faceSamplesToOutputTime(recording, reordered);
    expect(out).toHaveLength(20);
    expect(out.every((s) => s.timeMs >= 0 && s.timeMs < reordered.compositionDuration())).toBe(true);
  });

  it("gives a stretch played twice its samples both times", () => {
    const twice = new EditMap([
      { sourceStartMs: 10_000, sourceEndMs: 12_000 },
      { sourceStartMs: 30_000, sourceEndMs: 32_000 },
      { sourceStartMs: 10_000, sourceEndMs: 12_000 },
    ]);
    const out = faceSamplesToOutputTime(recording, twice);
    expect(times(out)).toEqual([0, 1000, 2000, 3000, 4000, 5000]);
    expect(out.map((s) => s.faces[0])).toEqual([LEFT, LEFT, RIGHT, RIGHT, LEFT, LEFT]);
  });

  it("stamps each sample with the stretch of output its piece of the cut plays in", () => {
    const out = faceSamplesToOutputTime(recording, reordered);
    expect(out[0].keepMs).toEqual([0, 10_000]);
    expect(out[19].keepMs).toEqual([10_000, 20_000]);
  });
});

describe("face lookups at a seam", () => {
  // the seam is at 2 s of output: the right-hand take's last sample is at 1.9 s, the left-hand take's first at 2.4 s
  const cut = new EditMap([
    { sourceStartMs: 50_000, sourceEndMs: 52_000 },
    { sourceStartMs: 10_000, sourceEndMs: 12_000 },
  ]);
  const recording = [
    ...take(10_400, 12_000, LEFT, 500),
    { timeMs: 50_000, faces: [RIGHT] },
    { timeMs: 51_000, faces: [RIGHT] },
    { timeMs: 51_900, faces: [RIGHT] },
  ];
  const samples = faceSamplesToOutputTime(recording, cut);

  it("takes the face from the take on screen, not the nearer sample across the cut", () => {
    expect(getFaceBoundsAtTime(samples, 2_100)).toEqual(LEFT);
    expect(getFaceBoundsAtTime(samples, 1_950)).toEqual(RIGHT);
  });

  it("falls back on the take on screen when a stretch holds no sample", () => {
    expect(getFaceBoundsOver(samples, 2_000, 2_200)).toEqual(LEFT);
  });

  it("samples with no cut behind them are looked up as before", () => {
    expect(getFaceBoundsAtTime(recording, 51_950)).toEqual(RIGHT);
  });
});

describe("face motion is measured within a take", () => {
  // two tripod takes with the head in different places, cut together: the seam is a cut, not motion
  const cut = new EditMap([
    { sourceStartMs: 50_000, sourceEndMs: 60_000 },
    { sourceStartMs: 10_000, sourceEndMs: 20_000 },
  ]);
  const samples = faceSamplesToOutputTime([...take(10_000, 20_000, LEFT), ...take(50_000, 60_000, RIGHT)], cut);
  const head: Composition = {
    durationMs: 20_000,
    layers: [
      {
        name: "video",
        zIndex: 0,
        entries: [
          {
            startMs: 0,
            endMs: 20_000,
            component: "video",
            props: { src: "host.mp4", layout: "full", faceBounds: LEFT },
          },
        ],
      },
    ],
  } as unknown as Composition;

  it("reports no face jump at a seam", () => {
    expect(detectFaceJumps({ host: samples }, head)).toEqual([]);
  });

  it("leaves the seam out of the motion median", () => {
    expect(faceMotionMedian(samples)).toBe(0);
  });
});

describe("loadFaceSamples", () => {
  it("reads each video's face bounds and maps a cut video's into output time", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "face-time-"));
    const out = path.join(dir, "out");
    mkdirSync(out);
    writeFileSync(path.join(dir, "host.edits"), "# edits: keeps\n50000-60000\n10000-20000\n");
    const recording = [...take(0, 30_000, LEFT), ...take(30_000, 70_000, RIGHT)];
    writeFileSync(path.join(out, "face-bounds.json"), JSON.stringify({ samples: recording }));
    const faces = loadFaceSamples([{ src: "host.mp4", edits: "host.edits" }], dir, out);
    expect(times(faces.default)).toEqual(Array.from({ length: 20 }, (_, i) => i * 1000));
    expect(faces.default[0].faces[0]).toEqual(RIGHT);
  });
});
