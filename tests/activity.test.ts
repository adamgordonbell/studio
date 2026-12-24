import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

// src/tools/helpers/activity.py: the measurements on made-up frames (the brief's acceptance tests), then the static-region
// query, then a real decode with ffmpeg.
const ROOT = path.resolve(__dirname, "..");
const PY = path.join(ROOT, ".venv/bin/python");
const SCRIPT = path.join(ROOT, "src/tools/helpers/activity.py");

/** Run `body` with the script loaded as `a` (numpy as np); it must leave its answer in `out`. */
function py(body: string): any {
  const code = [
    "import importlib.util, json, numpy as np",
    `spec = importlib.util.spec_from_file_location("a", ${JSON.stringify(SCRIPT)})`,
    "a = importlib.util.module_from_spec(spec); spec.loader.exec_module(a)",
    // a field of 40x40 frames in one or four cells, no blur, from a list of (t, uint8 frame)
    "def field(frames, cell=40):",
    "    f = a.Field(40, 40, cell, 0)",
    "    for t, img in frames: f.add(t, img)",
    "    d = f.arrays(); d['meta'] = {'duration': frames[-1][0] + 1/30}",
    "    return d",
    "grey = lambda v: np.full((40, 40, 3), v, np.uint8)",
    "def tv(d): return float(np.nansum(d['delta_mean']))",
    body,
    "print(json.dumps(out))",
  ].join("\n");
  return JSON.parse(execFileSync(PY, ["-c", code], { encoding: "utf-8" }).trim().split("\n").pop()!);
}

