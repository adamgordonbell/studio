// The analysis store (src/store.ts, docs/architecture.md § The analysis store): one directory per recording, a
// manifest of what each script's cut keeps and what its layout needs, and the analyses beside it by source time.
// Ranges made are reused; a re-cut makes only what no cut kept before; the person matte of the layout before the
// store moves in rather than being made again; face positions are shared by every script that cuts the recording.
// No media: the matte indexes are written by hand and the face detector is a stand-in.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { MatteIndex } from "../src/compositor/matte";
import type { Composition } from "../src/types/composition";
import { mergeRanges, missingRanges, padRanges, pieces, type Range } from "../src/lib/ranges";
import { matteProgress, matteWants, migrateMattes, openStore, readManifest, withRanges } from "../src/store";
import { parseKeeps } from "../src/compiler/keeps";
import { coverageOf, cutHash, ensureStoreFaces, unionSamples, type FaceData } from "../src/store-faces";
import {
  acquireAnalysisLock,
  analysisOff,
  MAX_PIECE_MS,
  nextPiece,
  pendingOf,
  releaseAnalysisLock,
} from "../src/tools/analysis-worker";
import {
  finalMattes,
  JOIN_MS,
  matteAnalyser,
  matteIndexFile,
  matteIndexFor,
  PAD_MS,
  readMatteIndex,
} from "../src/tools/matte";
import { keepFacesSidecar } from "../src/sidecars";

// The fixtures are .balanced mattes: the level every platform makes when asked (the default is per platform).
beforeAll(() => vi.stubEnv("STUDIO_MATTE", "balanced"));
afterAll(() => vi.unstubAllEnvs());

const tmp = (name: string) => mkdtempSync(path.join(os.tmpdir(), `${name}-`));

/** A matte index that has made `ranges` (one chunk per range, frames at 30 fps). */
function writeIndex(store: string, ranges: Range[], hash = "abc"): void {
  const index: MatteIndex = {
    version: 1,
    analyser: matteAnalyser("balanced"),
    quality: "balanced",
    name: "person",
    video: "head.mp4",
    hash,
    size: [1920, 1080],
    ranges: mergeRanges(ranges),
    chunks: ranges.map(([a, b], n) => ({
      file: `person.balanced.${n}.mp4`,
      rate: 30,
      t: Array.from({ length: Math.floor(((b - a) * 30) / 1000) }, (_, i) => a + (i * 1000) / 30),
    })),
  };
  writeFileSync(matteIndexFile(store, "balanced"), JSON.stringify(index));
}

describe("ranges", () => {
  it("merge, subtract, pad and split", () => {
    expect(
      mergeRanges([
        [5, 8],
        [0, 2],
        [2, 3],
      ]),
    ).toEqual([
      [0, 3],
      [5, 8],
    ]);
    expect(
      mergeRanges(
        [
          [0, 2],
          [5, 8],
        ],
        3,
      ),
    ).toEqual([[0, 8]]);
    expect(
      missingRanges(
        [[0, 10]],
        [
          [2, 4],
          [6, 12],
        ],
      ),
    ).toEqual([
      [0, 2],
      [4, 6],
    ]);
    expect(missingRanges([[0, 10]], [[0, 10]])).toEqual([]);
    expect(
      padRanges(
        [
          [1000, 2000],
          [4000, 5000],
        ],
        500,
      ),
    ).toEqual([
      [500, 2500],
      [3500, 5500],
    ]);
    expect(padRanges([[100, 200]], 500)).toEqual([[0, 700]]);
    expect(pieces([[0, 25_000]], 10_000)).toEqual([
      [0, 10_000],
      [10_000, 20_000],
      [20_000, 25_000],
    ]);
    expect(withRanges({ a: [[0, 1]], b: [[2, 3]] }, "a", [])).toEqual({ b: [[2, 3]] });
  });
});

