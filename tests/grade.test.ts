import { describe, it, expect, beforeAll } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
const readFileSync_ = (f: string) => readFileSync(f, "utf-8");
import { appendFileSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { applyGrades } from "../src/pipeline";
import { GradeArgsError, pickGradeVideos } from "../src/commands/script";
import { parse } from "../src/compiler/parse";
import { gradeChannels, gradeFilterId, gradesIn, type Grade } from "../src/renderer/grade";
import { parseRecordingKinds } from "../src/project";
import {
  compileGrade,
  gradeAction,
  gradedByTake,
  gradeSampleS,
  gradeFor,
  gradeSidecarPath,
  lutrgbFilter,
  parseLightgradeFilter,
  readGradeSidecar,
  writeGradeSidecar,
} from "../src/tools/grade";
import type { Composition } from "../src/types/composition";

// The quality bench's grade (the retired scripts/quality-bench.py GRADE), as lightgrade printed it
const BENCH =
  "lutrgb=r=clip((val*1.0029-9.25)*1.0253+6\\,0\\,255):g=clip((val*1.0605-9.25)*1.0253+6\\,0\\,255):" +
  "b=clip((val*0.9435-9.25)*1.0253+6\\,0\\,255)";
const G: Grade = { gain: [1.0029, 1.0605, 0.9435], black: 9.25, scale: 1.0253 };

describe("grade numbers", () => {
  it("reads lightgrade's filter back to its numbers, and writes the same filter", () => {
    expect(parseLightgradeFilter(BENCH)).toEqual(G);
    expect(lutrgbFilter(G)).toBe(BENCH);
  });

  it("the SVG line is lutrgb's curve on 0..1 values", () => {
    const ch = gradeChannels(G);
    for (const [i, gain] of G.gain.entries()) {
      for (const v of [0, 16, 64, 128, 200, 235]) {
        const lut = Math.min(255, Math.max(0, (v * gain - G.black) * G.scale + 6));
        const svg = Math.min(1, Math.max(0, ch[i].slope * (v / 255) + ch[i].intercept)) * 255;
        expect(svg).toBeCloseTo(lut, 9);
      }
    }
  });

  it("one filter per distinct grade", () => {
    const other: Grade = { ...G, black: -2 };
    expect(gradeFilterId(G)).toMatch(/^[a-zA-Z0-9_-]+$/);
    expect(gradeFilterId(other)).toMatch(/^[a-zA-Z0-9_-]+$/);
    expect(gradeFilterId(G)).not.toBe(gradeFilterId(other));
    expect(gradesIn([{ grade: G }, { grade: { ...G } }, {}, { grade: other }])).toEqual([G, other]);
  });
});

describe("compile stamps the grade", () => {
  const entry = (component: string, src: string, extra: Record<string, unknown> = {}) => ({
    component,
    startMs: 0,
    endMs: 1000,
    props: { src, ...extra },
  });
  const composition = {
    layers: [
      { name: "audio", zIndex: 0, entries: [entry("audio", "media/a.mp4")] },
      { name: "video", zIndex: 0, entries: [entry("video", "media/a.mp4"), entry("video", "media/b.mp4")] },
      {
        name: "over",
        zIndex: 1,
        entries: [
          entry("pip", "media/a.mp4"),
          entry("mask", "out/mask-a.webm"),
          entry("shot", "media/a.mp4", { sync: [{ atMs: 0, srcMs: 500 }] }),
          entry("overlay", "media/a.mp4"),
          entry("overlay", "shared/x.webm"),
          entry("text", "media/a.mp4".replace("media", "nothing")),
        ],
      },
    ],
  } as unknown as Composition;

  it("on every entry that plays the graded file, and no other", () => {
    const out = applyGrades(composition, { "media/a.mp4": G, "out/mask-a.webm": G });
    const graded = out.layers.flatMap((l) =>
      l.entries.map((e) => `${e.component} ${(e.props as { src: string }).src} ${"grade" in e.props}`),
    );
    expect(graded).toEqual([
      "audio media/a.mp4 false",
      "video media/a.mp4 true",
      "video media/b.mp4 false",
      "pip media/a.mp4 true",
      "mask out/mask-a.webm true",
      "shot media/a.mp4 true",
      "overlay media/a.mp4 true",
      "overlay shared/x.webm false",
      "text nothing/a.mp4 false",
    ]);
    expect((out.layers[2].entries[2].props as { sync: unknown }).sync).toEqual([{ atMs: 0, srcMs: 500 }]);
  });

  it("no grades: the composition as it was", () => {
    expect(applyGrades(composition, {})).toBe(composition);
  });

  it("grade=off on a VIDEO line", () => {
    const ast = parse("VIDEO host media/a.mp4 grade=off\n\nHello there.\n");
    expect(ast.videos[0].grade).toBe("off");
  });
});

describe("the sidecar", () => {
  let dir: string;
  let video: string;
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "grade-"));
    video = path.join(dir, "take.mp4");
    execFileSync("ffmpeg", [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=2"],
      ...["-c:v", "libx264", "-preset", "veryfast", video],
    ]);
  });

  it("none: no grade", () => {
    expect(readGradeSidecar(video)).toEqual({});
    expect(gradeFor(video)).toBeUndefined();
  });

  it("is read back for its own file, beside it", () => {
    const file = writeGradeSidecar(video, { ...G, atS: 0.5 });
    expect(file).toBe(gradeSidecarPath(video));
    expect(path.basename(file)).toBe("take.grade.json");
    expect(readGradeSidecar(video).grade).toEqual({ ...G, atS: 0.5 });
    expect(gradeFor(video)).toEqual(G);
  });

  it("is not applied to another version of the file", () => {
    writeGradeSidecar(video, { ...G, atS: 0.5 });
    execFileSync("ffmpeg", [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=2,negate"],
      ...["-c:v", "libx264", "-preset", "veryfast", video],
    ]);
    expect(readGradeSidecar(video).stale).toBe(true);
    expect(gradeFor(video)).toBeUndefined();
    appendFileSync(gradeSidecarPath(video), "{not json"); // unreadable: stale too, never a crash
    expect(readGradeSidecar(video).stale).toBe(true);
  });
});

