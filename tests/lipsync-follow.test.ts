import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { formatReading, writeSyncSidecar, type LipsyncReading } from "../src/tools/lipsync";

// The lip-sync measurement's pure parts (src/tools/helpers/measure-lipsync.py): splitting face boxes into stretches where
// the face holds still, the crops those stretches get, the time buckets and the drift trend. The repo has no
// Python test runner, so each case runs a few lines of Python against the script, through the repo's venv,
// and hands back JSON. The measurement on real footage is checked by hand (docs/architecture.md § Lip sync).

const ROOT = path.resolve(__dirname, "..");
const PY = path.join(ROOT, ".venv/bin/python");
const SCRIPT = path.join(ROOT, "src/tools/helpers/measure-lipsync.py");

/** Run `body` with the script loaded as `ml`; it must leave its answer in `out`. */
function py(body: string): unknown {
  const code = [
    "import importlib.util, json, sys",
    `spec = importlib.util.spec_from_file_location("ml", ${JSON.stringify(SCRIPT)})`,
    "ml = importlib.util.module_from_spec(spec); spec.loader.exec_module(ml)",
    body,
    "print(json.dumps(out))",
  ].join("\n");
  return JSON.parse(execFileSync(PY, ["-c", code], { encoding: "utf-8" }).trim().split("\n").pop()!);
}

const haveVenv = existsSync(PY);
// Each test starts Python and imports numpy: a second or two when the machine is idle, past vitest's 5 s default
// when `just test` runs it alongside a build or a download.
const SLOW = { timeout: 30_000 };

// a 4K frame: full-frame head (face 700 px high, centre 1800,700), a picture-in-picture bottom right
// (face 300 px, centre 3100,1480), and a column (face 790 px, centre 2560,600)
const FULL = "(1800, 700, 700)";
const PIP = "(3100, 1480, 300)";
const COLUMN = "(2560, 600, 790)";

describe.skipIf(!haveVenv)("lip sync: stretches where the face holds still", SLOW, () => {
  it("a jump between layouts starts a new stretch, and no face ends one", () => {
    const runs = py(`
s = [(t / 2, ${FULL}) for t in range(0, 10)] + [(t / 2, ${PIP}) for t in range(10, 20)] \\
  + [(t / 2, None) for t in range(20, 26)] + [(t / 2, ${COLUMN}) for t in range(26, 30)]
out = [[r[0][0], r[-1][0], len(r)] for r in ml.stable_stretches(s)]`);
    expect(runs).toEqual([
      [0, 4.5, 10],
      [5, 9.5, 10],
      [13, 14.5, 4],
    ]);
  });

  it("a head that moves a little, or one missed sample, stays one stretch", () => {
    const runs = py(`
s = [(t / 2, (1800 + 30 * t, 700 + 10 * (t % 3), 700 + 5 * t)) for t in range(12)]
s[5] = (2.5, None)       # the detector missed one frame
s[8] = (4.0, ${PIP})     # a stray box on one sample
out = [[r[0][0], r[-1][0], len(r)] for r in ml.stable_stretches(s)]`);
    expect(runs).toEqual([[0, 5.5, 10]]);
  });

  it("the full frame and a column of the same head are different places", () => {
    expect(py(`out = ml.same_place(${FULL}, ${COLUMN})`)).toBe(false);
    expect(py(`out = ml.same_place(${FULL}, (1850, 720, 760))`)).toBe(true);
  });

  it("the share of samples in the longest stretch: 1 for a raw take, low for a finished video", () => {
    expect(py(`out = ml.stable_share([(t, ${FULL}) for t in range(50)])`)).toBe(1);
    expect(
      py(
        `out = ml.stable_share([(0, ${FULL}), (20, None), (40, ${PIP}), (60, None), (80, ${COLUMN}), (100, ${FULL})])`,
      ),
    ).toBeCloseTo(1 / 6);
  });

  it("each stretch gets a crop at the file's resolution, reaching halfway to the next but no further", () => {
    const segs = py(`
s = [(t / 2, ${FULL}) for t in range(0, 10)] + [(t / 2, ${PIP}) for t in range(10, 20)]
out = ml.segments_from(ml.stable_stretches(s), 0.5, 10.0, 3840, 2160)`) as {
      from: number;
      to: number;
      crop: [number, number, number];
      faceFrac: number;
    }[];
    expect(segs.map((s) => [s.from, s.to])).toEqual([
      [0, 4.75],
      [4.75, 9.75],
    ]);
    // side = 2.6 face heights; the picture-in-picture crop is held inside the frame
    expect(segs[0].crop).toEqual([1820, 890, 0]);
    expect(segs[1].crop).toEqual([780, 2710, 1090]);
    expect(segs[1].faceFrac).toBeCloseTo(300 / 2160);
  });

  it("a stretch of one sample is too short to crop", () => {
    expect(py(`out = ml.segments_from([[(1.0, ${PIP})]], 0.5, 10.0, 3840, 2160)`)).toEqual([]);
  });
});

