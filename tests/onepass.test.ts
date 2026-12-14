// The one pass over a recording (src/tools/onepass.ts, docs/layers.md § One pass): where it runs, what it falls back
// to, and what it does to the caches. No media and no Vision: the helpers are stand-ins that return frames.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MatteIndex } from "../src/compositor/matte";
import type { MouthTrack } from "../src/compositor/mouth";
import { analysisOff, releaseAnalysisLock, tryAnalysisLock } from "../src/tools/analysis-worker";
import { matteAnalyser, matteIndexFile, MatteUnavailableError, type MatteRun, type runMatte } from "../src/tools/matte";
import { ANALYSER, ANALYSER_ONEPASS, mouthTrackFile, type MouthRun } from "../src/tools/mouth";
import {
  analysisMode,
  ensureMouthAndMatte,
  markedUnsupported,
  matteChunk,
  onepassArgs,
  onepassEncoder,
  OnepassUnsupportedError,
  type runOnepass,
} from "../src/tools/onepass";

const tmp = (name: string) => mkdtempSync(path.join(os.tmpdir(), `${name}-`));
type Range = [number, number];

/** Frames at 30 fps over `rs`, with an open mouth on each. */
const framesIn = (rs: Range[]) =>
  rs.flatMap(([a, b]) => Array.from({ length: Math.floor(((b - a) * 30) / 1000) }, (_, i) => a + (i * 1000) / 30));
const mouthRun = (rs: Range[]): MouthRun => {
  const t = framesIn(rs);
  return { samples: t.map((x) => ({ t: x, m: [0, 0, 1, 1] })), frames: t.length, seconds: 0, visionSeconds: 0 };
};
const matteRun = (rs: Range[], out: string): MatteRun => {
  writeFileSync(out, "matte");
  const t = framesIn(rs);
  // a device other than "default", so ensureMatte does not decode the stand-in file to check it for noise
  return { t, size: [1920, 1080], frames: t.length, seconds: 0, visionSeconds: 0, device: "test", noisy: 0 };
};

/** Stand-ins for the helpers that record what they were asked for. */
function helpers(o: { unsupported?: boolean } = {}) {
  const calls: { onepass: Parameters<typeof runOnepass>[1][]; trackMouth: (Range[] | undefined)[] } = {
    onepass: [],
    trackMouth: [],
  };
  const onepass: typeof runOnepass = (_video, a) => {
    calls.onepass.push(a);
    if (o.unsupported) throw new OnepassUnsupportedError("an edit list of 2 edits");
    return {
      matte: a.matte ? matteRun(a.matte.ranges, a.matte.out) : undefined,
      mouth: a.mouth ? mouthRun(a.mouth) : undefined,
    };
  };
  const trackMouth = (_video: string, rs: Range[] | undefined) => {
    calls.trackMouth.push(rs);
    return mouthRun(rs ?? [[0, 1000]]);
  };
  return { calls, helpers: { onepass, trackMouth } };
}

describe("where the one pass runs", () => {
  it("on Apple silicon by default, the separate helpers elsewhere", () => {
    expect(analysisMode({}, "darwin", "arm64")).toBe("onepass");
    expect(analysisMode({}, "darwin", "x64")).toBe("separate");
    expect(analysisMode({}, "linux", "arm64")).toBe("separate");
  });

  it("STUDIO_ANALYSIS chooses, alone or beside off; off alone leaves the platform's choice", () => {
    expect(analysisMode({ STUDIO_ANALYSIS: "separate" }, "darwin", "arm64")).toBe("separate");
    expect(analysisMode({ STUDIO_ANALYSIS: "onepass" }, "darwin", "x64")).toBe("onepass");
    expect(analysisMode({ STUDIO_ANALYSIS: "off,separate" }, "darwin", "arm64")).toBe("separate");
    expect(analysisMode({ STUDIO_ANALYSIS: "off" }, "darwin", "arm64")).toBe("onepass");
    expect(analysisOff({ STUDIO_ANALYSIS: "separate,off" })).toBe(true);
    expect(analysisOff({ STUDIO_ANALYSIS: "separate" })).toBe(false);
  });

  it("encodes the matte with VideoToolbox unless STUDIO_MATTE_ENCODER=x264", () => {
    expect(onepassEncoder({})).toBe("vt");
    expect(onepassEncoder({ STUDIO_MATTE_ENCODER: "x264" })).toBe("x264");
  });

  it("gives the helper each kind of stretch in seconds, and leaves out a kind not asked for", () => {
    const matte = { ranges: [[500, 10_500]] as Range[], out: "m.mp4", quality: "balanced" as const };
    expect(
      onepassArgs("v.mp4", {
        matte: { ...matte, compute: "default", encoder: "vt" },
        mouth: [
          [0, 11_000],
          [20_000, 21_500],
        ],
        mouthOut: "l.jsonl",
      }),
    ).toEqual([
      "v.mp4",
      "--matte",
      "0.500-10.500",
      "--out",
      "m.mp4",
      "--quality",
      "balanced",
      "--compute",
      "default",
      "--encoder",
      "vt",
      "--mouth",
      "0.000-11.000",
      "--mouth",
      "20.000-21.500",
      "--mouth-out",
      "l.jsonl",
    ]);
    expect(onepassArgs("v.mp4", { mouth: [[0, 1000]], mouthOut: "l.jsonl" })).toEqual([
      "v.mp4",
      "--mouth",
      "0.000-1.000",
      "--mouth-out",
      "l.jsonl",
    ]);
  });
});