describe("motion grade on a project", () => {
  const videos = [
    { name: "head", src: "media/head.mp4" },
    { name: "main", src: "media/screen.mp4" },
    { name: "deck", src: "slides/slides.md" },
  ];

  it("--write with more than one VIDEO and no --video: refused, naming them", () => {
    expect(() => pickGradeVideos(videos, undefined, true)).toThrow(GradeArgsError);
    expect(() => pickGradeVideos(videos, undefined, true)).toThrow(
      /needs --video <name>.*head \(media\/head\.mp4\), main \(media\/screen\.mp4\)$/,
    );
  });

  it("--write --video: that one", () => {
    expect(pickGradeVideos(videos, "head", true)).toEqual([{ name: "head", src: "media/head.mp4", writable: true }]);
    expect(() => pickGradeVideos(videos, "nope", true)).toThrow(/No recorded VIDEO named nope/);
  });

  it("without --write: every recording measured, none marked to write", () => {
    expect(pickGradeVideos(videos, undefined, false)).toEqual([
      { name: "head", src: "media/head.mp4", writable: false },
      { name: "main", src: "media/screen.mp4", writable: false },
    ]);
  });

  it("one recorded VIDEO (a deck beside it does not count): --write needs no --video", () => {
    expect(pickGradeVideos([{ name: null, src: "host.mp4" }, videos[2]], undefined, true)).toEqual([
      { name: "default", src: "host.mp4", writable: true },
    ]);
  });
});

describe("recording kinds (studio.yaml recordings:)", () => {
  it("reads the block, resolving each name as a VIDEO line's", () => {
    const yaml =
      "name: launch\nrecordings:   # what each is\n  launch/head: camera\n  'launch/screen': screen  # the demo\n\nbrand: acme\n  x: y\n";
    expect(parseRecordingKinds(yaml, (n) => `media/${n}.mp4`)).toEqual({
      "media/launch/head.mp4": "camera",
      "media/launch/screen.mp4": "screen",
    });
    expect(parseRecordingKinds("name: x\n")).toEqual({});
    expect(() => parseRecordingKinds("recordings:\n  head: webcam\n")).toThrow(/camera or screen/);
  });
});

describe("what compile does with a grade", () => {
  // kind, grade=off, graded into the file by its take, sidecar → action
  const table: [Parameters<typeof gradeAction>[0], string][] = [
    [{ kind: "camera", sidecar: "none" }, "measure"],
    [{ kind: "camera", sidecar: "current" }, "use"],
    [{ kind: "camera", sidecar: "stale" }, "measure"],
    [{ kind: "camera", baked: true, sidecar: "none" }, "none"],
    [{ kind: "camera", baked: true, sidecar: "current" }, "none"],
    [{ kind: "camera", off: true, sidecar: "none" }, "none"],
    [{ kind: "camera", off: true, sidecar: "current" }, "none"],
    [{ kind: "screen", sidecar: "none" }, "none"],
    [{ kind: "screen", sidecar: "current" }, "none"],
    [{ sidecar: "current" }, "use"],
    [{ sidecar: "stale" }, "none"],
    [{ sidecar: "none" }, "none"],
    [{ off: true, sidecar: "current" }, "none"],
  ];
  it.each(table)("%o → %s", (o, want) => {
    expect(gradeAction(o)).toBe(want);
  });

  it("a take whose picture was graded into the file (cut or full) counts as graded, for that file only", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "grade-take-"));
    writeFileSync(
      path.join(dir, "project.yaml"),
      "take:\n  source: raw.mp4\n  picture:\n    file: head.mp4\n    grade: cut\n",
    );
    expect(gradedByTake(path.join(dir, "head.mp4"), [dir])).toBe(true);
    expect(gradedByTake(path.join(dir, "raw.mp4"), [dir])).toBe(false);
    writeFileSync(path.join(dir, "project.yaml"), "take:\n  picture:\n    file: head.mp4\n    grade: off\n");
    expect(gradedByTake(path.join(dir, "head.mp4"), [dir])).toBe(false);
  });
});

