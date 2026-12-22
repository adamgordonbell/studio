import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, it, expect } from "vitest";
import { FPS } from "../src/compositor/frames";
import {
  cadenceProblem,
  checkCadence,
  describeWindows,
  frameCount,
  keyframes,
  keyframesFromPackets,
  mergeFrameWindows,
  msWindowsToFrames,
  parseRange,
  parseTime,
  pieces,
  secs,
  spliceAudioFilter,
  spliceByCopy,
  spliceByEncode,
  spliceConcatList,
  spliceEncodeFilter,
  SpliceRangeError,
  streamParams,
  widenToKeyframes,
} from "../src/render/splice";

describe("range parsing (render --range)", () => {
  it("reads seconds and m:ss", () => {
    expect(parseTime("275")).toBe(275);
    expect(parseTime("4:35")).toBe(275);
    expect(parseTime("1.5")).toBe(1.5);
    expect(parseTime("x")).toBeNaN();
  });

  it("turns s-e into a frame window at 30 fps", () => {
    expect(parseRange("30-40", 3000)).toEqual({ window: [900, 1200], clampedFrom: undefined });
    expect(parseRange("4:35-5:00", 12000).window).toEqual([8250, 9000]);
    expect(parseRange("1.5-2", 3000).window).toEqual([45, 60]);
  });

  it("clamps an end past the video and says so", () => {
    expect(parseRange("90-200", 3000)).toEqual({ window: [2700, 3000], clampedFrom: 6000 });
  });

  it("rejects a malformed range, an empty one, and a start past the end", () => {
    expect(() => parseRange("30", 3000)).toThrow(SpliceRangeError);
    expect(() => parseRange("30", 3000)).toThrow(/Invalid range '30'/);
    expect(() => parseRange("40-30", 3000)).toThrow(/End must be greater/);
    expect(() => parseRange("30-30", 3000)).toThrow(/End must be greater/);
    expect(() => parseRange("100-110", 3000)).toThrow(/past the end of the video \(100\.0s\)/);
  });
});

describe("frame windows", () => {
  it("converts changed windows in ms to frames, outward and clamped", () => {
    expect(msWindowsToFrames([[1000, 2000]], 3000)).toEqual([[30, 60]]);
    expect(msWindowsToFrames([[1010, 1990]], 3000)).toEqual([[30, 60]]);
    expect(msWindowsToFrames([[-500, 200000]], 3000)).toEqual([[0, 3000]]);
  });

  it("merges windows that touch or overlap, in order", () => {
    expect(
      mergeFrameWindows([
        [100, 200],
        [10, 50],
        [50, 60],
        [150, 300],
      ]),
    ).toEqual([
      [10, 60],
      [100, 300],
    ]);
    expect(mergeFrameWindows([])).toEqual([]);
  });

  it("widens each window to the surrounding keyframes and merges", () => {
    const keys = [0, 60, 120, 180, 240];
    expect(widenToKeyframes([[70, 100]], keys, 300)).toEqual([[60, 120]]);
    expect(widenToKeyframes([[60, 120]], keys, 300)).toEqual([[60, 120]]);
    // past the last keyframe → the end of the video; before the first → 0
    expect(widenToKeyframes([[250, 290]], keys, 300)).toEqual([[240, 300]]);
    expect(widenToKeyframes([[10, 20]], [30, 60], 300)).toEqual([[0, 30]]);
    // two windows that share a GOP become one part
    expect(
      widenToKeyframes(
        [
          [70, 80],
          [100, 130],
        ],
        keys,
        300,
      ),
    ).toEqual([[60, 180]]);
  });

  it("describes windows in seconds", () => {
    expect(secs(45)).toBe("1.5");
    expect(secs(30)).toBe("1");
    expect(secs(0)).toBe("0");
    expect(secs(361)).toBe("12.033");
    expect(
      describeWindows([
        [45, 90],
        [300, 361],
      ]),
    ).toBe("1.5–3s, 10–12.033s");
    expect(
      frameCount([
        [45, 90],
        [300, 361],
      ]),
    ).toBe(106);
  });
});