describe("the mouth track and the matte in one pass", () => {
  const home = tmp("analysis-home");
  const was = process.env.STUDIO_ANALYSIS_HOME;
  beforeAll(() => {
    process.env.STUDIO_ANALYSIS_HOME = home;
  });
  afterAll(() => {
    if (was === undefined) delete process.env.STUDIO_ANALYSIS_HOME;
    else process.env.STUDIO_ANALYSIS_HOME = was;
  });
  const keepsMs: Range[] = [
    [2_000, 10_000],
    [30_000, 40_000],
  ];
  // mouthWant: each keep padded by a second
  const want: Range[] = [
    [1_000, 11_000],
    [29_000, 41_000],
  ];
  const project = () => {
    const analysisDir = tmp("analysis");
    const video = path.join(analysisDir, "head.mp4");
    writeFileSync(video, "");
    return { analysisDir, video, hash: "abc" };
  };
  const track = (analysisDir: string) =>
    JSON.parse(readFileSync(mouthTrackFile(analysisDir, "abc"), "utf-8")) as MouthTrack;
  const index = (analysisDir: string) =>
    JSON.parse(readFileSync(matteIndexFile(path.join(analysisDir, "abc"), "balanced"), "utf-8")) as MatteIndex;
  const onepass = { STUDIO_ANALYSIS: "onepass" };

  it("a camera's matte and mouth track come from one run over the same stretches", () => {
    const p = project();
    const h = helpers();
    ensureMouthAndMatte(p.video, { ...p, keepsMs, matte: { quality: "balanced" }, env: onepass, helpers: h.helpers });
    expect(h.calls.trackMouth).toEqual([]);
    expect(h.calls.onepass).toHaveLength(1);
    expect(h.calls.onepass[0].mouth).toEqual(want);
    expect(h.calls.onepass[0].matte?.ranges).toEqual(want);
    expect(track(p.analysisDir).analyser).toBe(ANALYSER_ONEPASS);
    expect(track(p.analysisDir).ranges).toEqual(want);
    // the matte's own analyser: chunks from person-matte.swift and the one pass share an index
    expect(index(p.analysisDir).analyser).toBe(matteAnalyser("balanced"));
    expect(index(p.analysisDir).ranges).toEqual(want);
    expect(index(p.analysisDir).chunks).toHaveLength(1);
    expect(existsSync(path.join(p.analysisDir, "abc", "person.balanced.0.mp4"))).toBe(true);
    // the analysis lock is given back
    expect(existsSync(path.join(home, "analysis.lock"))).toBe(false);

    // again: nothing to do
    ensureMouthAndMatte(p.video, { ...p, keepsMs, matte: { quality: "balanced" }, env: onepass, helpers: h.helpers });
    expect(h.calls.onepass).toHaveLength(1);
  });

  it("a re-cut: only the new stretch, and the matte only where it is missing", () => {
    const p = project();
    const h = helpers();
    ensureMouthAndMatte(p.video, { ...p, keepsMs, matte: { quality: "balanced" }, env: onepass, helpers: h.helpers });
    ensureMouthAndMatte(p.video, {
      ...p,
      keepsMs: [...keepsMs, [60_000, 64_000]],
      matte: { quality: "balanced" },
      env: onepass,
      helpers: h.helpers,
    });
    expect(h.calls.onepass[1].mouth).toEqual([[59_000, 65_000]]);
    expect(h.calls.onepass[1].matte?.ranges).toEqual([[59_000, 65_000]]);
    expect(index(p.analysisDir).chunks.map((c) => c.file)).toEqual(["person.balanced.0.mp4", "person.balanced.1.mp4"]);
  });

  it("not a camera, or the matte made already: the landmarks alone, still from the one pass", () => {
    const p = project();
    const h = helpers();
    ensureMouthAndMatte(p.video, { ...p, keepsMs, env: onepass, helpers: h.helpers });
    expect(h.calls.onepass).toHaveLength(1);
    expect(h.calls.onepass[0].matte).toBeUndefined();
    expect(h.calls.onepass[0].mouth).toEqual(want);
    expect(existsSync(matteIndexFile(path.join(p.analysisDir, "abc"), "balanced"))).toBe(false);

    // the matte covers the stretches (made by the worker, say), the mouth track does not: no matte run
    const q = project();
    const g = helpers();
    ensureMouthAndMatte(q.video, { ...q, keepsMs, matte: { quality: "balanced" }, env: onepass, helpers: g.helpers });
    writeFileSync(mouthTrackFile(q.analysisDir, "abc"), "{}"); // lost
    ensureMouthAndMatte(q.video, { ...q, keepsMs, matte: { quality: "balanced" }, env: onepass, helpers: g.helpers });
    expect(g.calls.onepass).toHaveLength(2);
    expect(g.calls.onepass[1].matte).toBeUndefined();
    expect(g.calls.onepass[1].mouth).toEqual(want);
  });

  it("the analysis lock held by another process: the landmarks alone, the matte left to the worker", () => {
    const p = project();
    const h = helpers();
    // pid 1 (launchd, init) is always alive
    mkdirSync(path.join(home, "analysis.lock"), { recursive: true });
    writeFileSync(path.join(home, "analysis.lock", "pid"), "1");
    try {
      expect(tryAnalysisLock()).toBe(false);
      ensureMouthAndMatte(p.video, { ...p, keepsMs, matte: { quality: "balanced" }, env: onepass, helpers: h.helpers });
    } finally {
      writeFileSync(path.join(home, "analysis.lock", "pid"), String(process.pid));
      releaseAnalysisLock();
    }
    expect(h.calls.onepass).toHaveLength(1);
    expect(h.calls.onepass[0].matte).toBeUndefined();
    expect(existsSync(matteIndexFile(path.join(p.analysisDir, "abc"), "balanced"))).toBe(false);
    expect(tryAnalysisLock()).toBe("taken");
    expect(tryAnalysisLock()).toBe("mine");
    releaseAnalysisLock();
  });

  it("a file the one pass cannot read as ffmpeg does, or separate mode: mouth-track.swift, its own analyser", () => {
    const p = project();
    const h = helpers({ unsupported: true });
    const logs: string[] = [];
    ensureMouthAndMatte(p.video, {
      ...p,
      keepsMs,
      matte: { quality: "balanced" },
      env: onepass,
      log: (s) => logs.push(s),
      helpers: h.helpers,
    });
    expect(h.calls.onepass).toHaveLength(1);
    expect(h.calls.trackMouth).toEqual([want]);
    expect(track(p.analysisDir).analyser).toBe(ANALYSER);
    expect(logs.some((l) => l.includes("an edit list of 2 edits") && l.includes("separate helpers"))).toBe(true);
    // the matte was not made: it is the worker's, as before
    expect(existsSync(matteIndexFile(path.join(p.analysisDir, "abc"), "balanced"))).toBe(false);
    // and on the next run that file goes straight to mouth-track.swift: the one pass is not tried again
    writeFileSync(mouthTrackFile(p.analysisDir, "abc"), "{}");
    ensureMouthAndMatte(p.video, { ...p, keepsMs, matte: { quality: "balanced" }, env: onepass, helpers: h.helpers });
    expect(h.calls.onepass).toHaveLength(1);
    expect(h.calls.trackMouth).toEqual([want, want]);

    const q = project();
    const g = helpers();
    ensureMouthAndMatte(q.video, {
      ...q,
      keepsMs,
      matte: { quality: "balanced" },
      env: { STUDIO_ANALYSIS: "separate" },
      helpers: g.helpers,
    });
    expect(g.calls.onepass).toEqual([]);
    expect(g.calls.trackMouth).toEqual([want]);
  });

  it("a track from the other helper is made again, not extended: the two are never mixed", () => {
    const p = project();
    const separate = helpers();
    ensureMouthAndMatte(p.video, { ...p, keepsMs, env: { STUDIO_ANALYSIS: "separate" }, helpers: separate.helpers });
    expect(track(p.analysisDir).analyser).toBe(ANALYSER);
    const one = helpers();
    ensureMouthAndMatte(p.video, { ...p, keepsMs, env: onepass, helpers: one.helpers });
    expect(one.calls.onepass[0].mouth).toEqual(want);
    expect(track(p.analysisDir).analyser).toBe(ANALYSER_ONEPASS);
  });
});

