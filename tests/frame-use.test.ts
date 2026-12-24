import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { headTrack } from "../src/tools/frame-use";
import type { Composition } from "../src/types/composition";

const ROOT = path.resolve(__dirname, "..");
const PY = path.join(ROOT, ".venv/bin/python");

describe("headTrack: where the head is over time", () => {
  it("reads the camera hole's keys from a deck frame, once each, in order, with no box while the head is out", () => {
    const box = { x: 0.05, y: 0.05, w: 0.32, h: 0.18 };
    const composition = {
      layers: [
        {
          name: "pip-region",
          entries: [
            {
              startMs: 0,
              endMs: 5000,
              component: "pip",
              props: {
                regionKeys: [
                  { ms: 0, box: { x: 0, y: 0, w: 1, h: 1 } },
                  { ms: 4000, box },
                ],
              },
            },
            {
              startMs: 5000,
              endMs: 9000,
              component: "pip",
              props: {
                regionKeys: [
                  { ms: 4000, box },
                  { ms: 8000, box: null },
                ],
              },
            },
          ],
        },
      ],
    } as unknown as Composition;
    expect(headTrack(composition)).toEqual([
      { t: 0, x: 0, y: 0, w: 1, h: 1 },
      { t: 4, ...box },
      { t: 8, x: 0, y: 0, w: 0, h: 0 },
    ]);
  });
  it("takes the whole frame for a full-layout camera with no deck frame", () => {
    const composition = {
      layers: [
        { name: "video", entries: [{ startMs: 0, endMs: 3000, component: "video", props: { layout: "full" } }] },
      ],
    } as unknown as Composition;
    expect(headTrack(composition)).toEqual([{ t: 0, x: 0, y: 0, w: 1, h: 1 }]);
  });
});

// The measurement itself, on a made-up clip: 4 s of a flat fill, then 4 s of a test pattern.
describe.skipIf(!existsSync(PY))("frame-use.py", () => {
  it("finds the flat stretch empty and still, and room for a box over it", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "frame-use-"));
    const clip = path.join(dir, "clip.mp4");
    execFileSync("ffmpeg", [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=0x202030:s=270x480:r=10:d=4",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=270x480:r=10:d=4",
      "-filter_complex",
      "[0][1]concat=n=2:v=1[v]",
      "-map",
      "[v]",
      "-pix_fmt",
      "yuv420p",
      clip,
    ]);
    const out = execFileSync(
      PY,
      [path.join(ROOT, "src/tools/helpers/frame-use.py"), clip, "--hold", "3", "--place", "box=67,12", "--json"],
      { encoding: "utf8" },
    );
    const r = JSON.parse(out);
    expect(r.grid).toEqual([9, 16]);
    expect(r.sparse[0]).toMatchObject({ fromS: 0, toS: 4, pace: "still" });
    expect(r.sparse[0].use).toBeLessThan(0.05);
    expect(r.holds[0]).toMatchObject({ fromS: 0, seconds: 4 });
    expect(r.look[0].atS).toBeLessThan(4);
    const first = r.placements.box.moving[0];
    expect(first.fromS).toBe(0);
    expect(first.covers).toBe(0);
  }, 30000);
});