describe.skipIf(!existsSync(PY))("activity", () => {
  it("counts flicker as more change than one step: 000111 is 1, 010101 is 5", () => {
    const out = py(`
seq = lambda bits: field([(i / 30, grey(255 * b)) for i, b in enumerate(bits)])
out = [tv(seq([0,0,0,1,1,1])), tv(seq([0,1,0,1,0,1]))]`);
    expect(out[0]).toBeCloseTo(1, 5);
    expect(out[1]).toBeCloseTo(5, 5);
  });

  it("does not let opposite checkerboards cancel inside a cell, and sees detail in a still one", () => {
    const out = py(`
y, x = np.mgrid[:40, :40]
cb = (((y // 2 + x // 2) % 2) * 255).astype(np.uint8)[..., None].repeat(3, -1)
d = field([(0, cb), (1/30, 255 - cb)])
still = field([(0, cb), (1/30, cb)])
flat = field([(0, grey(128)), (1/30, grey(128))])
out = [float(d['delta_mean'][1].mean()), float(still['delta_mean'][1].mean()), float(still['detail'][1].mean()), float(flat['detail'][1].mean())]`);
    expect(out[0]).toBeGreaterThan(0.5);
    expect(out[1]).toBe(0);
    expect(out[2]).toBeGreaterThan(0.2); // a 2 px checkerboard: edges everywhere
    expect(out[3]).toBe(0);
  });

  it("keeps a one-frame flash as two transitions, and leaves the first frame's difference NaN", () => {
    const out = py(`
d = field([(i / 30, grey(255 if i == 3 else 0)) for i in range(8)])
out = [tv(d), bool(np.isnan(d['delta_mean'][0]).all())]`);
    expect(out[0]).toBeCloseTo(2, 5);
    expect(out[1]).toBe(true);
  });

  it("puts a moving block's change where it moves, and finds a slow fade in the longer lags", () => {
    const out = py(`
frames = []
for i in range(6):
    img = grey(0); img[:20, i * 3:i * 3 + 4] = 255; frames.append((i / 30, img))
d = field(frames, cell=20)
moved = np.nansum(d['delta_mean'], 0)
fade = field([(i / 10, grey(i)) for i in range(60)])
adjacent = float(np.nanmax(fade['delta_mean']))
lag4 = float(np.nanmax(fade['lag'][:, 2]))
out = [float(moved[0, 0]), float(moved[1, 1]), adjacent, lag4]`);
    expect(out[0]).toBeGreaterThan(0);
    expect(out[1]).toBe(0);
    expect(out[2]).toBeLessThan(0.01);
    expect(out[3]).toBeGreaterThan(0.1);
  });

  it("keeps change mass and flashes when binned, and weights detail by time on screen", () => {
    const out = py(`
# a flash at frame 3 of 8 (30 fps): two transitions, both in the first 0.1 s bin or the next
d = field([(i / 30, grey(255 if i == 3 else 0)) for i in range(8)])
b = a.Bins(8 / 30, 1, 1)
f = a.Field(40, 40, 40, 0)
for i in range(8): b.add(f.add(i / 30, grey(255 if i == 3 else 0)))
arr = b.arrays()
out = [float(arr['change'].sum()), float(arr['peak'].max()), float(arr['shown'].sum())]`);
    expect(out[0]).toBeCloseTo(2, 5);
    expect(out[1]).toBeCloseTo(1, 5);
    expect(out[2]).toBeCloseTo(8 / 30, 5);
  });

  it("scans for the biggest empty shape, keeping clear of change and of what is drawn", () => {
    const out = py(`
# 20 s at 10 fps, 80x80 in 16 cells of 20: the left column flickers throughout; the rest is plain and still except
# for 2 s of flicker in the top-right cell
f = a.Field(80, 80, 20, 0)
b = a.Bins(20.0, 4, 4)
for i in range(200):
    img = np.zeros((80, 80, 3), np.uint8); img[:, :20] = 255 * (i % 2)
    if 100 <= i < 120: img[:20, 60:] = 255 * (i % 2)
    b.add(f.add(i / 10, img))
d = {**b.arrays(), 'ye': f.ye, 'xe': f.xe, 'cell_pixels': f.count, 'meta': {'bin_s': 0.1, 'duration': 20.0}}
top = a.scan(d, n=1)[0]
out = [top['toward'], top['box'], top['to'] - top['from']]`);
    expect(out[0]).toBe("empty");
    // change counts 1.5 cells around it, so the flicker's two neighbouring columns are out: the far column remains
    expect(out[1][0]).toBeGreaterThanOrEqual(0.5);
    expect(out[1][2]).toBe(1);
    expect(out[2]).toBeGreaterThanOrEqual(8); // the longest stretch clear of the top-right flicker
  });

  it("with --shorts, empty under the apps' interface ranks below open room", () => {
    const out = py(`
# 30 s at 10 fps, 90 wide x 160 tall (9:16) in cells of 10 (9 x 16): everything flickers except the bottom quarter
# (plain the whole 30 s: under the apps' bottom bar) and rows 3-10 (plain for the first 8 s: open room). Change
# counts 1.5 cells around it, so each keeps its core: two rows at the bottom, four in the middle
f = a.Field(160, 90, 10, 0)
b = a.Bins(30.0, 16, 9)
for i in range(300):
    img = np.full((160, 90, 3), 255 * (i % 2), np.uint8)
    img[120:] = 0
    if i < 80: img[30:110] = 0
    b.add(f.add(i / 10, img))
d = {**b.arrays(), 'ye': f.ye, 'xe': f.xe, 'cell_pixels': f.count, 'meta': {'bin_s': 0.1, 'duration': 30.0}}
plain = a.scan(d, n=1)[0]['box']
shorts = a.scan(d, n=1, ui=a.ui_weights(d))[0]['box']
w = a.ui_weights(d)
out = [plain, shorts, float(w[0, 0]), float(w[8, 4]), float(w[15, 4]), float(w[10, 8])]`);
    expect(out[0][1]).toBeGreaterThanOrEqual(0.7); // plain: the bottom strip, plain longest, wins
    expect(out[1][3]).toBeLessThanOrEqual(0.7); // --shorts: the open room above it (rows 3-10 end at 69%)
    expect(out[1][1]).toBeLessThan(0.5);
    expect(out[2]).toBe(0.5); // the top tabs
    expect(out[3]).toBe(1); // the middle
    expect(out[4]).toBeCloseTo(0.3, 5); // the bottom bar
    expect(out[5]).toBe(0.5); // the button column
  });

  it("maps how much of the video each cell is empty, and the regions empty most of it", () => {
    const out = py(`
# 20 s at 10 fps, 80x80 in 16 cells of 20: the left column flickers throughout; the rest is plain and still
f = a.Field(80, 80, 20, 0)
b = a.Bins(20.0, 4, 4)
for i in range(200):
    img = np.zeros((80, 80, 3), np.uint8); img[:, :20] = 255 * (i % 2)
    b.add(f.add(i / 10, img))
d = {**b.arrays(), 'ye': f.ye, 'xe': f.xe, 'cell_pixels': f.count, 'meta': {'bin_s': 0.1, 'duration': 20.0}}
share = a.empty_share(d)
regions = a.underused(d, share, 0.5)
out = [round(float(share[:, 0].max()), 2), round(float(share[:, 3].min()), 2), [(r['box'], r['area']) for r in regions]]`);
    expect(out[0]).toBe(0); // the flicker
    expect(out[1]).toBe(1); // the far column: nothing appears beside it, nothing drawn
    // change counts 1.5 cells around it (the neighbourhood blend), so on a grid this small only the far column
    // is underused
    expect(out[2]).toEqual([[[0.75, 0, 1, 1], 0.25]]);
  });

  it("finds the caption band from the video alone, and when the area around it is busy; none without one", () => {
    const out = py(`
# 30 s at 10 fps, 80 wide x 160 tall in cells of 20 (8 rows): row 6 gets a new 'word' every 0.3 s; from 10 to 20 s
# the two rows above it change every frame too (a screen recording behind the captions)
def run(captions):
    f = a.Field(160, 80, 20, 0)
    b = a.Bins(30.0, 8, 4)
    for i in range(300):
        img = np.zeros((160, 80, 3), np.uint8)
        if captions and (i // 3) % 2: img[122:138, 10:70] = 255
        if 100 <= i < 200: img[80:120] = 255 * (i % 2)
        b.add(f.add(i / 10, img))
    return {**b.arrays(), 'ye': f.ye, 'xe': f.xe, 'cell_pixels': f.count, 'meta': {'bin_s': 0.1, 'duration': 30.0}}
got = a.caption_moments(run(True))
none = a.caption_moments(run(False))
out = [got['band'], [(m['from'], m['to']) for m in got['moments']], none['band'], none['moments']]`);
    expect(out[0]).toEqual([0.75, 0.875]); // row 6 of 8
    expect(out[1].length).toBe(1);
    expect(out[1][0][0]).toBeGreaterThanOrEqual(9);
    expect(out[1][0][1]).toBeLessThanOrEqual(21);
    expect(out[2]).toBeNull(); // the busy stretch alone is not a caption band: it is busy only a third of the video
    expect(out[3]).toEqual([]);
  });

  it("paces by new things appearing: a talking mouth is not a beat, a 10 s gap is flagged as fast, not as slow", () => {
    const out = py(`
# 60 s at 10 fps, 160 wide x 90 tall in cells of 10 (16 x 9): one cell flickers every frame throughout (a mouth:
# always moving, never new); every 1.5 s a new 'box' of 3x3 cells (6% of the frame) appears somewhere (replacing the last), except from 30 to 40 s
f = a.Field(90, 160, 10, 0)
b = a.Bins(60.0, 9, 16)
img = np.zeros((90, 160, 3), np.uint8)
k = 0
for i in range(600):
    img[40:50, 0:10] = 255 * (i % 2)
    if i % 15 == 0 and not (300 <= i < 400):
        y, x = (k * 2) % 7, (k * 5) % 13 + 1
        img[:] = 0  # the last box goes, the new one comes: no overlap to hide part of the change
        img[y * 10:(y + 3) * 10, x * 10:(x + 3) * 10] = 255
        k += 1
    b.add(f.add(i / 10, img.copy()))
d = {**b.arrays(), 'ye': f.ye, 'xe': f.xe, 'cell_pixels': f.count, 'meta': {'bin_s': 0.1, 'duration': 60.0, 'analysis': [160, 90]}}
fast = a.pace(d, 'fast')
slow = a.pace(d, 'slow')
out = [a.pace_profile(d), fast['beat_every'], [(w['from'], w['to']) for w in fast['waits']], slow['waits']]`);
    expect(out[0]).toBe("fast"); // landscape: long-form
    expect(out[1]).toBeLessThanOrEqual(2);
    expect(out[2].length).toBe(1);
    expect(out[2][0][0]).toBeGreaterThanOrEqual(29);
    expect(out[2][0][1]).toBeLessThanOrEqual(41);
    expect(out[3]).toEqual([]); // a diagram explainer may hold 10 s
  });

  it("decodes a real video frame by frame on its own timestamps", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "activity-"));
    const video = path.join(dir, "v.mp4");
    execFileSync("ffmpeg", [
      ...["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x568:d=2:r=25", "-pix_fmt", "yuv420p", video],
    ]);
    const meta = JSON.parse(
      execFileSync(PY, [SCRIPT, "extract", video, path.join(dir, "a.npz")], { encoding: "utf-8" }).trim(),
    );
    expect(meta.frames).toBe(50);
    expect(meta.analysis).toEqual([320, 568]); // a 320 px short side is not scaled up to 360
    expect(meta.duration).toBeCloseTo(2, 2);
  });
});