describe("where the grade is sampled", () => {
  it("a quarter of the way through the kept time, in the recording's time", () => {
    // the reviewer's take: 25% of the file is 254 s, the cut keeps 852–1016 s
    expect(gradeSampleS(1016, [[852_000, 1_016_000]])).toBeCloseTo(893, 6);
    // keeps in the cut's order, the quarter falling in the second
    expect(
      gradeSampleS(100, [
        [10_000, 12_000],
        [50_000, 60_000],
      ]),
    ).toBeCloseTo(51, 6);
    expect(gradeSampleS(100)).toBe(25);
    expect(gradeSampleS(100, [])).toBe(25);
  });
});

describe("a black frame where the grade is sampled", () => {
  // a `prep headroom --keep` file is black outside the cut: lightgrade reads a black frame as NaN gains
  it("is skipped for another frame in the kept time, and the grade is a number", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "grade-black-"));
    const video = path.join(dir, "head-hr.mp4");
    execFileSync("ffmpeg", [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", "color=black:s=320x180:r=30:d=2"],
      ...["-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=2,eq=brightness=-0.1:saturation=0.6"],
      ...["-filter_complex", "[0][1]concat=n=2:v=1:a=0", "-c:v", "libx264", "-preset", "veryfast", video],
    ]);
    // the kept time runs over the black second, so its quarter (1 s) is black
    const g = compileGrade(video, { name: "cut", kind: "camera", keepsMs: [[0, 4_000]] })!;
    expect(g).toBeDefined();
    for (const v of [...g.gain, g.black, g.scale]) expect(Number.isFinite(v)).toBe(true);
    const at = readGradeSidecar(video).grade!.atS;
    expect(at).toBeGreaterThanOrEqual(2);
    expect(at).toBeLessThan(4);
  }, 60_000);
});

describe("motion grade on a project, with kinds", () => {
  const videos = [
    { name: "head", src: "media/head.mp4" },
    { name: "main", src: "media/screen.mp4" },
  ];
  const kinds = { "media/head.mp4": "camera", "media/screen.mp4": "screen" } as const;

  it("--write with one camera among several VIDEOs writes that one", () => {
    expect(pickGradeVideos(videos, undefined, true, kinds).map((v) => v.name)).toEqual(["head"]);
    expect(pickGradeVideos(videos, undefined, false, kinds).map((v) => [v.name, v.writable])).toEqual([
      ["head", true],
      ["main", false],
    ]);
  });

  it("a screen is written only when --video names it; a lone screen is not written without it", () => {
    expect(pickGradeVideos(videos, "main", true, kinds)).toMatchObject([{ name: "main", writable: true }]);
    expect(() => pickGradeVideos([videos[1]], undefined, true, kinds)).toThrow(GradeArgsError);
    expect(() =>
      pickGradeVideos(videos, undefined, true, { "media/head.mp4": "camera", "media/screen.mp4": "camera" }),
    ).toThrow(GradeArgsError);
  });
});

describe("compile measures a camera", () => {
  let dir: string;
  let video: string;
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "grade-cam-"));
    video = path.join(dir, "head.mp4");
    execFileSync("ffmpeg", [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=4,eq=brightness=-0.1:saturation=0.6"],
      ...["-c:v", "libx264", "-preset", "veryfast", video],
    ]);
  });

  it("measures and keeps it once, uses it after, and measures again when the file changes", () => {
    const o = { name: "head", kind: "camera" as const };
    expect(compileGrade(video, { ...o, kind: "screen" })).toBeUndefined();
    expect(existsSync(gradeSidecarPath(video))).toBe(false);
    expect(compileGrade(video, { ...o, baked: true })).toBeUndefined();
    expect(compileGrade(video, { ...o, off: true })).toBeUndefined();
    expect(compileGrade(video, { name: "head" })).toBeUndefined(); // no kind, no sidecar: as before
    expect(existsSync(gradeSidecarPath(video))).toBe(false);

    const first = compileGrade(video, { ...o, keepsMs: [[2_000, 4_000]] })!;
    expect(first.scale).toBeGreaterThan(0);
    expect(readGradeSidecar(video).grade?.atS).toBeCloseTo(2.5, 3); // inside the keep
    writeFileSync(
      gradeSidecarPath(video),
      readFileSync_(gradeSidecarPath(video)).replace(/"black": [\d.]+/, '"black": 3.21'),
    );
    expect(compileGrade(video, o)!.black).toBe(3.21); // a current sidecar is used as it is
    expect(compileGrade(video, { name: "head" })!.black).toBe(3.21); // no kind: the sidecar alone

    execFileSync("ffmpeg", [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=4,negate"],
      ...["-c:v", "libx264", "-preset", "veryfast", video],
    ]);
    expect(compileGrade(video, { name: "head" })).toBeUndefined(); // no kind: a stale sidecar is not applied
    const again = compileGrade(video, o)!;
    expect(again.black).not.toBe(3.21);
    expect(readGradeSidecar(video).grade).toBeDefined();
  }, 60_000);
});