describe("the store's manifest", () => {
  it("is one directory per recording, keyed by its picture hash, shared by every script", () => {
    const analysis = tmp("store");
    const video = path.join(analysis, "head.mp4");
    const dir = openStore(analysis, video, "abc", (m) => {
      m.eager = true;
      m.keeps.talk = [[10_000, 20_000]];
    });
    expect(dir).toBe(path.join(analysis, "abc"));
    openStore(analysis, video, "abc", (m) => {
      m.keeps.short = [[15_000, 30_000]];
    });
    const m = readManifest(dir)!;
    expect(m.keeps).toEqual({ talk: [[10_000, 20_000]], short: [[15_000, 30_000]] });
    expect(m.src).toBe(path.resolve(video));
    // the matte is wanted over both cuts, padded and joined as the matte pads
    expect(matteWants(m, PAD_MS, JOIN_MS).all).toEqual([[9_500, 30_500]]);
  });

  it("wants a layout's needs first, and a camera's every keep; a recording that is not a camera only its needs", () => {
    const analysis = tmp("store");
    const dir = openStore(analysis, path.join(analysis, "head.mp4"), "abc", (m) => {
      m.keeps.talk = [[0, 60_000]];
      m.needs.talk = [[40_000, 42_000]];
    });
    expect(pendingOf(dir, readManifest(dir)!)).toEqual([[39_500, 42_500]]);
    openStore(analysis, path.join(analysis, "head.mp4"), "abc", (m) => {
      m.eager = true;
    });
    // the needs come first, then the rest of the cut
    expect(pendingOf(dir, readManifest(dir)!)).toEqual([
      [39_500, 42_500],
      [0, 39_500],
      [42_500, 60_500],
    ]);
  });
});

describe("reuse and the re-cut", () => {
  it("made ranges are not made again; a re-cut makes only the source it did not keep before", () => {
    const analysis = tmp("store");
    const video = path.join(analysis, "head.mp4");
    writeFileSync(video, "");
    const dir = openStore(analysis, video, "abc", (m) => {
      m.eager = true;
      m.keeps.talk = [
        [10_000, 20_000],
        [40_000, 50_000],
      ];
    });
    // the worker made everything the first cut wanted
    writeIndex(dir, matteWants(readManifest(dir)!, PAD_MS, JOIN_MS).all);
    expect(pendingOf(dir, readManifest(dir)!)).toEqual([]);
    expect(
      matteProgress(
        readManifest(dir)!,
        [
          [9_500, 20_500],
          [39_500, 50_500],
        ],
        PAD_MS,
        JOIN_MS,
      ).share,
    ).toBe(1);
    expect(nextPiece([analysis])).toBeUndefined();

    // the re-cut: one keep moves later (40–50 s → 44–56 s), the other is kept as it was
    openStore(analysis, video, "abc", (m) => {
      m.keeps.talk = [
        [10_000, 20_000],
        [44_000, 56_000],
      ];
    });
    const todo = pendingOf(dir, readManifest(dir)!);
    expect(todo).toEqual([[50_500, 56_500]]);
    const p = nextPiece([analysis])!;
    expect(p.range).toEqual([50_500, 56_500]);
    expect(p.store).toBe(dir);
    // a layout edit (a layer behind the person over part of the cut) asks for nothing new
    openStore(analysis, video, "abc", (m) => {
      m.needs.talk = [[45_000, 47_000]];
    });
    expect(pendingOf(dir, readManifest(dir)!)).toEqual([[50_500, 56_500]]);
  });

  it("a long stretch is made a piece at a time", () => {
    const analysis = tmp("store");
    const video = path.join(analysis, "head.mp4");
    writeFileSync(video, "");
    openStore(analysis, video, "abc", (m) => {
      m.eager = true;
      m.keeps.talk = [[0, 60_000]];
    });
    const p = nextPiece([analysis])!;
    expect(p.range).toEqual([0, MAX_PIECE_MS]);
  });
});

describe("migration", () => {
  it("a person matte from before the store moves into it, chunks renamed, and is not made again", () => {
    const analysis = tmp("store");
    const old: MatteIndex = {
      version: 1,
      analyser: matteAnalyser("balanced"),
      quality: "balanced",
      name: "person",
      video: "head.mp4",
      hash: "abc",
      size: [1920, 1080],
      ranges: [[1000, 5000]],
      chunks: [{ file: "abc.person.balanced.0.mp4", rate: 30, t: [1000, 1033.3], checked: "regions@1" }],
    };
    writeFileSync(path.join(analysis, "abc.person.balanced.json"), JSON.stringify(old));
    writeFileSync(path.join(analysis, "abc.person.balanced.0.mp4"), "matte");
    writeFileSync(path.join(analysis, "abc.plate.png"), "other analyses stay where they are");
    migrateMattes(analysis, "abc");
    const moved = JSON.parse(readFileSync(path.join(analysis, "abc", "person.balanced.json"), "utf-8")) as MatteIndex;
    expect(moved.ranges).toEqual([[1000, 5000]]);
    expect(moved.chunks[0].file).toBe("person.balanced.0.mp4");
    expect(readFileSync(path.join(analysis, "abc", "person.balanced.0.mp4"), "utf-8")).toBe("matte");
    expect(readdirSync(analysis).sort()).toEqual(["abc", "abc.plate.png"]);
    // openStore migrates too, and the store then wants only what the old matte lacks
    const dir = openStore(analysis, path.join(analysis, "head.mp4"), "abc", (m) => {
      m.needs.talk = [[2000, 8000]];
    });
    expect(pendingOf(dir, readManifest(dir)!)).toEqual([[5000, 8500]]);
  });
});