describe.skipIf(!haveVenv)("lip sync: buckets and drift", SLOW, () => {
  it("about 20 s buckets, 2 to 8 of them", () => {
    expect((py("out = ml.bucket_spans(118.0)") as unknown[]).length).toBe(6);
    expect((py("out = ml.bucket_spans(25.0)") as unknown[]).length).toBe(2);
    expect((py("out = ml.bucket_spans(1016.0)") as unknown[]).length).toBe(8);
  });

  it("a bucket's offset leaves out pairings far from the reading", () => {
    const b = py(
      `out = ml.buckets([(1000, 20), (2000, 30), (3000, 250), (25000, 10)], 22.0, [(0, 20), (20, 40), (40, 60)])`,
    );
    expect(b).toEqual([
      { fromS: 0, toS: 20, events: 2, offsetMs: 25 },
      { fromS: 20, toS: 40, events: 1, offsetMs: 10 },
      { fromS: 40, toS: 60, events: 0, offsetMs: null },
    ]);
  });

  it("finds a steady drift in ms per minute", () => {
    const t = py(`
import numpy as np
rng = np.random.default_rng(1)
pairs = [(r, 20 + 10 * r / 60000 + rng.normal(0, 15)) for r in np.linspace(0, 120000, 60)]
out = ml.fit_trend(pairs, 30.0)`) as { msPerMin: number; seMsPerMin: number; note: string; events: number };
    expect(t.events).toBe(60);
    expect(t.msPerMin).toBeGreaterThan(10 - 3 * t.seMsPerMin);
    expect(t.msPerMin).toBeLessThan(10 + 3 * t.seMsPerMin);
    expect(t.note).toMatch(/^drifts \+/);
  });

  it("a flat offset reads as no drift the events can show", () => {
    const t = py(`
import numpy as np
rng = np.random.default_rng(2)
pairs = [(r, 21 + rng.normal(0, 15)) for r in np.linspace(0, 118000, 40)]
out = ml.fit_trend(pairs, 21.0)`) as { note: string };
    expect(t.note).toMatch(/^no drift the events can show/);
  });

  it("too few events, or too short a span, gives no slope", () => {
    const few = py(`out = ml.fit_trend([(r * 10000, 20) for r in range(8)], 20.0)`) as Record<string, unknown>;
    expect(few.msPerMin).toBeUndefined();
    expect(few.note).toMatch(/too few lip events to tell drift \(8 over 70 s\)/);
    const short = py(`out = ml.fit_trend([(r * 1000, 20) for r in range(20)], 20.0)`) as Record<string, unknown>;
    expect(short.msPerMin).toBeUndefined();
  });

  it("the report keeps quarters and adds buckets and trend", () => {
    const r = py(`
import numpy as np
rng = np.random.default_rng(3)
pairs = [(r, 25 + rng.normal(0, 12)) for r in np.linspace(500, 117000, 50)] + [(r, rng.uniform(-350, 270)) for r in np.linspace(0, 118000, 40)]
out = ml.report(pairs, 118.0, {"frames": 3500}, False)`) as LipsyncReading & { frames: number };
    expect(r.ok).toBe(true);
    expect(r.frames).toBe(3500);
    expect(r.offsetMs).toBeGreaterThan(15);
    expect(r.offsetMs).toBeLessThan(35);
    expect(r.quarters?.map((q) => [q.fromS, q.toS])).toEqual([
      [0, 30],
      [30, 59],
      [59, 88],
      [88, 118],
    ]);
    expect(r.buckets).toHaveLength(6);
    expect(r.trend?.note).toBeTruthy();
  });
});

const FOLLOWED: LipsyncReading = {
  ok: true,
  mode: "follow",
  frames: 3248,
  noFace: 94,
  sampled: false,
  pairs: 88,
  offsetMs: 21.4,
  events: 30,
  sdMs: 18,
  semMs: 3.3,
  quarters: [
    { fromS: 0, toS: 30, events: 9, offsetMs: 20 },
    { fromS: 30, toS: 59, events: 6, offsetMs: 25 },
    { fromS: 59, toS: 89, events: 7, offsetMs: 19 },
    { fromS: 89, toS: 118, events: 8, offsetMs: 22 },
  ],
  coverage: { readS: 118.4, faceS: 105.1, share: 0.89 },
  buckets: [
    { fromS: 0, toS: 59.2, events: 15, offsetMs: 22 },
    { fromS: 59.2, toS: 118.4, events: 0, offsetMs: null },
  ],
  segments: [{ fromS: 0, toS: 7.8, face: 0.317, events: 3, offsetMs: 20.2 }],
  trend: {
    events: 30,
    spanS: 108,
    msPerMin: 1.2,
    seMsPerMin: 4,
    overSpanMs: 2.2,
    note: "no drift the events can show",
  },
};

describe("lip sync: the report of a followed face", () => {
  it("says how much had a readable face, the buckets and the trend", () => {
    expect(formatReading("talk-4k.mp4", FOLLOWED)).toBe(
      [
        "talk-4k.mp4: picture 21 ms late (±3 ms, 30 lip events)",
        "  face readable in 105 of 118 s (89%), 1 stretches where it holds still",
        "    0–59 s: 22 ms (15)",
        "    59–118 s: no lip events",
        "  trend: no drift the events can show",
      ].join("\n"),
    );
  });

  it("a sidecar keeps only what it always kept", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lipsync-follow-"));
    const video = path.join(dir, "take.mp4");
    execFileSync("ffmpeg", [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", "color=black:s=64x64:d=0.2", "-f", "lavfi", "-i"],
      ...["anullsrc=r=48000:cl=mono", "-t", "0.2", "-c:v", "libx264", "-c:a", "aac", video],
    ]);
    const file = writeSyncSidecar(video, FOLLOWED);
    const data = JSON.parse(readFileSync(file, "utf-8")).data;
    expect(Object.keys(data)).toEqual([
      "ok",
      "frames",
      "noFace",
      "pairs",
      "sampled",
      "offsetMs",
      "events",
      "sdMs",
      "semMs",
      "quarters",
    ]);
  });
});
