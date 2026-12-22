// The depth video and the photo card's depth model (src/tools/depth-video.ts, src/tools/depth-map.ts): which model
// runs where, what it is keyed by, and how the depth video's index is made and extended, with the helper stood in for.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { depthMapFile, depthModelFor, DEPTH_MODEL } from "../src/tools/depth-map";
import {
  COREML_DEPTH,
  DEPTH_ANALYSER,
  depthBackend,
  depthIndexFile,
  depthModelDir,
  depthModelUrls,
  depthWants,
  DepthUnavailableError,
  ensureDepthModel,
  ensureDepthVideo,
  readDepthIndex,
  type DepthRun,
  type runDepthVideo,
} from "../src/tools/depth-video";
import { depthPending } from "../src/tools/analysis-worker";
import type { Range } from "../src/lib/ranges";
import type { StoreManifest } from "../src/store";

describe("depthBackend", () => {
  it("is Core ML on Apple silicon and the Python script elsewhere, as encoderFor picks the encoder", () => {
    expect(depthBackend({}, "darwin", "arm64")).toBe("coreml");
    expect(depthBackend({}, "darwin", "x64")).toBe("python");
    expect(depthBackend({}, "linux", "arm64")).toBe("python");
    expect(depthBackend({}, "win32", "x64")).toBe("python");
  });
  it("takes STUDIO_DEPTH over the platform, and ignores anything else in it", () => {
    expect(depthBackend({ STUDIO_DEPTH: "python" }, "darwin", "arm64")).toBe("python");
    expect(depthBackend({ STUDIO_DEPTH: "coreml" }, "darwin", "x64")).toBe("coreml");
    expect(depthBackend({ STUDIO_DEPTH: "" }, "darwin", "arm64")).toBe("coreml");
    expect(depthBackend({ STUDIO_DEPTH: "gpu" }, "linux", "x64")).toBe("python");
  });
});

describe("the depth map's cache key", () => {
  it("names the model, so a Base map is never read as a Core ML one or the other way", () => {
    expect(depthModelFor({}, "darwin", "arm64")).toBe(COREML_DEPTH.model);
    expect(depthModelFor({}, "darwin", "x64")).toBe(DEPTH_MODEL);
    const a = depthMapFile("/c", "abc", depthModelFor({}, "darwin", "arm64"));
    const b = depthMapFile("/c", "abc", depthModelFor({}, "darwin", "x64"));
    expect(a).toBe("/c/abc.depth-depth-anything-v2-small-coreml.png");
    expect(b).toBe("/c/abc.depth-depth-anything-v2-base.png");
  });
});

describe("the Core ML model", () => {
  it("is fetched from a pinned revision into a directory named by it", () => {
    const urls = depthModelUrls();
    expect(urls.map((u) => u.file)).toContain("Data/com.apple.CoreML/weights/weight.bin");
    for (const { url } of urls)
      expect(url).toMatch(
        new RegExp(
          `^https://huggingface.co/${COREML_DEPTH.repo}/resolve/${COREML_DEPTH.revision}/${COREML_DEPTH.name}\\.mlpackage/`,
        ),
      );
    expect(depthModelDir("/home/x")).toBe(
      `/home/x/.cache/studio/models/coreml-depth-anything-v2-small@${COREML_DEPTH.revision.slice(0, 12)}`,
    );
  });
});

const manifest = (keeps: Record<string, Range[]>, src = "/nowhere.mp4"): StoreManifest => ({
  version: 1,
  video: "host.mp4",
  hash: "h1",
  src,
  keeps,
  needs: {},
});

describe("depthWants", () => {
  it("is every script's kept stretches, padded and joined as the matte's", () => {
    const m = manifest({
      a: [
        [0, 30_163],
        [30_630, 33_533],
      ],
      b: [[60_000, 61_000]],
    });
    expect(depthWants(m, () => 99_000)).toEqual([
      [0, 34_033],
      [59_500, 61_500],
    ]);
  });
  it("is the whole recording when no script recorded a cut, and nothing when its length is unknown", () => {
    expect(depthWants(manifest({}), () => 12_000)).toEqual([[0, 12_000]]);
    expect(depthWants(manifest({}), () => 0)).toEqual([]);
  });
});

/** A stand-in for the helper: one frame every 100 ms over each range, the stretch it measured or was given. */
function fakeRun(calls: Parameters<typeof runDepthVideo>[]): typeof runDepthVideo {
  return (video, out, ranges, o) => {
    calls.push([video, out, ranges, o]);
    writeFileSync(out, "depth");
    const t = ranges.flatMap(([a, b]) => Array.from({ length: Math.floor((b - a) / 100) }, (_, i) => a + i * 100));
    const run: DepthRun = {
      t,
      size: [924, 520],
      stretch: o?.stretch ?? [0.1, 0.9],
      frames: t.length,
      seconds: 1,
      predictSeconds: 0.5,
      measureSeconds: 0.1,
    };
    return run;
  };
}