describe("face positions in the store", () => {
  const quiet = () => vi.spyOn(console, "log").mockImplementation(() => undefined);
  const sample = (t: number) => ({ timeMs: t, faces: [{ x: t / 1e6 }] });
  /** The stand-in detector: a sample every 200 ms on a fixed grid, as generate-face-bounds.py samples. */
  const detector =
    (calls: Range[][]) =>
    (ranges: Range[]): FaceData => {
      calls.push(ranges);
      const samples = ranges.flatMap(([a, b]) => {
        const out = [];
        for (let t = Math.ceil(a / 200) * 200; t < b; t += 200) out.push(sample(t));
        return out;
      });
      return { sampleIntervalMs: 200, samples };
    };
  const base = (analysis: string, video: string, calls: Range[][]) => ({
    analysisDir: analysis,
    hash: "abc",
    durationMs: 120_000,
    python: () => "python",
    repoRoot: ".",
    detector: detector(calls),
  });

  it("two scripts cutting one recording share it; the second detects only what the first did not keep", () => {
    const log = quiet();
    const analysis = tmp("faces");
    const video = path.join(analysis, "head.mp4");
    const calls: Range[][] = [];
    const a = ensureStoreFaces(video, { ...base(analysis, video, calls), keeps: [[10_000, 20_000]] });
    expect(calls).toEqual([[[8_000, 22_000]]]);
    expect(a.detected).toBe(true);
    // the same cut again: nothing
    expect(ensureStoreFaces(video, { ...base(analysis, video, calls), keeps: [[10_000, 20_000]] }).detected).toBe(
      false,
    );
    // another script, overlapping: only the new part
    const b = ensureStoreFaces(video, { ...base(analysis, video, calls), keeps: [[15_000, 40_000]] });
    expect(calls[1]).toEqual([[22_000, 42_000]]);
    expect(b.ranges).toEqual([[8_000, 42_000]]);
    // every sample once, in order
    const times = b.data.samples.map((s) => s.timeMs);
    expect(times).toEqual([...new Set(times)].sort((x, y) => x - y));
    log.mockRestore();
  });

  it("positions kept before the store are read into it, not detected again", () => {
    const log = quiet();
    const root = tmp("faces-project");
    writeFileSync(path.join(root, "studio.yaml"), "name: t\n");
    mkdirSync(path.join(root, "media"), { recursive: true });
    const video = path.join(root, "media", "head.mp4");
    writeFileSync(video, "");
    const analysis = path.join(root, ".studio", "analysis");
    // a whole-file sidecar, as the examples have
    const whole = { sampleIntervalMs: 200, samples: [sample(0), sample(200), sample(400)] };
    writeFileSync(
      path.join(root, "media", "head.faces.json"),
      JSON.stringify({ video: "head.mp4", hash: "abc", data: whole }),
    );
    const calls: Range[][] = [];
    const got = ensureStoreFaces(video, { ...base(analysis, video, calls), keeps: [[30_000, 50_000]] });
    expect(calls).toEqual([]);
    expect(got.data.samples).toEqual(whole.samples);
    // and kept with the project as one file, the sidecar unchanged when nothing was added
    const before = readFileSync(path.join(root, "media", "head.faces.json"), "utf-8");
    keepFacesSidecar(video, "abc", got.data);
    const after = JSON.parse(readFileSync(path.join(root, "media", "head.faces.json"), "utf-8")) as {
      data: FaceData;
    };
    expect(after.data.samples).toEqual(whole.samples);
    expect(before.length).toBeGreaterThan(0);
    log.mockRestore();
  });

  it("a script's cut positions from before the store (keyed by picture and cut) are read for that cut", () => {
    const log = quiet();
    const root = tmp("faces-project");
    writeFileSync(path.join(root, "studio.yaml"), "name: t\n");
    mkdirSync(path.join(root, "media"), { recursive: true });
    const video = path.join(root, "media", "head.mp4");
    writeFileSync(video, "");
    const msm = path.join(root, "media", "Camera.edits.msm");
    writeFileSync(msm, "10000-20000\n");
    const cut = { sampleIntervalMs: 200, samples: Array.from({ length: 70 }, (_, i) => sample(8_000 + i * 200)) };
    writeFileSync(
      path.join(root, "media", "head.talk.faces.json"),
      JSON.stringify({ video: "head.mp4", hash: cutHash("abc", "10000-20000\n"), data: cut }),
    );
    const calls: Range[][] = [];
    const analysis = path.join(root, ".studio", "analysis");
    const got = ensureStoreFaces(video, {
      ...base(analysis, video, calls),
      keeps: parseKeeps(readFileSync(msm, "utf-8")),
      edits: msm,
    });
    expect(calls).toEqual([]);
    expect(got.data.samples.length).toBe(70);
    log.mockRestore();
  });

  it("the script cache's face-bounds file from before is read once; a re-cut after it still detects the new keep", () => {
    const log = quiet();
    const analysis = tmp("faces-oldcache");
    const video = path.join(analysis, "head.mp4");
    const out = path.join(analysis, "out");
    mkdirSync(out, { recursive: true });
    const oldCache = {
      file: path.join(out, "face-bounds-head.json"),
      hashFile: path.join(out, "face-bounds-head.picturehash"),
    };
    // before the store: positions of the whole recording, the hash file saying so
    writeFileSync(oldCache.file, JSON.stringify({ sampleIntervalMs: 200, samples: [sample(0), sample(200)] }));
    writeFileSync(oldCache.hashFile, "abc");
    const calls: Range[][] = [];
    const a = ensureStoreFaces(video, { ...base(analysis, video, calls), keeps: [[10_000, 20_000]], oldCache });
    expect(calls).toEqual([]);
    expect(a.ranges).toEqual([[0, 120_000]]);
    expect(existsSync(oldCache.hashFile)).toBe(false);
    // a fresh store whose face-bounds file is now only a cut's (compile writes it from the store, with no hash file)
    const fresh = tmp("faces-oldcache-2");
    const c1 = ensureStoreFaces(video, {
      ...base(fresh, video, calls),
      keeps: [[10_000, 20_000]],
      oldCache: { ...oldCache },
    });
    writeFileSync(oldCache.file, JSON.stringify(c1.data));
    const c2 = ensureStoreFaces(video, { ...base(fresh, video, calls), keeps: [[10_000, 25_000]], oldCache });
    expect(c2.detected).toBe(true);
    expect(calls.at(-1)).toEqual([[22_000, 27_000]]);
    log.mockRestore();
  });

  it("coverage and union of samples", () => {
    expect(coverageOf([sample(1000), sample(1200), sample(1400), sample(5000)], 200)).toEqual([
      [800, 1600],
      [4800, 5200],
    ]);
    expect(
      unionSamples([sample(0), sample(400)], [sample(200), { timeMs: 400, faces: [] }]).map((s) => s.faces.length),
    ).toEqual([1, 1, 1]);
    expect(parseKeeps("# cut\n100-200\n300-400 # a note\n")).toEqual([
      [100, 200],
      [300, 400],
    ]);
  });
});