describe("pieces of the splice", () => {
  it("interleaves the old output around the new parts", () => {
    expect(pieces([[60, 120]], 300)).toEqual([
      [0, 60, 0],
      [60, 120, 1],
      [120, 300, 0],
    ]);
    expect(
      pieces(
        [
          [0, 60],
          [240, 300],
        ],
        300,
      ),
    ).toEqual([
      [0, 60, 1],
      [60, 240, 0],
      [240, 300, 2],
    ]);
    // the whole video re-rendered: one piece, no old output
    expect(pieces([[0, 300]], 300)).toEqual([[0, 300, 1]]);
  });

  it("writes the audio filter with the old output trimmed by time and the parts by length", () => {
    expect(spliceAudioFilter([[60, 120]], 300)).toBe(
      [
        "[0:a]atrim=start=0:end=2,asetpts=PTS-STARTPTS[a0]",
        "[1:a]atrim=duration=2,asetpts=PTS-STARTPTS[a1]",
        "[0:a]atrim=start=4:end=10,asetpts=PTS-STARTPTS[a2]",
        "[a0][a1][a2]concat=n=3:v=0:a=1[a]",
      ].join(";\n"),
    );
  });

  it("writes the one-encode filter with video trimmed by frame", () => {
    const f = spliceEncodeFilter([[60, 120]], 300);
    expect(f.split(";\n").slice(0, 4)).toEqual([
      "[0:v]trim=start_frame=0:end_frame=60,setpts=PTS-STARTPTS[v0]",
      "[1:v]trim=end_frame=60,setpts=PTS-STARTPTS[v1]",
      "[0:v]trim=start_frame=120:end_frame=300,setpts=PTS-STARTPTS[v2]",
      "[v0][v1][v2]concat=n=3:v=1:a=0[v]",
    ]);
    expect(f).toContain("[a0][a1][a2]concat=n=3:v=0:a=1[a]");
  });

  it("lists the concat with each file's duration stated, cutting the old pieces to files", () => {
    const { list, cuts } = spliceConcatList([[60, 120]], 300, ["/s/middle-0.mp4"], "/s");
    expect(list).toBe(
      [
        "ffconcat version 1.0",
        "file '/s/old-0.mp4'",
        "duration 2",
        "file '/s/middle-0.mp4'",
        "duration 2",
        "file '/s/old-2.mp4'",
        "duration 6",
        "",
      ].join("\n"),
    );
    expect(cuts).toEqual([
      { piece: [0, 60, 0], file: "/s/old-0.mp4" },
      { piece: [120, 300, 0], file: "/s/old-2.mp4" },
    ]);
  });
});

describe("probing", () => {
  it("reads keyframe frame numbers from ffprobe packets", () => {
    const csv = "0.000000,K__\n0.033333,___\n0.066667,___\n2.000000,K__\n1.000000,K__\n";
    expect(keyframesFromPackets(csv)).toEqual([0, 30, 60]);
  });

  it("accepts a video with one frame every 1/30 s", () => {
    const pts = Array.from({ length: 90 }, (_, i) => i / 30);
    expect(cadenceProblem(pts, 90)).toBeUndefined();
    // presentation order may arrive unsorted
    expect(cadenceProblem([...pts].reverse(), 90)).toBeUndefined();
    // a constant offset is fine: it's relative to the first frame
    expect(
      cadenceProblem(
        pts.map((t) => t + 0.5),
        90,
      ),
    ).toBeUndefined();
  });

  it("names a wrong frame count or a frame off its slot", () => {
    const pts = Array.from({ length: 90 }, (_, i) => i / 30);
    expect(cadenceProblem(pts, 91)).toBe("came out 90 frames, not 91");
    const late = [...pts];
    late[10] += 0.02; // 0.6 of a frame late
    expect(cadenceProblem(late, 90)).toBe("puts frame 10 at 0.353s, not 0.333s");
    const fine = [...pts];
    fine[10] += 0.005; // within a quarter frame
    expect(cadenceProblem(fine, 90)).toBeUndefined();
  });
});