describe("the matte alone", () => {
  const setup = (o: { fail?: "unsupported" | "crash" | "unavailable" } = {}) => {
    const store = tmp("store");
    const video = path.join(store, "head.mp4");
    writeFileSync(video, "");
    const calls = { onepass: [] as Parameters<typeof runOnepass>[1][], runMatte: [] as Range[][] };
    const onepass: typeof runOnepass = (_v, a) => {
      calls.onepass.push(a);
      if (o.fail === "unsupported") throw new OnepassUnsupportedError("a rotated picture");
      if (o.fail === "crash") throw new Error("analyse-onepass: reader: failed");
      if (o.fail === "unavailable") throw new MatteUnavailableError("swiftc failed");
      return { matte: matteRun(a.matte!.ranges, a.matte!.out) };
    };
    const person: typeof runMatte = (_v, out, rs) => {
      calls.runMatte.push(rs);
      return matteRun(rs, out);
    };
    return { store, video, calls, helpers: { onepass, runMatte: person } };
  };
  const todo: Range[] = [[0, 10_000]];

  it("is the one pass, with no landmarks, on Apple silicon; person-matte.swift under separate", () => {
    const s = setup();
    const out = path.join(s.store, "m.mp4");
    const run = matteChunk(s.video, todo, out, "balanced", {
      store: s.store,
      env: { STUDIO_ANALYSIS: "onepass" },
      helpers: s.helpers,
    });
    expect(run.frames).toBe(300);
    expect(s.calls.onepass).toHaveLength(1);
    expect(s.calls.onepass[0].mouth).toBeUndefined();
    expect(s.calls.onepass[0].matte?.ranges).toEqual(todo);
    expect(s.calls.runMatte).toEqual([]);
    matteChunk(s.video, todo, out, "balanced", {
      store: s.store,
      env: { STUDIO_ANALYSIS: "separate" },
      helpers: s.helpers,
    });
    expect(s.calls.onepass).toHaveLength(1);
    expect(s.calls.runMatte).toEqual([todo]);
  });

  it("a file the one pass cannot read: person-matte.swift, and noted so the next piece goes straight there", () => {
    const s = setup({ fail: "unsupported" });
    const out = path.join(s.store, "m.mp4");
    const env = { STUDIO_ANALYSIS: "onepass" };
    matteChunk(s.video, todo, out, "balanced", { store: s.store, env, helpers: s.helpers });
    expect(s.calls.runMatte).toEqual([todo]);
    expect(markedUnsupported(s.store, s.video)).toBe(true);
    matteChunk(s.video, todo, out, "balanced", { store: s.store, env, helpers: s.helpers });
    expect(s.calls.onepass).toHaveLength(1);
    expect(s.calls.runMatte).toEqual([todo, todo]);
    // the file changes: tried again
    writeFileSync(s.video, "new picture");
    expect(markedUnsupported(s.store, s.video)).toBe(false);
  });

  it("a failed run falls back without a note; a helper that cannot be built is the caller's to report", () => {
    const s = setup({ fail: "crash" });
    const env = { STUDIO_ANALYSIS: "onepass" };
    matteChunk(s.video, todo, path.join(s.store, "m.mp4"), "balanced", { store: s.store, env, helpers: s.helpers });
    expect(s.calls.runMatte).toEqual([todo]);
    expect(markedUnsupported(s.store, s.video)).toBe(false);
    const u = setup({ fail: "unavailable" });
    expect(() =>
      matteChunk(u.video, todo, path.join(u.store, "m.mp4"), "balanced", { store: u.store, env, helpers: u.helpers }),
    ).toThrow(MatteUnavailableError);
  });
});