describe("the analysis lock and the worker switch", () => {
  const home = tmp("analysis-home");
  const was = process.env.STUDIO_ANALYSIS_HOME;
  beforeAll(() => {
    process.env.STUDIO_ANALYSIS_HOME = home;
  });
  afterAll(() => {
    if (was === undefined) delete process.env.STUDIO_ANALYSIS_HOME;
    else process.env.STUDIO_ANALYSIS_HOME = was;
  });

  it("is taken and released; a lock whose process is gone is taken over", () => {
    acquireAnalysisLock();
    expect(readFileSync(path.join(home, "analysis.lock", "pid"), "utf-8")).toBe(String(process.pid));
    releaseAnalysisLock();
    expect(existsSync(path.join(home, "analysis.lock"))).toBe(false);
    // a dead holder (pid 2^22 + 7 is far above any pid in use)
    mkdirSync(path.join(home, "analysis.lock"));
    writeFileSync(path.join(home, "analysis.lock", "pid"), String(4_194_311));
    acquireAnalysisLock({ pollMs: 10 });
    expect(readFileSync(path.join(home, "analysis.lock", "pid"), "utf-8")).toBe(String(process.pid));
    releaseAnalysisLock();
  });

  /** Another process holds the lock (its parent stands in for the worker) while `fn` runs. */
  const whileWorkerHolds = (fn: () => void) => {
    const lock = path.join(home, "analysis.lock");
    mkdirSync(lock);
    writeFileSync(path.join(lock, "pid"), String(process.ppid));
    try {
      fn();
    } finally {
      rmSync(lock, { recursive: true });
    }
  };

  it("a compile naming the matte keeps the stretch a worker adds meanwhile, and does not wait for it", () => {
    const store = tmp("store");
    writeIndex(store, [[0, 1000]]);
    const o = { store, hash: "abc", quality: "balanced" as const };
    const file = matteIndexFile(store, "balanced");
    whileWorkerHolds(() => {
      matteIndexFor("head.mp4", {
        ...o,
        // read once the index has been: the worker's piece lands between the compile's read and its write
        get publicSrc() {
          writeIndex(store, [
            [0, 1000],
            [5000, 6000],
          ]);
          return "media/head.mp4";
        },
      });
    });
    expect(readMatteIndex(file)?.ranges).toEqual([
      [0, 1000],
      [5000, 6000],
    ]);
    // the lock free, the paths go in beside the stretches
    matteIndexFor("head.mp4", { ...o, publicSrc: "media/head.mp4" });
    expect(readMatteIndex(file)).toMatchObject({
      src: "media/head.mp4",
      ranges: [
        [0, 1000],
        [5000, 6000],
      ],
    });
    expect(existsSync(path.join(home, "analysis.lock"))).toBe(false);
  });

  it("a compile makes a missing matte index while a worker is busy, never over the worker's", () => {
    const store = tmp("store");
    const file = matteIndexFile(store, "balanced");
    const o = { store, hash: "abc", quality: "balanced" as const };
    whileWorkerHolds(() => {
      matteIndexFor("head.mp4", { ...o, publicSrc: "media/head.mp4" });
      expect(readMatteIndex(file)).toMatchObject({ src: "media/head.mp4", ranges: [] });
      rmSync(file);
      matteIndexFor("head.mp4", {
        ...o,
        get publicSrc() {
          writeIndex(store, [[0, 1000]]);
          return "media/head.mp4";
        },
      });
    });
    expect(readMatteIndex(file)?.ranges).toEqual([[0, 1000]]);
    expect(readdirSync(store)).toEqual([path.basename(file)]);
  });

  it("a final render's matte is made under the lock", () => {
    const dir = tmp("final");
    const file = matteIndexFile(dir, "balanced");
    writeIndex(dir, [[0, 1000]]);
    writeFileSync(file, JSON.stringify({ ...readMatteIndex(file), src: "head.mp4" }));
    writeFileSync(path.join(dir, "head.mp4"), "no video"); // so making it fails, after the lock is taken
    const props = { mattes: { person: path.basename(file) } };
    const layers = [{ name: "video", zIndex: 0, entries: [{ startMs: 0, endMs: 1000, component: "video", props }] }];
    // a lock left by a dead process: whoever takes the lock clears it
    mkdirSync(path.join(home, "analysis.lock"));
    writeFileSync(path.join(home, "analysis.lock", "pid"), String(4_194_311));
    vi.stubEnv("STUDIO_MATTE_FINAL", "accurate");
    try {
      expect(() => {
        finalMattes({ layers } as unknown as Composition, dir);
      }).toThrow();
      expect(existsSync(path.join(home, "analysis.lock"))).toBe(false);
    } finally {
      vi.stubEnv("STUDIO_MATTE_FINAL", undefined);
      rmSync(path.join(home, "analysis.lock"), { recursive: true, force: true });
    }
  });

  it("starts no background worker under a test runner or STUDIO_ANALYSIS=off", () => {
    expect(analysisOff({ VITEST: "true" })).toBe(true);
    expect(analysisOff({ STUDIO_ANALYSIS: "off" })).toBe(true);
    expect(analysisOff({})).toBe(false);
  });
});