// The two splices on real files: small synthetic videos, encoded as a render is (closed GOPs, 90 kHz timescale).
describe("splicing files (ffmpeg)", () => {
  let dir: string;
  const TOTAL = 90;
  const parts: [number, number][] = [[30, 60]];
  const encode = (source: string, frames: number, file: string) =>
    execFileSync("ffmpeg", [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", `${source}=s=160x90:r=30:d=${frames / 30}`],
      ...["-f", "lavfi", "-i", `sine=f=440:r=48000:d=${frames / 30}`],
      ...["-c:v", "libx264", "-preset", "veryfast", "-g", "30", "-keyint_min", "30", "-sc_threshold", "0"],
      ...["-pix_fmt", "yuv420p", "-video_track_timescale", "90000", "-c:a", "aac", "-ac", "2", file],
    ]);
  const stream = (file: string, which: string, entries: string) =>
    execFileSync("ffprobe", [
      ...["-v", "error", "-select_streams", which, "-show_entries", `stream=${entries}`, "-of", "csv=p=0", file],
    ])
      .toString()
      .trim();
  const pictures = (file: string) =>
    execFileSync("ffmpeg", ["-v", "error", "-i", file, "-map", "0:v", "-f", "framemd5", "-"])
      .toString()
      .split("\n")
      .filter((l) => l && !l.startsWith("#"))
      .map((l) => l.split(",").at(-1)!.trim());

  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "splice-"));
    encode("testsrc", TOTAL, path.join(dir, "prev.mp4"));
    encode("testsrc2", 30, path.join(dir, "middle.mp4"));
  }, 60_000);
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("by copy: every frame once, the old output's frames untouched around the new part", () => {
    const [prev, middle, out] = ["prev.mp4", "middle.mp4", "copy.mp4"].map((f) => path.join(dir, f));
    expect(keyframes(prev)).toEqual([0, 30, 60]);
    expect(streamParams(middle)).toBe(streamParams(prev));
    spliceByCopy(prev, [middle], parts, TOTAL, dir, out);
    expect(checkCadence(out, TOTAL)).toBeUndefined();
    expect(streamParams(out)).toBe(streamParams(prev));
    const [was, is, mid] = [pictures(prev), pictures(out), pictures(middle)];
    expect(is).toHaveLength(TOTAL);
    expect(is.slice(0, 30)).toEqual(was.slice(0, 30));
    expect(is.slice(30, 60)).toEqual(mid);
    expect(is.slice(60)).toEqual(was.slice(60));
    // the sound is encoded again, at a full render's bitrate setting, and is as long as the picture
    expect(Number(stream(out, "a", "duration"))).toBeCloseTo(TOTAL / FPS, 1);
  }, 60_000);

  it("by one encode: a 30 fps stream at the renders' timescale, as long as its frames, at a level players take", () => {
    const [prev, middle, out] = ["prev.mp4", "middle.mp4", "encode.mp4"].map((f) => path.join(dir, f));
    spliceByEncode(prev, [middle], parts, TOTAL, dir, out);
    expect(checkCadence(out, TOTAL)).toBeUndefined();
    expect(pictures(out)).toHaveLength(TOTAL);
    // without a frame rate on the output: 1/1000000, 2.966667 s, and level 62
    expect(stream(out, "v", "time_base,r_frame_rate")).toBe("30/1,1/90000");
    expect(Number(stream(out, "v", "duration"))).toBeCloseTo(TOTAL / FPS, 4);
    expect(Number(stream(out, "v", "level"))).toBeLessThanOrEqual(31);
    expect(Number(stream(out, "a", "duration"))).toBeCloseTo(TOTAL / FPS, 1);
  }, 60_000);
});