describe("ensureDepthVideo", () => {
  const video = "/rec/host.mp4";

  it("measures the stretch once over the whole cut, then extends with only what is missing, on the same stretch", () => {
    const store = mkdtempSync(path.join(os.tmpdir(), "depth-video-"));
    const calls: Parameters<typeof runDepthVideo>[] = [];
    const cut: Range[] = [
      [0, 10_000],
      [20_000, 30_000],
    ];
    const file = ensureDepthVideo(video, {
      store,
      hash: "h1",
      rangesMs: [[0, 10_000]],
      sampleMs: cut,
      padMs: 0,
      readFrom: "/rec/proxy.mp4",
      run: fakeRun(calls),
    });
    expect(file).toBe(depthIndexFile(store));
    expect(calls[0][0]).toBe("/rec/proxy.mp4");
    expect(calls[0][2]).toEqual([[0, 10_000]]);
    expect(calls[0][3]).toMatchObject({ stretch: undefined, sampleMs: cut });
    let index = readDepthIndex(file!)!;
    expect(index).toMatchObject({ analyser: DEPTH_ANALYSER, name: "depth", hash: "h1", stretch: [0.1, 0.9] });
    expect(index.ranges).toEqual([[0, 10_000]]);
    expect(index.chunks.map((c) => c.file)).toEqual(["depth.0.mp4"]);
    expect(existsSync(path.join(store, "depth.0.mp4"))).toBe(true);

    // the next piece: only the new stretch, on the stretch the index keeps
    ensureDepthVideo(video, { store, hash: "h1", rangesMs: cut, padMs: 0, run: fakeRun(calls) });
    expect(calls).toHaveLength(2);
    expect(calls[1][2]).toEqual([[20_000, 30_000]]);
    expect(calls[1][3]?.stretch).toEqual([0.1, 0.9]);
    index = readDepthIndex(file!)!;
    expect(index.ranges).toEqual(cut);
    expect(index.chunks.map((c) => c.file)).toEqual(["depth.0.mp4", "depth.1.mp4"]);
    expect(index.chunks[1].t[0]).toBe(20_000);

    // everything made: nothing runs
    expect(ensureDepthVideo(video, { store, hash: "h1", rangesMs: cut, padMs: 0, run: fakeRun(calls) })).toBe(file);
    expect(calls).toHaveLength(2);
  });

  it("pads the stretches asked for, and starts again for another picture or analyser", () => {
    const store = mkdtempSync(path.join(os.tmpdir(), "depth-video-"));
    const calls: Parameters<typeof runDepthVideo>[] = [];
    ensureDepthVideo(video, { store, hash: "h1", rangesMs: [[1_000, 2_000]], run: fakeRun(calls) });
    expect(calls[0][2]).toEqual([[500, 2_500]]);
    ensureDepthVideo(video, { store, hash: "h2", rangesMs: [[1_000, 2_000]], run: fakeRun(calls) });
    expect(calls).toHaveLength(2);
    expect(calls[1][3]?.stretch).toBeUndefined();
    expect(readDepthIndex(depthIndexFile(store))!.hash).toBe("h2");
    const stale = { ...JSON.parse(readFileSync(depthIndexFile(store), "utf-8")), analyser: "old@0" };
    writeFileSync(depthIndexFile(store), JSON.stringify(stale));
    ensureDepthVideo(video, { store, hash: "h2", rangesMs: [[1_000, 2_000]], run: fakeRun(calls) });
    expect(calls).toHaveLength(3);
    expect(readDepthIndex(depthIndexFile(store))!.analyser).toBe(DEPTH_ANALYSER);
  });

  it("leaves no index and no file when the helper fails", () => {
    const store = mkdtempSync(path.join(os.tmpdir(), "depth-video-"));
    expect(() =>
      ensureDepthVideo(video, {
        store,
        hash: "h1",
        rangesMs: [[0, 1_000]],
        run: () => {
          throw new Error("no GPU");
        },
      }),
    ).toThrow("no GPU");
    expect(existsSync(depthIndexFile(store))).toBe(false);
    expect(existsSync(path.join(store, "depth.0.mp4.tmp.mp4"))).toBe(false);
  });
});

describe("depthPending", () => {
  it("is what the cut wants less what the index has made", () => {
    const store = mkdtempSync(path.join(os.tmpdir(), "depth-video-"));
    const m = manifest({ s: [[0, 10_000]] });
    expect(depthPending(store, m)).toEqual([[0, 10_500]]);
    ensureDepthVideo("/rec/host.mp4", { store, hash: "h1", rangesMs: [[0, 5_000]], padMs: 0, run: fakeRun([]) });
    expect(depthPending(store, m)).toEqual([[5_000, 10_500]]);
  });
});

describe("ensureDepthModel", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("says the depth is unavailable when there is no curl to fetch the model with", () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "depth-home-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("PATH", home);
    const run = () => ensureDepthModel();
    expect(run).toThrow(DepthUnavailableError);
    expect(run).toThrow(/downloading https:.* failed: spawnSync curl ENOENT/);
  });
});
